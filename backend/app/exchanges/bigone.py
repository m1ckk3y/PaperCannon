"""BigONE connector (public market data).

Uses the public v3 REST API (no API key required):

- Ticker:    ``GET /api/v3/asset_pairs/{PAIR}/ticker``
- Orderbook: ``GET /api/v3/asset_pairs/{PAIR}/depth?limit=N``

Non-obvious quirks, all verified against live responses:

1. **The order book path is ``/{pair}/depth``, NOT ``/order_book``.** Every
   other spelling (``/orderbook``, ``/order_book``, ``/depth?asset_pair_name=``)
   returns HTTP 404 with ``{"message":"Not Found"}``.
2. Payloads are wrapped as ``{code: 0, data: ...}``; ``code != 0`` is the
   failure signal even on HTTP 200.
3. Depth levels are **objects** ``{price, quantity, order_count}`` — not the
   ``[price, size]`` arrays Kraken/Gate/LBank use.

Pairs are uppercase hyphen form (``PEARL-USDT``); PEARL/USDT is listed.
Withdrawal fees (verified via ``/api/v3/assets``): PEARL 0.02 PEARL on the
Pearl gateway; USDT 1 on BSC / 3 on Tron / 0.63 on Ethereum.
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

#: BigONE spot fee for the standard tier (0.1% maker / 0.1% taker); PEARL
#: campaigns have offered a 50% rebate, which we do NOT assume.
BIGONE_MAKER_FEE = Decimal("0.001")
BIGONE_TAKER_FEE = Decimal("0.001")

REST_BASE = "https://big.one"

#: How long a 404 keeps an instrument off the poll list. Long enough to
#: stop hammering a genuinely unlisted pair, short enough that a pair
#: delisted for maintenance comes back on its own.
_MISSING_TTL = 3600.0



class BigOneConnector(ExchangeConnector):
    """Connector for BigONE public market data."""

    name = "bigone"

    def __init__(self, config: ExchangeConfig | None = None) -> None:
        if config is None:
            config = ExchangeConfig(
                name=self.name,
                maker_fee=BIGONE_MAKER_FEE,
                taker_fee=BIGONE_TAKER_FEE,
            )
        super().__init__(config)
        self._http.headers.update({"Accept": "application/json"})
        #: pair/market -> monotonic time of the first 404. TTL-bounded:
        # a 404 during an exchange's maintenance window must not
        # blacklist the instrument for the process lifetime.
        self._missing: dict[str, float] = {}

    # ------------------------------------------------------------------ #
    # Ticker
    # ------------------------------------------------------------------ #
    async def get_ticker(self, symbol: str) -> Tick:
        pair = symbols.to_exchange(symbol, self.name)
        data = cast(dict, await self._get_data(f"/api/v3/asset_pairs/{pair}/ticker"))
        bid = data.get("bid") or {}
        ask = data.get("ask") or {}
        # A dormant pair may omit bid/ask or send an empty price; both used to
        # surface as KeyError / InvalidOperation deep inside Decimal().
        if not bid.get("price") or not ask.get("price"):
            raise ValueError(f"no bid/ask for pair {pair!r}")
        return Tick(
            exchange=self.name,
            symbol=symbol,
            bid=Decimal(str(bid["price"])),
            ask=Decimal(str(ask["price"])),
            last=Decimal(str(data["close"])) if data.get("close") else None,
        )

    # ------------------------------------------------------------------ #
    # Orderbook
    # ------------------------------------------------------------------ #
    async def get_orderbook(self, symbol: str, depth: int = 5) -> OrderBook:
        pair = symbols.to_exchange(symbol, self.name)
        if pair in self._missing:
            if time.monotonic() - self._missing[pair] < _MISSING_TTL:
                raise ValueError(f"pair {pair!r} not listed on BigONE")
            del self._missing[pair]
        try:
            data = cast(
                dict,
                await self._get_data(f"/api/v3/asset_pairs/{pair}/depth", {"limit": depth}),
            )
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code == 404:
                self._missing[pair] = time.monotonic()
                raise ValueError(f"pair {pair!r} not listed on BigONE") from exc
            raise
        # Levels are objects: {"price": "...", "quantity": "...", ...}.
        def level(entry: dict) -> OrderBookLevel:
            return OrderBookLevel(
                price=Decimal(str(entry["price"])),
                size=Decimal(str(entry["quantity"])),
            )

        bids = [level(e) for e in data.get("bids", [])[:depth]]
        asks = [level(e) for e in data.get("asks", [])[:depth]]
        return OrderBook(exchange=self.name, symbol=symbol, bids=bids, asks=asks)

    # ------------------------------------------------------------------ #
    # Helpers
    # ------------------------------------------------------------------ #
    async def _get_data(self, path: str, params: dict | None = None) -> dict | list:
        """GET a v3 endpoint and unwrap ``{code, data}`` (code != 0 fails)."""
        body = cast(dict, await self._get_json(f"{REST_BASE}{path}", params=params))
        if body.get("code", 0) != 0:
            raise ValueError(f"BigONE error for {path}: {body}")
        return body.get("data", {})
