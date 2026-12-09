"""LBank connector (public market data).

Uses the public v2 REST API (no API key required):

- Ticker:    ``GET /v2/ticker/24hr.do?symbol=pearl_usdt``
- Orderbook: ``GET /v2/depth.do?symbol=pearl_usdt&size=N``

Two non-obvious quirks, both verified against live responses:

1. **The 24h ticker has no bid/ask** — it only carries ``high/low/latest/
   vol/turnover/change``. Best bid/ask must come from ``/v2/depth.do``, so
   :meth:`get_ticker` fetches a depth-1 book and reads ``bids[0]``/``asks[0]``.
2. Every payload is wrapped in ``{result: "true"|"false", data: ...,
   error_code: 0, msg: "Success"}`` — a failure is an in-body ``result:
   "false"`` (or a non-zero ``error_code``), not an HTTP status.

LBank symbols are lowercase underscore form (``pearl_usdt``). PEARL/USDT is
listed (PEARL listed 2026-11-13) at maker/taker 0.2%.
"""

from __future__ import annotations

import logging
import time
from decimal import Decimal
from typing import cast

import httpx

from ..config import ExchangeConfig
from ..market import symbols
from ..schemas import OrderBook, OrderBookLevel, Tick
from .base import ExchangeConnector

logger = logging.getLogger(__name__)

#: PEARL/USDT and many altcoin pairs on LBank are 0.2% maker/taker (the
#: BTC/ETH/SOL majors are the cheaper 0.1% tier). A single exchange-wide
#: default has to pick one; the engine already prices the *per-symbol* spread,
#: so 0.2% is the conservative choice for the altcoin we trade.
LBANK_MAKER_FEE = Decimal("0.002")
LBANK_TAKER_FEE = Decimal("0.002")

REST_BASE = "https://api.lbkex.com"

#: How long a 404 keeps an instrument off the poll list. Long enough to
#: stop hammering a genuinely unlisted pair, short enough that a pair
#: delisted for maintenance comes back on its own.
_MISSING_TTL = 3600.0


#: A browser UA avoids the occasional bot filter on LBank's edge.
_BROWSER_UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

#: Symbols known not to exist (avoid re-polling a failing pair every cycle).
_MISSING: set[str] = set()


class LBankConnector(ExchangeConnector):
    """Connector for LBank public market data."""

    name = "lbank"

    def __init__(self, config: ExchangeConfig | None = None) -> None:
        if config is None:
            config = ExchangeConfig(
                name=self.name,
                maker_fee=LBANK_MAKER_FEE,
                taker_fee=LBANK_TAKER_FEE,
            )
        super().__init__(config)
        self._http.headers.update(
            {"User-Agent": _BROWSER_UA, "Accept": "application/json"}
        )
        #: pair/market -> monotonic time of the first 404. TTL-bounded:
        # a 404 during an exchange's maintenance window must not
        # blacklist the instrument for the process lifetime.
        self._missing: dict[str, float] = {}
        #: (monotonic, last) cache for the optional 24hr ticker.
        self._last_cache: dict[str, tuple[float, Decimal | None]] = {}
        self._last_ttl = 5.0

    # ------------------------------------------------------------------ #
    # Ticker / orderbook
    # ------------------------------------------------------------------ #
    async def get_ticker(self, symbol: str) -> Tick:
        """Build a tick from a depth-1 book (LBank's ticker lacks bid/ask)."""
        pair = symbols.to_exchange(symbol, self.name)
        book = await self.get_orderbook(symbol, depth=1)
        if not book.bids or not book.asks:
            raise ValueError(f"empty LBank book for {symbol!r}")
        last: Decimal | None = None
        # The 24hr endpoint is a SECOND request per symbol per poll; cache it
        # for one poll interval so a 1-2 s loop does not double LBank's
        # rate-limit pressure. ``last`` is only informational anyway (the tick's
        # bid/ask come from the depth call).
        now = time.monotonic()
        cached = self._last_cache.get(pair)
        if cached is not None and now - cached[0] < self._last_ttl:
            last = cached[1]
        else:
            try:
                data = await self._get_data("/v2/ticker/24hr.do", {"symbol": pair})
                entries = data if isinstance(data, list) else [data]
                if entries:
                    raw_last = entries[0].get("ticker", {}).get("latest")
                    if raw_last not in (None, ""):
                        last = Decimal(str(raw_last))
                self._last_cache[pair] = (now, last)
            except Exception as exc:  # noqa: BLE001 — last price is optional
                logger.debug("LBank 24hr failed for %s: %s", pair, exc)
                last = None
        return Tick(
            exchange=self.name,
            symbol=symbol,
            bid=book.best_bid,
            ask=book.best_ask,
            last=last,
        )

    async def get_orderbook(self, symbol: str, depth: int = 5) -> OrderBook:
        pair = symbols.to_exchange(symbol, self.name)
        if pair in self._missing:
            if time.monotonic() - self._missing[pair] < _MISSING_TTL:
                raise ValueError(f"pair {pair!r} not listed on LBank")
            del self._missing[pair]  # TTL expired: re-probe the instrument
        try:
            data = await self._get_data("/v2/depth.do", {"symbol": pair, "size": depth})
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code == 404:
                self._missing[pair] = time.monotonic()
                raise ValueError(f"pair {pair!r} not listed on LBank") from exc
            raise
        # `data` is {asks: [[price,size],...], bids: [...], timestamp}
        bids = [
            OrderBookLevel(price=Decimal(level[0]), size=Decimal(level[1]))
            for level in cast(dict, data).get("bids", [])[:depth]
        ]
        asks = [
            OrderBookLevel(price=Decimal(level[0]), size=Decimal(level[1]))
            for level in cast(dict, data).get("asks", [])[:depth]
        ]
        return OrderBook(exchange=self.name, symbol=symbol, bids=bids, asks=asks)

    # ------------------------------------------------------------------ #
    # Helpers
    # ------------------------------------------------------------------ #
    async def _get_data(self, path: str, params: dict) -> dict | list:
        """GET a v2 endpoint and unwrap ``{result, data}``.

        LBank signals errors in-body: ``result == "false"`` (or a non-zero
        ``error_code``) means the request failed even though HTTP was 200.
        """
        payload = await self._get_json(f"{REST_BASE}{path}", params=params)
        body = cast(dict, payload)
        if str(body.get("result", "true")).lower() != "true":
            raise ValueError(
                f"LBank error for {params}: {body.get('msg') or body.get('error_code')}"
            )
        return body.get("data", [])
