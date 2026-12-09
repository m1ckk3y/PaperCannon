"""Pydantic schemas for the market data domain.

Prices and volumes are represented as strings at the wire boundary so that
precision is preserved end-to-end; the code base works with ``Decimal``
internally (see :func:`to_decimal` / :func:`to_str`). JSON numbers are
deliberately avoided for monetary values.
"""

from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal

from pydantic import BaseModel, ConfigDict, field_validator


def to_str(value: Decimal | str | int | float | None) -> str:
    """Normalise a decimal-ish value to a canonical string."""
    if value is None:
        return "0"
    return str(value)


def to_decimal(value: Decimal | str | int | float) -> Decimal:
    """Coerce a value to ``Decimal`` (accepts strings, ints, floats)."""
    if isinstance(value, Decimal):
        return value
    return Decimal(str(value))


def utc_now() -> datetime:
    """A timezone-aware UTC ``datetime`` for the current instant."""
    return datetime.now(timezone.utc)


class Tick(BaseModel):
    """A single ticker snapshot for one symbol on one exchange."""

    model_config = ConfigDict(populate_by_name=True)

    exchange: str
    symbol: str  # canonical symbol, e.g. "BTC/USDT"
    bid: Decimal
    ask: Decimal
    last: Decimal | None = None
    #: Timestamp of the observation.
    ts: datetime = None  # type: ignore[assignment]

    def model_post_init(self, __context: object) -> None:
        """Default ``ts`` to the current UTC time when not provided."""
        if self.ts is None:
            self.ts = utc_now()

    @field_validator("bid", "ask", "last", mode="before")
    @classmethod
    def _coerce_decimal(cls, value: object) -> object:
        if value is None:
            return None
        return to_decimal(value)  # type: ignore[arg-type]

    @property
    def mid(self) -> Decimal:
        """Mid-price between bid and ask."""
        return (self.bid + self.ask) / Decimal(2)

    @property
    def is_stale(self) -> bool:
        """Whether this tick is older than the configured staleness window."""
        from .config import get_settings

        age = (utc_now() - self.ts).total_seconds()
        return age > get_settings().stale_after


class OrderBookLevel(BaseModel):
    """One price level of an orderbook."""

    price: Decimal
    size: Decimal

    @field_validator("price", "size", mode="before")
    @classmethod
    def _coerce_decimal(cls, value: object) -> object:
        return to_decimal(value)  # type: ignore[arg-type]


class OrderBook(BaseModel):
    """A depth-limited orderbook snapshot."""

    exchange: str
    symbol: str  # canonical symbol
    bids: list[OrderBookLevel]  # sorted best-first (descending price)
    asks: list[OrderBookLevel]  # sorted best-first (ascending price)
    ts: datetime = None  # type: ignore[assignment]

    def model_post_init(self, __context: object) -> None:
        if self.ts is None:
            self.ts = utc_now()

    @property
    def best_bid(self) -> Decimal:
        if not self.bids:
            raise ValueError("empty orderbook: no bids")
        return self.bids[0].price

    @property
    def best_ask(self) -> Decimal:
        if not self.asks:
            raise ValueError("empty orderbook: no asks")
        return self.asks[0].price


class FeeSchedule(BaseModel):
    """Maker/taker fees as fractions (0.001 == 0.1%)."""

    maker: Decimal
    taker: Decimal


class SpreadResult(BaseModel):
    """Outcome of a spread calculation between two exchanges."""

    #: Canonical symbol, e.g. "BTC/USDT".
    symbol: str
    #: Exchange where we *buy* (at best_ask).
    buy_exchange: str
    #: Exchange where we *sell* (at best_bid).
    sell_exchange: str
    buy_price: Decimal
    sell_price: Decimal
    #: Gross spread as a fraction (sell/buy - 1).
    gross_spread: Decimal
    #: Fees (both sides, taker) as a fraction of notional.
    total_fees: Decimal
    #: Estimated slippage as a fraction of notional.
    slippage: Decimal
    #: Latency-decay loss as a fraction of the gross spread, subtracted on top
    #: of fees and slippage. 0 when disabled.
    decay: Decimal = Decimal("0")
    #: Quote-age penalty (fraction of notional) de-rating a spread whose leg
    #: quote is old; scales with the older leg's age. 0 when disabled.
    stale_penalty: Decimal = Decimal("0")
    #: Net spread after fees, slippage, decay and stale penalty (fraction).
    net_spread: Decimal
    #: Net spread in basis points (1 bps = 0.01%).
    net_bps: Decimal
    #: Total cost of the round trip as a fraction of notional: taker fees on
    #: the opening AND closing legs plus slippage on each side, plus the
    #: latency-decay term. Under ``round_trip=True`` this equals
    #: ``total_fees + slippage + decay``; in entry-only mode it is the entry
    #: cost that fed ``net_spread``.
    round_trip_cost: Decimal = Decimal("0")
    #: Whether ``net_spread`` was scored over the full cycle (four takers)
    #: or the entry only (two takers, legacy).
    round_trip: bool = True
    #: Profitable fillable depth in quote terms, computed by the engine's
    #: liquidity gate from the real order books (max notional that fills while
    #: staying above breakeven after fees). None until a sizing pass runs.
    fillable_quote: Decimal | None = None
    ts: datetime = None  # type: ignore[assignment]

    def model_post_init(self, __context: object) -> None:
        if self.ts is None:
            self.ts = utc_now()