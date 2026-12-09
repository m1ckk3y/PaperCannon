"""FastAPI application entrypoint.

Exposes a minimal JSON API and starts the background market-data pipeline
(aggregator + scanner) in the application lifespan.  Paper trading means no
trade execution is wired here at stage 1.

The watch-list is mutable and persisted: ``POST/DELETE /api/symbols`` add or
remove symbols at runtime, and the list survives a restart (SQLite ``symbols``
table, seeded from config on first boot).
"""

from __future__ import annotations

import asyncio
import json
import logging
import logging.handlers
import math
import os
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any, Literal

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from sqlalchemy import delete, select

from .config import get_settings
from .db import dispose_db, init_db, session_scope
from .engine.paper import PaperEngine
from .engine.scanner import Scanner
from .market import symbols as syms
from .market.aggregator import Aggregator, build_connectors
from .models import OpportunityRow, SettingPresetRow, SettingRow, SymbolRow, TickRow
from .schemas import SpreadResult

logger = logging.getLogger(__name__)

#: Largest factor a venue's quote may deviate from the cross-venue median and
#: still be trusted as a reference price. Real cross-venue spreads are basis
#: points; anything past this is a feed error (wrong pair, wrong scale, a
#: stale tick from a delisted market) and must not define a seed size. One bad
#: DOGE/USDT quote at 2.79e-6 — a DOGE/BTC-scale number — seeded 1.07 BILLION
#: DOGE instead of ~54,000, a 20,000x error.
_MAX_PRICE_SPREAD = Decimal("3")

# Rotate the console log to disk so a hot loop can never fill the filesystem
# again (the rebalance bug produced 16 GB in one minute). RotatingFileHandler
# keeps the last N chunks and drops the rest. If ARBITRAGE_LOG_FILE is unset,
# logs stay on stderr (uvicorn/systemd/journal own them there).
_log_file = os.environ.get("ARBITRAGE_LOG_FILE")
if _log_file:
    _handler = logging.handlers.RotatingFileHandler(
        _log_file, maxBytes=20 * 1024 * 1024, backupCount=2, encoding="utf-8"
    )
    _handler.setFormatter(
        logging.Formatter("%(asctime)s %(levelname)s [%(name)s] %(message)s")
    )
    logging.basicConfig(level=logging.INFO, handlers=[_handler])
else:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
    )
    _handler = None


def _attach_uvicorn_loggers() -> None:
    """Route uvicorn's own loggers through our rotating handler.

    ``uvicorn.error`` and ``uvicorn.access`` install their own StreamHandler on
    stderr, so their lines bypass the root handler and would never rotate —
    with the UI polling ``/api/state`` every second that is thousands of
    unrotated lines a day. Rebind them to the file handler when one is
    configured; leave uvicorn to its defaults otherwise.
    """
    if _handler is None:
        return
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        lg = logging.getLogger(name)
        lg.handlers = [_handler]
        lg.propagate = False
        lg.setLevel(logging.INFO)


def _quiet_noisy_loggers() -> None:
    """Keep per-request HTTP chatter out of the log.

    ``httpx`` logs one INFO line per outbound request; at ~20 tickers/second
    with five venues that is the bulk of the log volume and it buries real
    events. Uvicorn re-applies its own logging config after import, so this is
    called again from the lifespan hook to win the last word.
    """
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)
    # The UI polls /api/state once a second; its access line is pure noise.
    logging.getLogger("uvicorn.access").setLevel(logging.WARNING)


_quiet_noisy_loggers()

#: Global handles populated during lifespan; the routes read them.
_state: dict = {"aggregator": None, "scanner": None, "paper": None}


class SymbolIn(BaseModel):
    """Request body for adding a symbol."""

    symbol: str


class TransferIn(BaseModel):
    """Request body for a manual paper rebalance (transfer)."""

    asset: str
    from_exchange: str
    to_exchange: str
    amount: str


class TradingToggleIn(BaseModel):
    """Turn trading on/off for one pair or one exchange."""

    kind: Literal["symbol", "exchange"]
    key: str
    enabled: bool


class SettingsIn(BaseModel):
    """Live-updatable runtime settings."""

    threshold_bps: str | None = None
    rebalance_min_fraction: str | None = None
    trade_notional: str | None = None
    notional_abs: str | None = None
    notional_pct: str | None = None
    auto_rebalance: bool | None = None
    withdrawal_fees: dict[str, dict[str, str]] | None = None
    rebalance_cost_bps: str | None = None
    buffer_trades: str | None = None
    target_trades: str | None = None
    #: Per-route fee ceiling (veto routes whose refill fee exceeds the band's
    #: margin). See ``route_fee_ceiling_block`` in the engine.
    fee_ceiling_enabled: bool | None = None
    #: Slack multiplier on the fee ceiling.
    max_fee_to_margin: str | None = None
    min_trade_quote: str | None = None
    liquidity_depth: int | None = None
    cooldown: float | None = None
    #: Order-book depth used by the scanner for tick-based slippage.
    orderbook_depth: int | None = None
    #: Connector poll interval (seconds) and tick staleness window.
    poll_interval: float | None = None
    stale_after: float | None = None
    #: Max net penalty (fraction) for a quote at/over the staleness threshold
    #: (e.g. "0.0015" = 15 bps). 0 disables. See ``stale_after``.
    stale_max_penalty: str | None = None
    #: Latency-decay rate (fraction of gross spread lost per second of
    #: execution delay). 0 disables.
    spread_decay_per_second: str | None = None
    #: Execution latency (ms) used to scale the decay above. 0 disables.
    execution_latency_ms: int | None = None
    #: Score the spread over the full cycle (four takers) vs entry only.
    round_trip_spread: bool | None = None
    #: Paper engine master switch.
    enabled: bool | None = None
    #: Seed capital per venue (rebalances the %-notional base).
    capital: str | None = None
    #: Quote-equivalent value seeded per base asset on each listing venue.
    base_seed_quote: str | None = None
    #: Stop trading when NET PnL falls this far below zero (positive
    #: magnitude, e.g. "50" means stop at -50).
    stop_pnl_loss: str | None = None
    #: Per-exchange maker/taker fees (fractions, e.g. "0.0016" = 0.16%).
    maker_fees: dict[str, str] | None = None
    taker_fees: dict[str, str] | None = None


class PresetIn(BaseModel):
    """A named preset of runtime settings (values serialised as strings)."""

    name: str
    settings: dict[str, str] = {}


def _coerce_bool(raw: object) -> bool | None:
    """Parse a preset value into a bool or None (heterogeneous JSON)."""
    if raw is None:
        return None
    if isinstance(raw, bool):
        return raw
    return str(raw).strip().lower() in ("true", "1", "yes", "on")


def _int_or_none(raw: object) -> int | None:
    """Parse a preset value into an int, or None (blank/None/"")."""
    if raw is None or raw == "":
        return None
    return int(str(raw))


def _float_or_none(raw: object) -> float | None:
    """Parse a preset value into a float, or None (blank/None/ "")."""
    if raw is None or raw == "":
        return None
    return float(str(raw))


def _parse_fee_map(raw: object) -> dict[str, str] | None:
    """Parse a preset fee map into a dict, or None.

    Fee maps are stored as JSON strings so they fit the ``settings:
    dict[str, str]`` shape; decode them back to a dict so the shared
    settings handler can apply them.
    """
    if raw is None:
        return None
    if isinstance(raw, str):
        try:
            data = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            return None
        return data if isinstance(data, dict) else None
    return raw if isinstance(raw, dict) else None


async def _listing_and_price(
    symbol: str, connectors: dict[str, Any]
) -> tuple[list[str], Decimal]:
    """Return (venues that list *symbol*, a robust reference price).

    The reference price is the MEDIAN of the live mids, not the first one
    seen. A single bad quote used to be enough to wreck the seed: one venue
    answered ~2.79e-6 for DOGE/USDT (a DOGE/BTC-scale number) instead of
    ~0.0558, and because the caller took the first non-zero mid the seed
    became 3000/2.79e-6 ≈ 1.07 BILLION DOGE instead of ~54,000 — a 20,000x
    error that silently poisoned the balances matrix, the rebalance loop and
    the PnL.

    Quotes that disagree with the median by more than ``_MAX_PRICE_SPREAD``
    are dropped before choosing the reference, so a wrong feed degrades the
    price instead of defining it. A venue is still reported as listing the
    pair (its ticker answered) — only its price is distrusted.

    Shared by boot seeding and the "add pair" endpoint so the two cannot
    diverge; both used to carry their own copy of the first-price bug.
    """
    venues: list[str] = []
    mids: list[Decimal] = []
    for name, conn in connectors.items():
        try:
            tick = await conn.get_ticker(symbol)
        except Exception as exc:  # noqa: BLE001 — try the next venue
            logger.debug("listing check %s on %s failed: %s", symbol, name, exc)
            continue
        if tick.mid > 0:
            venues.append(name)
            mids.append(tick.mid)
    if not mids:
        return venues, Decimal("0")

    ordered = sorted(mids)
    median = (
        ordered[len(ordered) // 2]
        if len(ordered) % 2
        else (ordered[len(ordered) // 2 - 1] + ordered[len(ordered) // 2]) / 2
    )
    if median <= 0:
        return venues, Decimal("0")

    trusted = [
        m for m in mids
        if median / m <= _MAX_PRICE_SPREAD and m / median <= _MAX_PRICE_SPREAD
    ]
    if len(trusted) != len(mids):
        logger.warning(
            "listing %s: rejected %d outlier quote(s) %s around median %s",
            symbol, len(mids) - len(trusted),
            [str(m) for m in mids if m not in trusted], median,
        )
    return venues, (trusted[0] if trusted else median)


async def _seed_paper_engine(paper: PaperEngine, aggregator: Aggregator | None) -> None:
    """Reset the paper engine and re-establish starting inventory on real venues.

    Seeds ``paper_starting_quote`` of quote cash on every exchange, then a
    ``paper_base_seed_quote``-worth base holding for **every watched pair** —
    but only on the venues that actually list it (checked via a live ticker).
    Seeding a base on an exchange that doesn't trade the pair would invent
    un-fillable inventory and a fake row in the balances matrix. Shared by boot
    and the Reset button so the two cannot diverge.
    """
    await paper.reset()
    connectors = getattr(aggregator, "_connectors", None) or paper.connectors
    # A venue the user switched off must not be seeded: balances on it would
    # be inventory nobody can trade, and it would show up as a live venue in
    # the matrix again after every restart.
    exchanges = [ex for ex in connectors if paper.is_exchange_enabled(ex)]

    watched = list(aggregator.symbols) if aggregator is not None else []
    for s in get_settings().paper_base_seed_symbols:
        if s not in watched:
            watched.append(s)
    # Same for pairs switched off: seeding a disabled pair recreates its base
    # holdings on every venue and re-arms the rebalance loop for it.
    watched = [s for s in watched if paper.is_symbol_enabled(s)]

    async def _listing(symbol: str) -> tuple[list[str], Decimal]:
        """Delegates to the shared robust-price helper (see its docstring)."""
        return await _listing_and_price(
            symbol, {ex: connectors[ex] for ex in exchanges if ex in connectors}
        )

    # Quote cash on every exchange (always listed, no per-pair check needed).
    await paper.seed(exchanges)

    # Two passes: register every pair's reference price first (so cross-pairs
    # like DOGE/BTC can resolve BTC -> USDT through BTC/USDT), then seed the
    # bases once all prices are known.
    listings: list[tuple[str, list[str]]] = []
    for symbol in watched:
        venues, price = await _listing(symbol)
        await paper.register_symbol(symbol, price, venues)
        listings.append((symbol, venues))
    for symbol, _venues in listings:
        await paper.seed_symbol_base(symbol)


def _balances_to_dict(paper: PaperEngine) -> dict:
    """Serialize ``paper.balances()`` (Decimal -> str)."""
    return {
        ex: {asset: str(amount) for asset, amount in assets.items()}
        for ex, assets in paper.balances().items()
    }


async def _presets_snapshot() -> list[dict]:
    """Return all persisted presets (name, settings, is_active)."""
    async with session_scope() as session:
        rows = (await session.execute(select(SettingPresetRow))).scalars().all()
    return [
        {
            "name": r.name,
            "settings": json.loads(r.settings),
            "is_active": r.is_active,
        }
        for r in rows
    ]


def _spread_to_dict(r: SpreadResult) -> dict:
    """Serialize a SpreadResult for JSON (Decimal -> str)."""
    return {
        "symbol": r.symbol,
        "buy_exchange": r.buy_exchange,
        "sell_exchange": r.sell_exchange,
        "buy_price": str(r.buy_price),
        "sell_price": str(r.sell_price),
        "gross_spread": str(r.gross_spread),
        "total_fees": str(r.total_fees),
        "slippage": str(r.slippage),
        "decay": str(r.decay),
        "stale_penalty": str(r.stale_penalty),
        "net_spread": str(r.net_spread),
        "net_bps": str(r.net_bps),
        "round_trip_cost": str(r.round_trip_cost),
        "round_trip": r.round_trip,
        "fillable_quote": (
            str(r.fillable_quote) if r.fillable_quote is not None else None
        ),
        "ts": r.ts.isoformat() if r.ts else None,
    }


async def _load_symbols() -> list[str]:
    """Return the persisted watch list.

    The ``symbols`` table is seeded from the configured defaults on first boot;
    afterwards the user's persisted list wins. Order is insertion order.
    """
    async with session_scope() as session:
        rows = (await session.execute(select(SymbolRow.symbol))).scalars().all()
    if rows:
        return list(rows)
    # First run: seed from config defaults so the UI is non-empty.
    defaults = get_settings().symbols
    if defaults:
        async with session_scope() as session:
            session.add_all([SymbolRow(symbol=s) for s in defaults])
        return list(defaults)
    return []


async def _persist_add(symbol: str) -> None:
    """Insert *symbol* if absent (idempotent)."""
    async with session_scope() as session:
        exists = (
            await session.execute(
                select(SymbolRow).where(SymbolRow.symbol == symbol)
            )
        ).scalar_one_or_none()
        if exists is None:
            session.add(SymbolRow(symbol=symbol))


async def _persist_remove(symbol: str) -> None:
    """Delete *symbol* if present."""
    async with session_scope() as session:
        await session.execute(delete(SymbolRow).where(SymbolRow.symbol == symbol))


#: Runtime settings the UI sets that must survive a restart. Maps the DB key
#: to (engine attribute, is_bool). Keys use the config's full names; the
#: attributes are the engine's short property names.
_PERSISTED_SETTING_KEYS: tuple[str, ...] = (
    "paper_rebalance_buffer_trades",
    "paper_rebalance_target_trades",
    "paper_fee_ceiling_enabled",
    "paper_max_fee_to_margin_ratio",
    "paper_starting_quote",
    "paper_base_seed_quote",
    "paper_notional_pct",
    "orderbook_depth",
    "poll_interval",
    "stale_after",
    "stale_max_penalty",
    "spread_decay_per_second",
    "execution_latency_ms",
    "round_trip_spread",
)
_PERSISTED_SETTING_ATTRS: dict[str, tuple[str, bool]] = {
    "paper_rebalance_buffer_trades": ("buffer_trades", False),
    "paper_rebalance_target_trades": ("target_trades", False),
    "paper_fee_ceiling_enabled": ("fee_ceiling_enabled", True),
    "paper_max_fee_to_margin_ratio": ("max_fee_to_margin", False),
    "paper_starting_quote": ("capital", False),
    "paper_base_seed_quote": ("base_seed_quote", False),
    "paper_notional_pct": ("notional_pct", False),
}


async def _load_persisted_settings() -> dict[str, str]:
    """Return the persisted runtime settings (key -> serialised value)."""
    async with session_scope() as session:
        rows = (await session.execute(select(SettingRow))).scalars().all()
    return {r.key: r.value for r in rows}


async def _prune_history(opportunities_days: int = 1, ticks_days: int = 1) -> int:
    """Delete history rows older than the retention window.

    ``opportunities`` and ``ticks`` grow on every polling round (a live spread
    inserts one opportunity row per route per cycle, ~43k rows/day at a 2 s
    poll), so without retention SQLite bloats and the ts indexes degrade.
    Returns the number of rows removed.
    """
    now = datetime.now(timezone.utc)
    opp_cutoff = now - timedelta(days=opportunities_days)
    tick_cutoff = now - timedelta(days=ticks_days)
    removed = 0
    async with session_scope() as session:
        opp = await session.execute(
            delete(OpportunityRow).where(OpportunityRow.ts < opp_cutoff)
        )
        tick = await session.execute(
            delete(TickRow).where(TickRow.ts < tick_cutoff)
        )
        removed = (opp.rowcount or 0) + (tick.rowcount or 0)
    if removed:
        logger.info("pruned %d history rows (opps>%dd, ticks>%dd)",
                    removed, opportunities_days, ticks_days)
    return removed


def _dec_field(raw: object, name: str) -> Decimal:
    """Parse a settings payload value into a finite Decimal or 400.

    ``Decimal("NaN")`` / ``Decimal("Infinity")`` parse successfully but explode
    later (``InvalidOperation`` on comparison, or a cooldown that never elapses),
    so non-finite values are rejected right at the API boundary.
    """
    try:
        val = Decimal(str(raw))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"invalid {name}") from exc
    if not val.is_finite():
        raise HTTPException(
            status_code=400, detail=f"{name} must be a finite number"
        )
    return val


async def _persist_settings(updates: dict[str, str]) -> None:
    """Upsert setting rows and prune keys that were cleared.

    ``updates`` maps a canonical key to a serialised value; a value of ``None``
    means "clear the stored override" so the config default applies again.
    """
    if not updates:
        return
    async with session_scope() as session:
        for key, value in updates.items():
            row = (
                await session.execute(
                    select(SettingRow).where(SettingRow.key == key)
                )
            ).scalar_one_or_none()
            if value is None:
                if row is not None:
                    await session.delete(row)
                continue
            if row is None:
                session.add(SettingRow(key=key, value=value))
            else:
                row.value = value


def _apply_persisted_settings(paper: PaperEngine, stored: dict[str, str]) -> None:
    """Push persisted settings onto the engine at boot (before seeding).

    Only settings in :data:`_PERSISTED_SETTING_KEYS` are applied; anything else
    in the table is ignored so a stale key can never inject a bogus value. The
    DB key is the config's long name; :data:`_PERSISTED_SETTING_ATTRS` maps it
    to the engine's short attribute (``buffer_trades``, not
    ``rebalance_buffer_trades``) — setting a property that names the wrong field
    would silently no-op.
    """
    #: Config-level keys that live on the settings singleton, not on ``paper``.
    _SETTINGS_LEVEL_KEYS = {
        "orderbook_depth",
        "poll_interval",
        "stale_after",
        "stale_max_penalty",
        "spread_decay_per_second",
        "execution_latency_ms",
        "round_trip_spread",
    }

    for key in _PERSISTED_SETTING_KEYS:
        raw = stored.get(key)
        if raw is None:
            continue
        if key in _SETTINGS_LEVEL_KEYS:
            # These live on the settings singleton (scanner/engine read them
            # straight off ``get_settings()``), so restore them there directly.
            try:
                if key == "round_trip_spread":
                    value: object = raw.strip().lower() in ("true", "1", "yes", "on")
                elif key in ("orderbook_depth", "execution_latency_ms"):
                    value = int(raw)
                elif key == "poll_interval":
                    value = float(raw)
                elif key == "stale_after":
                    value = float(raw)
                else:  # stale_max_penalty, spread_decay_per_second
                    value = Decimal(raw)
                setattr(get_settings(), key, value)
            except Exception:  # noqa: BLE001
                logger.warning("ignoring invalid persisted setting %s=%r", key, raw)
            continue
        attr, is_bool = _PERSISTED_SETTING_ATTRS[key]
        try:
            value: object
            if is_bool:
                value = raw.strip().lower() in ("true", "1", "yes", "on")
            elif key == "paper_notional_pct" and raw.strip() == "":
                value = None
            else:
                value = Decimal(raw)
        except Exception:  # noqa: BLE001 — a corrupt row must not block boot
            logger.warning("ignoring invalid persisted setting %s=%r", key, raw)
            continue
        setattr(paper, attr, value)
        # Mirror onto the settings singleton where the engine's setters don't
        # already do so, so a restored value is the single source of truth for
        # seeding and re-resolution (capital/base_seed/notional_pct).
        if key in ("paper_starting_quote", "paper_base_seed_quote", "paper_notional_pct"):
            try:
                if value is None and key == "paper_notional_pct":
                    get_settings().paper_notional_pct = None
                else:
                    setattr(get_settings(), key, value)
            except Exception:  # noqa: BLE001
                pass
    if stored:
        logger.info("paper settings restored: %s", {k: stored.get(k) for k in _PERSISTED_SETTING_KEYS if k in stored})


def create_app() -> FastAPI:
    """Build the FastAPI app with its background pipeline wired via lifespan."""

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # Uvicorn applies its own logging config after importing this module,
        # which would restore httpx's per-request INFO spam and its own
        # stderr handlers; re-apply ours here to win the last word.
        _attach_uvicorn_loggers()
        _quiet_noisy_loggers()
        await init_db()
        persisted = await _load_symbols()
        connectors = build_connectors()
        aggregator = Aggregator(connectors, symbols=persisted)
        scanner = Scanner()
        paper = PaperEngine()
        paper.attach_connectors(connectors)
        scanner.attach_connectors(connectors)
        scanner.paper = paper
        aggregator.subscribe(scanner.on_pool_update)

        # Restore the on/off switches BEFORE seeding: a venue or pair the user
        # switched off must not be seeded, scanned, or traded again.
        await paper.load_switches()
        # Restore runtime settings the user tuned via the UI (buffer/target,
        # fee ceiling) so they survive the restart instead of reverting to the
        # config default. Applied before seeding so a restored target/buffer
        # sizes the first seed correctly.
        _apply_persisted_settings(paper, await _load_persisted_settings())

        # Seed the paper engine: reset any prior state, then establish the
        # starting balances (USDT cash + a base holding for every watched pair).
        await _seed_paper_engine(paper, aggregator)

        await aggregator.start()
        _state["aggregator"] = aggregator
        _state["scanner"] = scanner
        _state["paper"] = paper

        # History retention: prune once at boot, then hourly in the background.
        # Best-effort — a failed prune must never take the pipeline down.
        async def _prune_loop() -> None:
            try:
                await _prune_history()
                while True:
                    await asyncio.sleep(3600)
                    await _prune_history()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 — retention is not critical
                logger.warning("history prune failed: %s", exc)

        prune_task = asyncio.create_task(_prune_loop(), name="prune-history")
        _state["prune_task"] = prune_task
        logger.info(
            "arbitrage pipeline started: exchanges=%s symbols=%s threshold=%s bps paper=%s",
            get_settings().exchanges,
            aggregator.symbols,
            get_settings().net_bps_threshold,
            paper.enabled,
        )
        try:
            yield
        finally:
            prune_task.cancel()
            await asyncio.gather(prune_task, return_exceptions=True)
            await aggregator.stop()
            await dispose_db()
            _state["aggregator"] = None
            _state["scanner"] = None
            _state["paper"] = None
            logger.info("arbitrage pipeline stopped")

    app = FastAPI(title="PaperCannon", lifespan=lifespan)

    # The React dev server (localhost:5173) and any future prod origin.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/api/symbols")
    async def list_symbols() -> dict:
        aggregator: Aggregator | None = _state["aggregator"]
        symbols = aggregator.symbols if aggregator is not None else []
        return {"symbols": symbols}

    @app.post("/api/symbols")
    async def add_symbol(body: SymbolIn) -> dict:
        try:
            canonical = syms.normalize(body.symbol)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        aggregator: Aggregator | None = _state["aggregator"]
        if aggregator is None:
            raise HTTPException(status_code=503, detail="pipeline not running")

        if canonical in aggregator.symbols:
            return {"symbol": canonical, "added": False, "symbols": aggregator.symbols}

        aggregator.add_symbol(canonical)
        await _persist_add(canonical)
        # Give the engine the new pair: a base holding ONLY on venues that
        # actually list it, plus a reference price for rebalance sizing.
        paper: PaperEngine | None = _state["paper"]
        if paper is not None:
            venues, ref_price = await _listing_and_price(
                canonical, getattr(aggregator, "_connectors", {})
            )
            await paper.register_symbol(canonical, ref_price, venues)
            # Seed immediately: all other pairs already have their prices
            # registered, so cross-pair conversion resolves here.
            await paper.seed_symbol_base(canonical)
        logger.info("symbol added: %s", canonical)
        return {"symbol": canonical, "added": True, "symbols": aggregator.symbols}

    @app.delete("/api/symbols")
    async def remove_symbol(symbol: str) -> dict:
        # Note: a query parameter rather than a path segment, because the
        # encoded slash ("BTC%2FUSDT") in a path segment is not routed
        # reliably by uvicorn/Starlette.
        canonical = syms.normalize(symbol)

        aggregator: Aggregator | None = _state["aggregator"]
        if aggregator is None:
            raise HTTPException(status_code=503, detail="pipeline not running")

        if canonical not in aggregator.symbols:
            return {"symbol": canonical, "removed": False, "symbols": aggregator.symbols}

        aggregator.remove_symbol(canonical)
        scanner: Scanner | None = _state["scanner"]
        if scanner is not None:
            scanner.drop_symbol(canonical)
        await _persist_remove(canonical)
        logger.info("symbol removed: %s", canonical)
        return {"symbol": canonical, "removed": True, "symbols": aggregator.symbols}

    @app.get("/api/state")
    async def state() -> dict:
        """Aggregate snapshot for the dashboard: ticks + spreads + opportunities."""
        settings = get_settings()
        aggregator: Aggregator | None = _state["aggregator"]
        scanner: Scanner | None = _state["scanner"]

        ticks: dict[str, dict[str, dict]] = {}
        if aggregator is not None:
            pool = aggregator.pool
            for symbol, by_exchange in pool.items():
                entries: dict[str, dict] = {}
                for exchange, tick in by_exchange.items():
                    entries[exchange] = {
                        "bid": str(tick.bid),
                        "ask": str(tick.ask),
                        "last": str(tick.last) if tick.last is not None else None,
                        "ts": tick.ts.isoformat(),
                        "stale": tick.is_stale,
                    }
                ticks[symbol] = entries

        spreads: dict[str, list[dict]] = {}
        opportunities: list[dict] = []
        if scanner is not None:
            for symbol, results in scanner.pair_spreads.items():
                spreads[symbol] = [_spread_to_dict(r) for r in results]
            # Filter opportunities to enabled venues/pairs only: a route that
            # touches a disabled venue (or pair) must not surface in the UI,
            # even though the scanner still records it for the switches to
            # flip back without a rescan.
            off_symbols = (
                _state["paper"].disabled_symbols if _state["paper"] is not None else set()
            )
            off_exchanges = (
                _state["paper"].disabled_exchanges if _state["paper"] is not None else set()
            )
            opportunities = [
                _spread_to_dict(r)
                for r in scanner.opportunities
                if r.symbol not in off_symbols
                and r.buy_exchange not in off_exchanges
                and r.sell_exchange not in off_exchanges
            ]

        # --- paper engine state ---
        paper = _state["paper"]
        # Compute the USDT fee totals once: the dict literal below referenced
        # them three times, re-walking every fee row on each call.
        fee_quote_totals: dict[str, Any] = (
            paper.fees_paid_quote_totals()
            if paper is not None
            else {"by_asset": {}, "by_exchange": {}, "grand": Decimal("0")}
        )
        paper_state: dict = {
            "enabled": paper.enabled if paper is not None else False,
            "trades": [],
            "balances": {},
            "rebalance": {},
            "pnl_gross": "0",
            "pnl_net": "0",
            "rebalance_cost_quote": "0",
            "min_fraction": str(paper.min_fraction) if paper is not None else "0.1",
            "notional": str(paper._notional) if paper is not None else "500",
            "notional_pct": (
                str(paper.notional_pct) if (paper is not None and paper.notional_pct)
                else None
            ),
            "capital": str(paper.capital) if paper is not None else "1000",
            "auto_rebalance": paper.auto_rebalance if paper is not None else True,
            "withdrawal_fees": (
                {ex: {a: str(v) for a, v in assets.items()}
                 for ex, assets in paper._withdrawal_fees.items()}
                if paper is not None else {}
            ),
            "withdrawal_fees_paid": (
                {a: str(v) for a, v in paper.withdrawal_fees_paid.items()}
                if paper is not None else {}
            ),
            "withdrawal_fees_breakdown": (
                {
                    ex: {a: str(v) for a, v in assets.items()}
                    for ex, assets in paper.fees_paid_breakdown.items()
                }
                if paper is not None else {}
            ),
            "withdrawal_fees_quote": (
                {
                    ex: {a: str(v) for a, v in assets.items()}
                    for ex, assets in paper.fees_paid_quote.items()
                }
                if paper is not None else {}
            ),
            "withdrawal_fees_quote_totals": (
                {
                    "by_asset": {a: str(v) for a, v in fee_quote_totals["by_asset"].items()},
                    "by_exchange": {ex: str(v) for ex, v in fee_quote_totals["by_exchange"].items()},
                    "grand": str(fee_quote_totals["grand"]),
                }
                if paper is not None
                else {"by_asset": {}, "by_exchange": {}, "grand": "0"}
            ),
            "disabled_symbols": (
                sorted(paper.disabled_symbols) if paper is not None else []
            ),
            "disabled_exchanges": (
                sorted(paper.disabled_exchanges) if paper is not None else []
            ),
            "transfers": (
                [
                    {
                        "asset": a,
                        "from_exchange": f,
                        "to_exchange": t,
                        "amount": str(amt),
                        "fee": str(fee),
                        "network": net,
                    }
                    for (a, f, t, amt, fee, net) in paper.transfers
                ]
                if paper is not None else []
            ),
            "rebalance_cost_bps": (
                str(paper.rebalance_cost_bps) if paper is not None else "0"
            ),
            "buffer_trades": (
                str(paper.buffer_trades) if paper is not None else "1"
            ),
            "target_trades": (
                str(paper.target_trades) if paper is not None else "3"
            ),
            "fee_ceiling_enabled": (
                paper.fee_ceiling_enabled if paper is not None else True
            ),
            "max_fee_to_margin": (
                str(paper.max_fee_to_margin) if paper is not None else "1.5"
            ),
            "min_trade_quote": (
                str(paper.min_trade_quote) if paper is not None else "50"
            ),
            "stop_pnl_loss": (
                str(paper.stop_pnl_loss)
                if paper is not None and paper.stop_pnl_loss is not None
                else None
            ),
            "halt_reason": paper.stop_reason() if paper is not None else None,
            "liquidity_depth": paper.liquidity_depth if paper is not None else 20,
            "cooldown": paper.cooldown if paper is not None else 5.0,
            "notional_abs": (
                str(paper.notional_abs) if paper is not None else "500"
            ),
            "orderbook_depth": get_settings().orderbook_depth,
            "poll_interval": get_settings().poll_interval,
            "stale_after": get_settings().stale_after,
            "stale_max_penalty": str(get_settings().stale_max_penalty),
            "spread_decay_per_second": str(get_settings().spread_decay_per_second),
            "execution_latency_ms": get_settings().execution_latency_ms,
            "round_trip_spread": get_settings().round_trip_spread,
            "maker_fees": {
                ex: str(get_settings().exchange_config(ex).maker_fee)
                for ex in get_settings().exchanges
            },
            "taker_fees": {
                ex: str(get_settings().exchange_config(ex).taker_fee)
                for ex in get_settings().exchanges
            },
            "effective_threshold_bps": (
                str(scanner.threshold_bps + paper.effective_threshold_range()[0])
                if (scanner is not None and paper is not None) else None
            ),
            "effective_threshold_min": (
                str(scanner.threshold_bps + paper.effective_threshold_range()[0])
                if (scanner is not None and paper is not None) else None
            ),
            "effective_threshold_max": (
                str(scanner.threshold_bps + paper.effective_threshold_range()[1])
                if (scanner is not None and paper is not None) else None
            ),
        }
        if paper is not None:
            paper_state["pnl_gross"] = str(paper.total_pnl())
            paper_state["pnl_net"] = str(paper.net_pnl())
            paper_state["rebalance_cost_quote"] = str(paper.rebalance_cost_total())
            paper_state["trades"] = [
                {
                    "symbol": t.symbol,
                    "base": t.base,
                    "quote": t.quote,
                    "buy_exchange": t.buy_exchange,
                    "sell_exchange": t.sell_exchange,
                    "amount": str(t.amount),
                    "buy_price": str(t.buy_price),
                    "sell_price": str(t.sell_price),
                    "pnl": str(t.pnl),
                    "fees": str(t.fees),
                    "net_bps": str(t.net_bps),
                    "round_trip_cost": str(t.round_trip_cost),
                    "ts": datetime.fromtimestamp(t.ts, tz=timezone.utc).isoformat(),
                }
                for t in paper.trades
            ]
            paper_state["balances"] = {
                ex: {asset: str(amount) for asset, amount in assets.items()}
                for ex, assets in paper.balances().items()
            }
            paper_state["rebalance"] = paper.rebalance_flags()

        return {
            "now": datetime.now(timezone.utc).isoformat(),
            "exchanges": settings.exchanges,
            "symbols": aggregator.symbols if aggregator is not None else [],
            "threshold_bps": str(
                scanner.threshold_bps if scanner is not None else settings.net_bps_threshold
            ),
            "ticks": ticks,
            "spreads": spreads,
            "opportunities": opportunities,
            "presets": await _presets_snapshot(),
            "paper": paper_state,
        }

    # ------------------------------------------------------------------ #
    # Paper engine controls
    # ------------------------------------------------------------------ #
    @app.post("/api/paper/pause")
    async def paper_pause() -> dict:
        paper = _state["paper"]
        if paper is None:
            raise HTTPException(status_code=503, detail="pipeline not running")
        paper.set_enabled(False)
        logger.info("paper engine paused")
        return {"enabled": False}

    @app.post("/api/paper/resume")
    async def paper_resume() -> dict:
        paper = _state["paper"]
        if paper is None:
            raise HTTPException(status_code=503, detail="pipeline not running")
        paper.set_enabled(True)
        logger.info("paper engine resumed")
        return {"enabled": True}

    @app.post("/api/paper/rebalance")
    async def paper_rebalance_now() -> dict:
        """Manually trigger an immediate cross-exchange rebalance."""
        paper = _state["paper"]
        if paper is None:
            raise HTTPException(status_code=503, detail="pipeline not running")
        n = await paper.rebalance_all()
        return {"ok": True, "transfers": n, "balances": _balances_to_dict(paper)}

    @app.post("/api/paper/trading-toggle")
    async def paper_trading_toggle(body: TradingToggleIn) -> dict:
        """Switch trading on/off for one pair or one exchange.

        A disabled pair/venue keeps showing spreads (the scanner is unaffected)
        but the paper engine skips execution. Purely a paper-execution filter;
        real orders are never placed either way.
        """
        paper = _state["paper"]
        if paper is None:
            raise HTTPException(status_code=503, detail="pipeline not running")
        if body.kind == "symbol":
            paper.set_symbol_enabled(body.key.upper(), body.enabled)
            logger.info("trading %s for symbol %s", "enabled" if body.enabled else "disabled", body.key)
            if not body.enabled:
                scanner = _state["scanner"]
                if scanner is not None:
                    scanner.drop_symbol(body.key.upper())
        elif body.kind == "exchange":
            paper.set_exchange_enabled(body.key.lower(), body.enabled)
            logger.info("trading %s for exchange %s", "enabled" if body.enabled else "disabled", body.key)
        else:
            raise HTTPException(status_code=400, detail="kind must be 'symbol' or 'exchange'")
        # Persist so the switch survives a restart (it used to live only in
        # memory, and a reboot re-enabled every disabled venue/pair).
        await paper.persist_switches()
        return {
            "ok": True,
            "disabled_symbols": sorted(paper.disabled_symbols),
            "disabled_exchanges": sorted(paper.disabled_exchanges),
        }

    @app.post("/api/paper/transfer")
    async def paper_transfer(body: TransferIn) -> dict:
        paper = _state["paper"]
        if paper is None:
            raise HTTPException(status_code=503, detail="pipeline not running")
        try:
            amount = Decimal(body.amount)
        except Exception as exc:
            raise HTTPException(status_code=400, detail="invalid amount") from exc
        # ``Decimal("NaN")`` parses fine but raises ``InvalidOperation`` on
        # ``<= 0``; reject non-finite values before they reach the engine.
        if not amount.is_finite() or amount <= 0:
            raise HTTPException(
                status_code=400, detail="amount must be a finite positive number"
            )

        ok = await paper.transfer(
            asset=body.asset.strip().upper(),
            from_exchange=body.from_exchange.strip().lower(),
            to_exchange=body.to_exchange.strip().lower(),
            amount=amount,
        )
        if not ok:
            raise HTTPException(status_code=400, detail="transfer failed: insufficient balance or invalid arguments")
        return {"ok": True, "balances": _balances_to_dict(paper)}

    @app.post("/api/paper/reset")
    async def paper_reset() -> dict:
        paper = _state["paper"]
        if paper is None:
            raise HTTPException(status_code=503, detail="pipeline not running")
        # Same seeding path as boot, so a reset cannot leave a watched pair
        # without its base (which would silently disable it).
        await _seed_paper_engine(paper, _state["aggregator"])
        logger.info("paper engine reset + reseeded")
        return {"ok": True, "balances": _balances_to_dict(paper)}

    @app.patch("/api/settings")
    async def patch_settings(body: SettingsIn) -> dict:
        """Apply live runtime settings (threshold, rebalance fraction, notional)."""
        scanner: Scanner | None = _state["scanner"]
        paper = _state["paper"]

        if body.threshold_bps is not None:
            val = _dec_field(body.threshold_bps, "threshold_bps")
            if val < 0:
                raise HTTPException(status_code=400, detail="threshold_bps must be >= 0")
            if scanner is not None:
                scanner.threshold_bps = val
            if paper is not None:
                paper.threshold_bps = val

        if body.rebalance_min_fraction is not None:
            val = _dec_field(body.rebalance_min_fraction, "rebalance_min_fraction")
            if not (0 <= val <= 1):
                raise HTTPException(status_code=400, detail="rebalance_min_fraction must be in [0,1]")
            if paper is not None:
                paper.min_fraction = val

        if body.trade_notional is not None:
            val = _dec_field(body.trade_notional, "trade_notional")
            if val <= 0:
                raise HTTPException(status_code=400, detail="trade_notional must be > 0")
            if paper is not None:
                # Absolute notional disables percentage mode.
                paper.notional = val

        if body.notional_abs is not None and paper is not None:
            val = _dec_field(body.notional_abs, "notional_abs")
            if val <= 0:
                raise HTTPException(status_code=400, detail="notional_abs must be > 0")
            # Set the absolute fallback WITHOUT leaving percentage mode.
            paper._notional_abs = val
            paper._resolve_notional()

        if body.notional_pct is not None:
            if body.notional_pct.strip() == "":
                if paper is not None:
                    paper.notional_pct = None
            else:
                val = _dec_field(body.notional_pct, "notional_pct")
                if not (0 < val <= Decimal("0.5")):
                    raise HTTPException(
                        status_code=400,
                        detail="notional_pct must be in (0, 0.5] — above 0.5 drains the buffer",
                    )
                if paper is not None:
                    paper.notional_pct = val

        if body.auto_rebalance is not None and paper is not None:
            paper.auto_rebalance = body.auto_rebalance

        if body.rebalance_cost_bps is not None and paper is not None:
            val = _dec_field(body.rebalance_cost_bps, "rebalance_cost_bps")
            if val < 0:
                raise HTTPException(status_code=400, detail="rebalance_cost_bps must be >= 0")
            paper.rebalance_cost_bps = val

        if body.buffer_trades is not None and paper is not None:
            val = _dec_field(body.buffer_trades, "buffer_trades")
            if val <= 0:
                raise HTTPException(status_code=400, detail="buffer_trades must be > 0")
            # The buffer is a balance FLOOR and the target is where a refill
            # lands, so buffer == target means the refill band has zero width:
            # the top-up asks for nothing, the venue stays depleted and every
            # pass fires another transfer. Measured: 200 transfers on 200
            # trades, one withdrawal fee per trade.
            if paper.target_trades > 0 and val >= paper.target_trades:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"buffer_trades ({val}) must be < target_trades "
                        f"({paper.target_trades}) — a zero-width refill band "
                        "rebalances after every single trade"
                    ),
                )
            paper.buffer_trades = val

        if body.target_trades is not None and paper is not None:
            val = _dec_field(body.target_trades, "target_trades")
            if val <= 0:
                raise HTTPException(status_code=400, detail="target_trades must be > 0")
            if paper.buffer_trades > 0 and val <= paper.buffer_trades:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"target_trades ({val}) must be > buffer_trades "
                        f"({paper.buffer_trades}) — a zero-width refill band "
                        "rebalances after every single trade"
                    ),
                )
            paper.target_trades = val

        if body.fee_ceiling_enabled is not None and paper is not None:
            paper.fee_ceiling_enabled = body.fee_ceiling_enabled

        if body.max_fee_to_margin is not None and paper is not None:
            val = _dec_field(body.max_fee_to_margin, "max_fee_to_margin")
            if val <= 0:
                raise HTTPException(
                    status_code=400, detail="max_fee_to_margin must be > 0"
                )
            paper.max_fee_to_margin = val

        if body.min_trade_quote is not None and paper is not None:
            val = _dec_field(body.min_trade_quote, "min_trade_quote")
            if val < 0:
                raise HTTPException(status_code=400, detail="min_trade_quote must be >= 0")
            paper.min_trade_quote = val

        for field_name, attr in (("stop_pnl_loss", "stop_pnl_loss"),):
            raw = getattr(body, field_name)
            if raw is None or paper is None:
                continue
            text_v = str(raw).strip()
            if text_v == "" or _dec_field(text_v, field_name) == 0:
                # Clearing the field disables that limit.
                setattr(paper, attr, None)
                setattr(
                    get_settings(),
                    "paper_" + attr,
                    None,
                )
                continue
            val = _dec_field(text_v, field_name)
            if val < 0:
                raise HTTPException(
                    status_code=400, detail=f"{field_name} must be >= 0"
                )
            setattr(paper, attr, val)
            setattr(get_settings(), "paper_" + attr, val)

        if body.liquidity_depth is not None and paper is not None:
            if body.liquidity_depth < 1:
                raise HTTPException(status_code=400, detail="liquidity_depth must be >= 1")
            paper.liquidity_depth = body.liquidity_depth

        if body.cooldown is not None and paper is not None:
            # ``float("nan")`` passes ``< 0`` (always False), and an engine with
            # ``cooldown=nan`` never fires any route again.
            if not math.isfinite(body.cooldown) or body.cooldown < 0:
                raise HTTPException(
                    status_code=400, detail="cooldown must be a finite number >= 0"
                )
            paper.cooldown = body.cooldown

        if body.enabled is not None and paper is not None:
            paper.set_enabled(body.enabled)

        if body.capital is not None and paper is not None:
            val = _dec_field(body.capital, "capital")
            if val <= 0:
                raise HTTPException(status_code=400, detail="capital must be > 0")
            settings = get_settings()
            settings.paper_starting_quote = val
            paper.capital = val
            # Base seeding must follow the same number: ``capital`` used to
            # move only the trade-size base, so Reset kept seeding each venue
            # with the boot-time quote AND the old base value. Keep the two in
            # lockstep unless base_seed_quote is set explicitly below.
            if body.base_seed_quote is None:
                settings.paper_base_seed_quote = val
                paper.base_seed_quote = val

        if body.base_seed_quote is not None and paper is not None:
            bval = _dec_field(body.base_seed_quote, "base_seed_quote")
            if bval <= 0:
                raise HTTPException(
                    status_code=400, detail="base_seed_quote must be > 0"
                )
            get_settings().paper_base_seed_quote = bval
            paper.base_seed_quote = bval

        if body.orderbook_depth is not None:
            if body.orderbook_depth < 1:
                raise HTTPException(status_code=400, detail="orderbook_depth must be >= 1")
            get_settings().orderbook_depth = body.orderbook_depth
            if scanner is not None:
                scanner.depth = body.orderbook_depth

        if body.poll_interval is not None:
            if not math.isfinite(body.poll_interval) or body.poll_interval <= 0:
                raise HTTPException(
                    status_code=400, detail="poll_interval must be a finite number > 0"
                )
            get_settings().poll_interval = body.poll_interval

        if body.stale_after is not None:
            if not math.isfinite(body.stale_after) or body.stale_after <= 0:
                raise HTTPException(
                    status_code=400, detail="stale_after must be a finite number > 0"
                )
            get_settings().stale_after = body.stale_after

        if body.stale_max_penalty is not None:
            smp = _dec_field(body.stale_max_penalty, "stale_max_penalty")
            if smp < 0:
                raise HTTPException(
                    status_code=400, detail="stale_max_penalty must be >= 0"
                )
            get_settings().stale_max_penalty = smp

        if body.spread_decay_per_second is not None:
            sd = _dec_field(body.spread_decay_per_second, "spread_decay_per_second")
            if sd < 0:
                raise HTTPException(
                    status_code=400, detail="spread_decay_per_second must be >= 0"
                )
            get_settings().spread_decay_per_second = sd

        if body.execution_latency_ms is not None:
            if not math.isfinite(body.execution_latency_ms) or body.execution_latency_ms < 0:
                raise HTTPException(
                    status_code=400,
                    detail="execution_latency_ms must be a finite number >= 0",
                )
            get_settings().execution_latency_ms = body.execution_latency_ms

        if body.round_trip_spread is not None:
            get_settings().round_trip_spread = body.round_trip_spread

        if body.maker_fees is not None or body.taker_fees is not None:
            settings = get_settings()
            for which, payload in (
                ("maker", body.maker_fees),
                ("taker", body.taker_fees),
            ):
                if payload is None:
                    continue
                for exch, raw in payload.items():
                    val = _dec_field(raw, f"{which}_fees for {exch}")
                    if val < 0:
                        raise HTTPException(
                            status_code=400, detail=f"{which}_fee for {exch} must be >= 0"
                        )
                    cfg = settings.exchange_config(exch)
                    if which == "maker":
                        cfg.maker_fee = val
                    else:
                        cfg.taker_fee = val

        if body.withdrawal_fees is not None and paper is not None:
            fees: dict[str, dict[str, Decimal]] = {}
            for exch, assets in body.withdrawal_fees.items():
                fees[exch] = {
                    a: _dec_field(v, "withdrawal_fees") for a, v in assets.items()
                }
            paper._withdrawal_fees = fees

        # Persist the settings the user is allowed to tune at runtime, so they
        # survive a restart. Only these keys are stored; other fields are
        # session-scoped or live in their own concern tables.
        if paper is not None:
            updates: dict[str, str] = {}
            if body.buffer_trades is not None:
                updates["paper_rebalance_buffer_trades"] = str(paper.buffer_trades)
            if body.target_trades is not None:
                updates["paper_rebalance_target_trades"] = str(paper.target_trades)
            if body.fee_ceiling_enabled is not None:
                updates["paper_fee_ceiling_enabled"] = (
                    "true" if paper.fee_ceiling_enabled else "false"
                )
            if body.max_fee_to_margin is not None:
                updates["paper_max_fee_to_margin_ratio"] = str(paper.max_fee_to_margin)
            if body.capital is not None:
                updates["paper_starting_quote"] = str(paper.capital)
            if body.base_seed_quote is not None:
                updates["paper_base_seed_quote"] = str(paper.base_seed_quote)
            if body.notional_pct is not None:
                updates["paper_notional_pct"] = (
                    "" if paper.notional_pct is None else str(paper.notional_pct)
                )
            if body.orderbook_depth is not None:
                updates["orderbook_depth"] = str(get_settings().orderbook_depth)
            if body.poll_interval is not None:
                updates["poll_interval"] = str(get_settings().poll_interval)
            if body.stale_after is not None:
                updates["stale_after"] = str(get_settings().stale_after)
            if body.stale_max_penalty is not None:
                updates["stale_max_penalty"] = str(get_settings().stale_max_penalty)
            if body.spread_decay_per_second is not None:
                updates["spread_decay_per_second"] = str(get_settings().spread_decay_per_second)
            if body.execution_latency_ms is not None:
                updates["execution_latency_ms"] = str(get_settings().execution_latency_ms)
            if body.round_trip_spread is not None:
                updates["round_trip_spread"] = (
                    "true" if get_settings().round_trip_spread else "false"
                )
            if updates:
                await _persist_settings(updates)

        return {
            "threshold_bps": str(scanner.threshold_bps) if scanner is not None else None,
            "rebalance_min_fraction": str(paper.min_fraction) if paper is not None else None,
            "trade_notional": str(paper._notional) if paper is not None else None,
            "notional_pct": (
                str(paper.notional_pct) if (paper is not None and paper.notional_pct)
                else None
            ),
            "auto_rebalance": paper.auto_rebalance if paper is not None else None,
            "rebalance_cost_bps": str(paper.rebalance_cost_bps) if paper is not None else None,
            "buffer_trades": str(paper.buffer_trades) if paper is not None else None,
            "target_trades": str(paper.target_trades) if paper is not None else None,
            "fee_ceiling_enabled": (
                paper.fee_ceiling_enabled if paper is not None else None
            ),
            "max_fee_to_margin": (
                str(paper.max_fee_to_margin) if paper is not None else None
            ),
            "min_trade_quote": str(paper.min_trade_quote) if paper is not None else None,
            "liquidity_depth": paper.liquidity_depth if paper is not None else None,
            "cooldown": paper.cooldown if paper is not None else None,
            "enabled": paper.enabled if paper is not None else None,
            "capital": str(paper.capital) if paper is not None else None,
            "orderbook_depth": get_settings().orderbook_depth,
            "poll_interval": get_settings().poll_interval,
            "stale_after": get_settings().stale_after,
            "stale_max_penalty": str(get_settings().stale_max_penalty),
            "spread_decay_per_second": str(get_settings().spread_decay_per_second),
            "execution_latency_ms": get_settings().execution_latency_ms,
            "round_trip_spread": get_settings().round_trip_spread,
            "maker_fees": {
                ex: str(get_settings().exchange_config(ex).maker_fee)
                for ex in get_settings().exchanges
            },
            "taker_fees": {
                ex: str(get_settings().exchange_config(ex).taker_fee)
                for ex in get_settings().exchanges
            },
            "effective_threshold_bps": (
                str(scanner.threshold_bps + paper.rebalance_cost_bps)
                if (scanner is not None and paper is not None) else None
            ),
            "withdrawal_fees": (
                {ex: {a: str(v) for a, v in assets.items()}
                 for ex, assets in paper._withdrawal_fees.items()}
                if paper is not None else {}
            ),
        }

    # ------------------------------------------------------------------ #
    # Settings presets
    # ------------------------------------------------------------------ #
    @app.get("/api/settings/presets")
    async def list_presets() -> dict:
        """Return all saved presets (and which one is active)."""
        return {"presets": await _presets_snapshot()}

    @app.post("/api/settings/presets")
    async def save_preset(body: PresetIn) -> dict:
        """Create/overwrite a named preset from a dict of settings.

        Values are the same string-serialised shape the PATCH endpoint accepts,
        so a preset can be replayed through ``SettingsIn`` on activation.
        """
        name = body.name.strip()
        if not name:
            raise HTTPException(status_code=400, detail="preset name is required")
        if not body.settings:
            raise HTTPException(status_code=400, detail="preset settings are empty")

        async with session_scope() as session:
            row = (
                await session.execute(
                    select(SettingPresetRow).where(SettingPresetRow.name == name)
                )
            ).scalar_one_or_none()
            if row is None:
                row = SettingPresetRow(name=name, settings="{}")
                session.add(row)
            row.settings = json.dumps(body.settings)
        return {"name": name, "saved": True}

    @app.post("/api/settings/presets/activate")
    async def activate_preset(body: PresetIn) -> dict:
        """Activate a preset: apply its settings to the live engine.

        Loads the stored settings (optionally enriched by ``body.settings``),
        marks it the only active preset, and replays the values through the
        shared ``patch_settings`` handler so validation + durable persistence
        are identical to editing the panel by hand.
        """
        name = body.name.strip()
        if not name:
            raise HTTPException(status_code=400, detail="preset name is required")

        async with session_scope() as session:
            row = (
                await session.execute(
                    select(SettingPresetRow).where(SettingPresetRow.name == name)
                )
            ).scalar_one_or_none()
            if row is None:
                raise HTTPException(status_code=404, detail=f"preset {name!r} not found")

            stored = json.loads(row.settings)
            if body.settings:
                stored.update(body.settings)
            row.settings = json.dumps(stored)

            # Mark this the only active preset.
            rows = (await session.execute(select(SettingPresetRow))).scalars().all()
            for r in rows:
                r.is_active = (r.name == name)

        # Replay through the settings handler (validation + live apply + persist).
        # Preset keys use the same names SettingsIn expects.
        body_in = SettingsIn(
            threshold_bps=stored.get("threshold_bps"),
            rebalance_min_fraction=stored.get("rebalance_min_fraction"),
            notional_pct=stored.get("notional_pct"),
            notional_abs=stored.get("notional_abs"),
            buffer_trades=stored.get("buffer_trades"),
            target_trades=stored.get("target_trades"),
            fee_ceiling_enabled=_coerce_bool(stored.get("fee_ceiling_enabled")),
            max_fee_to_margin=stored.get("max_fee_to_margin"),
            min_trade_quote=stored.get("min_trade_quote"),
            rebalance_cost_bps=stored.get("rebalance_cost_bps"),
            auto_rebalance=_coerce_bool(stored.get("auto_rebalance")),
            capital=stored.get("capital"),
            base_seed_quote=stored.get("base_seed_quote"),
            orderbook_depth=_int_or_none(stored.get("orderbook_depth")),
            poll_interval=_float_or_none(stored.get("poll_interval")),
            stale_after=_float_or_none(stored.get("stale_after")),
            stale_max_penalty=stored.get("stale_max_penalty"),
            spread_decay_per_second=stored.get("spread_decay_per_second"),
            execution_latency_ms=_int_or_none(stored.get("execution_latency_ms")),
            round_trip_spread=_coerce_bool(stored.get("round_trip_spread")),
            maker_fees=_parse_fee_map(stored.get("maker_fees")),
            taker_fees=_parse_fee_map(stored.get("taker_fees")),
        )
        await patch_settings(body_in)

        return {"name": name, "active": True}

    @app.delete("/api/settings/presets/{name}")
    async def delete_preset(name: str) -> dict:
        """Delete a named preset."""
        async with session_scope() as session:
            row = (
                await session.execute(
                    select(SettingPresetRow).where(SettingPresetRow.name == name)
                )
            ).scalar_one_or_none()
            if row is not None:
                await session.delete(row)
        return {"name": name, "deleted": row is not None}

    return app


app = create_app()


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("backend.app.main:app", host="127.0.0.1", port=8000, reload=False)