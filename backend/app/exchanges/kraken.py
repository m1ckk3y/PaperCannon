"""Kraken connector (public endpoints only).

Uses the public REST API:

- Ticker: ``GET /0/public/Ticker`` (pair joined by a comma).
- Orderbook: ``GET /0/public/Depth`` (``count`` limits each side).

Bitcoin is addressed as ``BTC`` in the slash pair form (``XBT`` is Kraken's
historical altname, accepted only in the no-slash ``XBTUSD`` form). USDT-quote
markets are supplied against ``USD`` (see :mod:`app.market.symbols`). No API
key is required for public data.

Tickers map our canonical symbol via ``symbols.from_exchange``; Kraken may
return pairs we did not request, which are dropped.
"""

from __future__ import annotations

from decimal import Decimal
from typing import cast

from ..config import ExchangeConfig
from ..market import symbols
from ..schemas import OrderBook, OrderBookLevel, Tick
from .base import ExchangeConnector

#: Default maker/taker fee fractions for Kraken.
KRAKEN_MAKER_FEE = Decimal("0.0016")
KRAKEN_TAKER_FEE = Decimal("0.0026")

REST_BASE = "https://api.kraken.com"


class KrakenConnector(ExchangeConnector):
    """Connector for Kraken public market data."""

    name = "kraken"

    def __init__(self, config: ExchangeConfig | None = None) -> None:
        if config is None:
            config = ExchangeConfig(
                name=self.name,
                maker_fee=KRAKEN_MAKER_FEE,
                taker_fee=KRAKEN_TAKER_FEE,
            )
        super().__init__(config)

    # ------------------------------------------------------------------ #
    # Ticker
    # ------------------------------------------------------------------ #
    async def get_ticker(self, symbol: str) -> Tick:
        pair = symbols.to_exchange(symbol, self.name)
        data = cast(
            dict, await self._get_json(
                f"{REST_BASE}/0/public/Ticker", params={"pair": pair}
            )
        )
        result = data.get("result", {})
        entry = result.get(pair) or result.get(pair.replace("/", ""))
        if entry is None:
            raise ValueError(f"no ticker data for pair {pair!r}")

        # Kraken field order: a=ask[price, whole, frac], b=bid[...], c=last.
        ask = Decimal(entry["a"][0])
        bid = Decimal(entry["b"][0])
        last = Decimal(entry["c"][0])
        return Tick(
            exchange=self.name,
            symbol=symbol,
            bid=bid,
            ask=ask,
            last=last,
        )

    # ------------------------------------------------------------------ #
    # Orderbook
    # ------------------------------------------------------------------ #
    async def get_orderbook(self, symbol: str, depth: int = 5) -> OrderBook:
        pair = symbols.to_exchange(symbol, self.name)
        data = cast(
            dict, await self._get_json(
                f"{REST_BASE}/0/public/Depth", params={"pair": pair, "count": depth}
            )
        )
        result = data.get("result", {})
        entry = result.get(pair) or result.get(pair.replace("/", ""))
        if entry is None:
            raise ValueError(f"no orderbook data for pair {pair!r}")

        # Kraken returns [price, volume, timestamp(sec)] per level, best-first.
        bids = [
            OrderBookLevel(price=Decimal(p), size=Decimal(v))
            for (p, v, _ts) in entry["bids"][:depth]
        ]
        asks = [
            OrderBookLevel(price=Decimal(p), size=Decimal(v))
            for (p, v, _ts) in entry["asks"][:depth]
        ]
        return OrderBook(exchange=self.name, symbol=symbol, bids=bids, asks=asks)

    # Kraken has a public WebSocket, but the REST polling loop in the base
    # class is sufficient and robust for the paper stage; we rely on it.