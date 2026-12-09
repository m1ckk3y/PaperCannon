"""SafeTrade connector (public Peatio market data).

Uses the public Peatio-compatible REST API:

- Ticker:   ``GET /api/v2/peatio/public/markets/{market}/tickers``
- Orderbook: ``GET /api/v2/peatio/public/markets/{market}/depth?limit=N``

SafeTrade markets are lowercase, no separator (``pearlusdt``, ``btcusdt``).
No API key is required for public data.

Two non-obvious quirks, both verified against live responses:

1. **Cloudflare gate.** A bare ``httpx`` User-Agent gets HTTP 403; a browser
   UA is required. The connector sets a browser UA on the shared client.
2. **Ticker field semantics are inverted.** Peatio's ``buy`` is the best
   *ask* (the price you pay to buy) and ``sell`` is the best *bid* (the
   price you receive to sell). The connector maps ``ticker["sell"]`` to our
   ``bid`` and ``ticker["buy"]`` to our ``ask``.
"""

from __future__ import annotations

import time
from decimal import Decimal
from typing import cast

import httpx

from ..config import ExchangeConfig
from ..market import symbols
from ..schemas import OrderBook, OrderBookLevel, Tick
from .base import ExchangeConnector

#: Published SafeTrade spot fees (flat 0.10% maker/taker).
SAFETRADE_MAKER_FEE = Decimal("0.001")
SAFETRADE_TAKER_FEE = Decimal("0.001")

REST_BASE = "https://safe.trade/api/v2"

#: How long a 404 keeps an instrument off the poll list. Long enough to
#: stop hammering a genuinely unlisted pair, short enough that a pair
#: delisted for maintenance comes back on its own.
_MISSING_TTL = 3600.0


#: Browser User-Agent required to pass SafeTrade's Cloudflare gate.
_BROWSER_UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)


class SafeTradeConnector(ExchangeConnector):
    """Connector for SafeTrade public market data."""

    name = "safetrade"

    def __init__(self, config: ExchangeConfig | None = None) -> None:
        if config is None:
            config = ExchangeConfig(
                name=self.name,
                maker_fee=SAFETRADE_MAKER_FEE,
                taker_fee=SAFETRADE_TAKER_FEE,
            )
        super().__init__(config)
        # SafeTrade sits behind Cloudflare: a browser UA is mandatory.
        self._http.headers.update(
            {"User-Agent": _BROWSER_UA, "Accept": "application/json"}
        )
        #: Markets known not to exist here (avoid re-polling a 404 every cycle).
        #: pair/market -> monotonic time of the first 404. TTL-bounded:
        # a 404 during an exchange's maintenance window must not
        # blacklist the instrument for the process lifetime.
        self._missing: dict[str, float] = {}

    # ------------------------------------------------------------------ #
    # Ticker
    # ------------------------------------------------------------------ #
    async def get_ticker(self, symbol: str) -> Tick:
        market = symbols.to_exchange(symbol, self.name)
        data = await self._get_market_json(market, "tickers")
        ticker = data.get("ticker")
        if not isinstance(ticker, dict):
            raise ValueError(f"no ticker data for market {market!r}")

        # Peatio: `buy` = best ask, `sell` = best bid (see module docstring).
        bid = Decimal(ticker["sell"])
        ask = Decimal(ticker["buy"])
        last_raw = ticker.get("last")
        last = Decimal(last_raw) if last_raw not in (None, "") else None
        return Tick(exchange=self.name, symbol=symbol, bid=bid, ask=ask, last=last)

    # ------------------------------------------------------------------ #
    # Orderbook
    # ------------------------------------------------------------------ #
    async def get_orderbook(self, symbol: str, depth: int = 5) -> OrderBook:
        market = symbols.to_exchange(symbol, self.name)
        data = await self._get_market_json(market, "depth", params={"limit": depth})

        # Levels are [price, size] strings, best-first per side (bids desc,
        # asks asc) — already the ordering our OrderBook expects.
        bids = [
            OrderBookLevel(price=Decimal(level[0]), size=Decimal(level[1]))
            for level in data.get("bids", [])[:depth]
        ]
        asks = [
            OrderBookLevel(price=Decimal(level[0]), size=Decimal(level[1]))
            for level in data.get("asks", [])[:depth]
        ]
        return OrderBook(exchange=self.name, symbol=symbol, bids=bids, asks=asks)

    # ------------------------------------------------------------------ #
    # Helpers
    # ------------------------------------------------------------------ #
    async def _get_market_json(
        self, market: str, endpoint: str, *, params: dict | None = None
    ) -> dict:
        """Fetch a market sub-resource, mapping a 404 to a clear error.

        Once a market returns 404 we remember it and fail fast on subsequent
        calls, so an unsupported pair doesn't hammer the API every cycle.
        """
        if market in self._missing:
            if time.monotonic() - self._missing[market] < _MISSING_TTL:
                raise ValueError(f"market {market!r} not listed on SafeTrade")
            del self._missing[market]
        url = f"{REST_BASE}/peatio/public/markets/{market}/{endpoint}"
        try:
            return cast(dict, await self._get_json(url, params=params))
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code == 404:
                self._missing[market] = time.monotonic()
                raise ValueError(
                    f"market {market!r} not listed on SafeTrade"
                ) from exc
            raise