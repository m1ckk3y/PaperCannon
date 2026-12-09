"""Gate.io connector (public endpoints only).

Uses the public Spot REST API:

- Ticker: ``GET /api/v4/spot/tickers`` with ``currency_pair=BTC_USDT``.
- Orderbook: ``GET /api/v4/spot/order_book`` with ``limit`` and ``with_id=false``.

Gate addresses pairs in underscore form (``BTC_USDT``). No API key is required
for public data.
"""

from __future__ import annotations

from decimal import Decimal
from typing import cast

from ..config import ExchangeConfig
from ..market import symbols
from ..schemas import OrderBook, OrderBookLevel, Tick
from .base import ExchangeConnector

#: Default maker/taker fee fractions for Gate.io.
GATE_MAKER_FEE = Decimal("0.002")
GATE_TAKER_FEE = Decimal("0.002")

REST_BASE = "https://api.gateio.ws"


class GateConnector(ExchangeConnector):
    """Connector for Gate.io public market data."""

    name = "gate"

    def __init__(self, config: ExchangeConfig | None = None) -> None:
        if config is None:
            config = ExchangeConfig(
                name=self.name,
                maker_fee=GATE_MAKER_FEE,
                taker_fee=GATE_TAKER_FEE,
            )
        super().__init__(config)

    # ------------------------------------------------------------------ #
    # Ticker
    # ------------------------------------------------------------------ #
    async def get_ticker(self, symbol: str) -> Tick:
        pair = symbols.to_exchange(symbol, self.name)
        data = cast(
            list, await self._get_json(
                f"{REST_BASE}/api/v4/spot/tickers", params={"currency_pair": pair}
            )
        )
        if not isinstance(data, list) or not data:
            raise ValueError(f"no ticker data for pair {pair!r}")
        entry = data[0]
        bid_raw = entry.get("highest_bid")
        ask_raw = entry.get("lowest_ask")
        # An inactive/last-traded-long-ago pair returns "" — parsing that raises
        # InvalidOperation, and a missing key raises KeyError. Fail with a clear
        # message so the per-symbol poll guard logs one line instead of a
        # cryptic decimal error.
        if not bid_raw or not ask_raw:
            raise ValueError(f"no bid/ask for pair {pair!r}")
        last_raw = entry.get("last")
        return Tick(
            exchange=self.name,
            symbol=symbol,
            bid=Decimal(str(bid_raw)),
            ask=Decimal(str(ask_raw)),
            last=Decimal(str(last_raw)) if last_raw else None,
        )

    # ------------------------------------------------------------------ #
    # Orderbook
    # ------------------------------------------------------------------ #
    async def get_orderbook(self, symbol: str, depth: int = 5) -> OrderBook:
        pair = symbols.to_exchange(symbol, self.name)
        data = cast(
            dict, await self._get_json(
                f"{REST_BASE}/api/v4/spot/order_book",
                params={"currency_pair": pair, "limit": depth, "with_id": "false"},
            )
        )
        bids = [
            OrderBookLevel(price=Decimal(level[0]), size=Decimal(level[1]))
            for level in data["bids"][:depth]
        ]
        asks = [
            OrderBookLevel(price=Decimal(level[0]), size=Decimal(level[1]))
            for level in data["asks"][:depth]
        ]
        return OrderBook(exchange=self.name, symbol=symbol, bids=bids, asks=asks)

    # Gate.io offers a Spot WebSocket; the base-class polling loop is used for
    # the paper stage and keeps the connector resilient without extra deps.