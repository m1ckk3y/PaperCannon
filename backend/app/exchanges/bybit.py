"""Bybit connector (public v5 market data).

Uses the public v5 REST API:

- Ticker:    ``GET /v5/market/tickers?category=spot&symbol=BTCUSDT``
- Orderbook: ``GET /v5/market/orderbook?category=spot&symbol=BTCUSDT&limit=N``
- Markets:   ``GET /v5/market/instruments-info?category=spot``

Bybit addresses spot pairs as a run-on uppercase string (``BTCUSDT``,
``PEARLUSDT``). No API key is required for public market data.

Three non-obvious quirks, all verified against live responses:

1. **Errors are in-body.** HTTP 200 with ``retCode != 0`` is a failure
   (``{"retCode":10001,"retMsg":"...","result":{}}``), so the status code
   alone tells you nothing.
2. **Every payload is wrapped twice.** The data lives at
   ``result.list`` (tickers, instruments) or ``result.b``/``result.a``
   (orderbook) — there is no top-level array.
3. **Orderbook keys are single letters.** Bids are ``b``, asks are ``a``,
   each level a ``[price, size]`` string pair — not ``bids``/``asks``.
"""

from __future__ import annotations

from decimal import Decimal
from typing import cast

from ..config import ExchangeConfig
from ..market import symbols
from ..schemas import OrderBook, OrderBookLevel, Tick
from .base import ExchangeConnector

#: Bybit spot maker/taker fees. The non-VIP spot tier is 0.1% on both sides;
#: the engine's cost model needs the taker rate, which is what a marketable
#: arbitrage leg pays. Verified 2026-11 against the public fee schedule.
BYBIT_MAKER_FEE = Decimal("0.001")
BYBIT_TAKER_FEE = Decimal("0.001")

REST_BASE = "https://api.bybit.com"


class BybitConnector(ExchangeConnector):
    """Connector for Bybit public spot market data."""

    name = "bybit"

    def __init__(self, config: ExchangeConfig | None = None) -> None:
        if config is None:
            config = ExchangeConfig(
                name=self.name,
                maker_fee=BYBIT_MAKER_FEE,
                taker_fee=BYBIT_TAKER_FEE,
            )
        super().__init__(config)

    # ------------------------------------------------------------------ #
    # Helpers
    # ------------------------------------------------------------------ #
    @staticmethod
    def _unwrap(payload: dict) -> dict:
        """Return ``result`` or raise with Bybit's own error message.

        Bybit answers HTTP 200 even for errors, so the ``retCode`` field is the
        only failure signal; a caller that trusted the status would parse an
        empty ``result`` and report a misleading "no data".
        """
        if not isinstance(payload, dict):
            raise ValueError(f"unexpected Bybit payload: {payload!r}")
        code = payload.get("retCode")
        if code != 0:
            raise ValueError(
                f"Bybit error {code}: {payload.get('retMsg', 'unknown')}"
            )
        result = payload.get("result")
        if not isinstance(result, dict):
            raise ValueError("Bybit response has no result object")
        return result

    # ------------------------------------------------------------------ #
    # Ticker
    # ------------------------------------------------------------------ #
    async def get_ticker(self, symbol: str) -> Tick:
        pair = symbols.to_exchange(symbol, self.name)
        raw = cast(
            dict,
            await self._get_json(
                f"{REST_BASE}/v5/market/tickers",
                params={"category": "spot", "symbol": pair},
            ),
        )
        result = self._unwrap(raw)
        rows = result.get("list") or []
        if not rows:
            raise ValueError(f"no ticker data for pair {pair!r}")
        entry = rows[0]
        bid = Decimal(entry["bid1Price"])
        ask = Decimal(entry["ask1Price"])
        # A halted/illiquid market reports "0" for both sides; treat it as
        # missing data rather than a real quote at zero, which would look like
        # an enormous (and fake) arbitrage edge downstream.
        if bid <= 0 or ask <= 0:
            raise ValueError(f"empty book on Bybit for {pair!r}")
        return Tick(
            exchange=self.name,
            symbol=symbol,
            bid=bid,
            ask=ask,
            last=Decimal(entry.get("lastPrice") or "0"),
        )

    # ------------------------------------------------------------------ #
    # Orderbook
    # ------------------------------------------------------------------ #
    async def get_orderbook(self, symbol: str, depth: int = 5) -> OrderBook:
        pair = symbols.to_exchange(symbol, self.name)
        raw = cast(
            dict,
            await self._get_json(
                f"{REST_BASE}/v5/market/orderbook",
                params={"category": "spot", "symbol": pair, "limit": depth},
            ),
        )
        result = self._unwrap(raw)
        # Keys are single letters: b = bids, a = asks.
        bids = [
            OrderBookLevel(price=Decimal(level[0]), size=Decimal(level[1]))
            for level in (result.get("b") or [])[:depth]
        ]
        asks = [
            OrderBookLevel(price=Decimal(level[0]), size=Decimal(level[1]))
            for level in (result.get("a") or [])[:depth]
        ]
        return OrderBook(exchange=self.name, symbol=symbol, bids=bids, asks=asks)

    # Bybit offers a public WebSocket; the base-class polling loop is used for
    # the paper stage, which keeps the connector dependency-free.
