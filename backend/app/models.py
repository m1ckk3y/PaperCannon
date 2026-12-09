"""SQLAlchemy ORM models.

Tables backing the paper-trading loop:

- ``ticks`` — ticker snapshots (one row per observation).
- ``opportunities`` — detected spread opportunities.
- ``symbols`` — user-added symbols (persisted across restarts).
- ``paper_trades`` — simulated arbitrage executions.
- ``paper_balances`` — virtual balances per (exchange, asset); one row also
  stores the canonical ``base`` asset for a symbol, tracked for rebalancing.

Ticks/opportunities are indexed on ``(symbol, exchange, ts)`` for time-series
queries.
"""

from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal

from sqlalchemy import Boolean, DateTime, Index, Integer, Numeric, String
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class Base(DeclarativeBase):
    """Declarative base for all ORM models."""


class SymbolRow(Base):
    """A user-added watch symbol, persisted across restarts."""

    __tablename__ = "symbols"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    symbol: Mapped[str] = mapped_column(String(32), unique=True, nullable=False)
    added_ts: Mapped[object] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow
    )


class TickRow(Base):
    """A persisted ticker snapshot."""

    __tablename__ = "ticks"
    __table_args__ = (
        Index("ix_ticks_symbol_exchange_ts", "symbol", "exchange", "ts"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    symbol: Mapped[str] = mapped_column(String(32), nullable=False)
    exchange: Mapped[str] = mapped_column(String(16), nullable=False)
    bid: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    ask: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    last: Mapped[Decimal | None] = mapped_column(Numeric(24, 12), nullable=True)
    ts: Mapped[object] = mapped_column(DateTime(timezone=True), nullable=False)


class OpportunityRow(Base):
    """A detected spread opportunity."""

    __tablename__ = "opportunities"
    __table_args__ = (
        Index("ix_opp_symbol_exchange_ts", "symbol", "ts"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    symbol: Mapped[str] = mapped_column(String(32), nullable=False)
    buy_exchange: Mapped[str] = mapped_column(String(16), nullable=False)
    sell_exchange: Mapped[str] = mapped_column(String(16), nullable=False)
    buy_price: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    sell_price: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    gross_spread: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    net_spread: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    net_bps: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    slippage: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    ts: Mapped[object] = mapped_column(DateTime(timezone=True), nullable=False)


class PaperTradeRow(Base):
    """A simulated arbitrage execution (two legs) recorded by the engine."""

    __tablename__ = "paper_trades"
    __table_args__ = (
        Index("ix_paper_trades_ts", "ts"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    symbol: Mapped[str] = mapped_column(String(32), nullable=False)
    base: Mapped[str] = mapped_column(String(16), nullable=False)
    quote: Mapped[str] = mapped_column(String(16), nullable=False)
    buy_exchange: Mapped[str] = mapped_column(String(16), nullable=False)
    sell_exchange: Mapped[str] = mapped_column(String(16), nullable=False)
    #: Base amount bought (and sold) on each leg.
    amount: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    buy_price: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    sell_price: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    #: Profit/(loss) in quote terms, after both taker fees and slippage.
    pnl: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    #: Total fees paid (quote terms).
    fees: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    net_bps: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    ts: Mapped[object] = mapped_column(DateTime(timezone=True), nullable=False)


class TradingSwitchRow(Base):
    """A persisted on/off switch for one trading pair or one venue.

    Without persistence the switches lived only in memory: a restart silently
    re-enabled every disabled venue/pair, re-seeded balances on venues the user
    had switched off, and resumed scanning them. Storing them makes "off" mean
    off across restarts.
    """

    __tablename__ = "trading_switches"
    __table_args__ = (
        Index("ix_trading_switches_kind_key", "kind", "key"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    #: ``"symbol"`` for a pair, ``"exchange"`` for a venue.
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    #: Upper-cased pair (``PEARL/USDT``) or lower-cased venue (``bigone``).
    key: Mapped[str] = mapped_column(String(32), nullable=False)
    #: True when the switch is OFF (trading disabled).
    disabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    updated_ts: Mapped[object] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow
    )


class SettingRow(Base):
    """A single persisted runtime setting (key/value).

    The UI's PATCH endpoint mutates engine state in memory; without this table
    every change reverts to the config default on restart, so the panel would
    silently "forget" the user's tuning. Only the settings the user can edit at
    runtime are stored here (``paper_trades``/``paper_balances`` are separate
    concern tables, not settings). Value is a string (Decimal/bool serialised),
    because the fields are heterogeneous.
    """

    __tablename__ = "settings"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    #: Canonical setting name, e.g. ``"paper_rebalance_buffer_trades"``.
    key: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    #: Serialised value (``"2"``, ``"true"``, ``"1.5"``).
    value: Mapped[str] = mapped_column(String(64), nullable=False)
    updated_ts: Mapped[object] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow
    )


class SettingPresetRow(Base):
    """A named snapshot of runtime settings, saved/activated from the UI.

    A preset stores a JSON dict of paper settings (the same keys the PATCH
    endpoint accepts: ``notional_pct``, ``buffer_trades``, ``target_trades``,
    ``fee_ceiling_enabled``, ``max_fee_to_margin``, ``capital`` …). Activating
    one applies every stored key to the engine (and persists the durable subset
    to :class:`SettingRow`), so a one-click switch re-tunes the whole engine.
    At most one preset is ``is_active`` at a time.
    """

    __tablename__ = "setting_presets"
    __table_args__ = (Index("ix_setting_presets_name", "name"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    #: Human/slug name, e.g. ``"seed-1000"``.
    name: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    #: JSON string of the preset's settings (``{"notional_pct": "0.37", …}``).
    settings: Mapped[str] = mapped_column(String(4096), nullable=False)
    #: True for the currently active preset (others cleared on activate).
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_ts: Mapped[object] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow
    )
    updated_ts: Mapped[object] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow
    )


class PaperBalanceRow(Base):
    """Virtual balance for one (exchange, asset) in the paper engine.

    A single row keeps the running quote balance per exchange; separate rows
    track base-asset holdings that accumulate on the buy side and get cleared
    on the sell side (driving the rebalance flag).
    """

    __tablename__ = "paper_balances"
    __table_args__ = (
        Index("ix_paper_balances_exchange_asset", "exchange", "asset"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    exchange: Mapped[str] = mapped_column(String(16), nullable=False)
    asset: Mapped[str] = mapped_column(String(16), nullable=False)
    #: ``"quote"`` for the quote balance, ``"base"`` for base-asset holdings.
    kind: Mapped[str] = mapped_column(String(8), nullable=False)
    amount: Mapped[Decimal] = mapped_column(Numeric(24, 12), nullable=False)
    symbol: Mapped[str] = mapped_column(String(32), nullable=False)
    updated_ts: Mapped[object] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow
    )