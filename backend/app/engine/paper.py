"""Paper-trading execution engine (no real orders).

When the scanner finds an above-threshold spread, this engine *simulates*
executing it:

- buy on ``buy_exchange`` at best-ask, sell on ``sell_exchange`` at best-bid,
  both at taker fees, using the configured notional;
- mutates a virtual quote balance per exchange and a virtual base-asset
  holding (which drives the rebalance flag);
- records the execution in ``paper_trades`` and the balances in
  ``paper_balances``.

A cooldown window de-duplicates the same route so a persistently-live spread
doesn't fire hundreds of trades a second.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections import deque
from decimal import Decimal
from typing import Any, NamedTuple

from ..config import get_settings
from ..db import session_scope
from ..models import PaperBalanceRow, PaperTradeRow, TradingSwitchRow
from ..schemas import SpreadResult, Tick

from sqlalchemy import delete, select

logger = logging.getLogger(__name__)

#: Max trades/balance snapshots kept in memory for the API/UI.
_MAX_TRADES = 200

#: Hard cap on transfers attempted for one asset in a single rebalance pass.
#: The donor loop must terminate even if a venue keeps failing; each venue can
#: supply at most one successful transfer per pass, so this is generous.
_MAX_REBALANCE_STEPS = 32

#: How far a seeded base holding's notional may exceed the configured
#: ``base_seed_quote``. A corrupt reference price turns the seed
#: ``quote/price`` into an arbitrarily large number of coins; anything past
#: this factor is refused instead of written to the balances matrix, because
#: every later transfer, rebalance and PnL figure inherits the error.
_MAX_SEED_FACTOR = Decimal("10")


class PaperFilledTrade(NamedTuple):
    """An executed trade, kept in memory for the API/UI."""

    symbol: str
    base: str
    quote: str
    buy_exchange: str
    sell_exchange: str
    amount: Decimal
    buy_price: Decimal
    sell_price: Decimal
    pnl: Decimal
    fees: Decimal
    net_bps: Decimal
    ts: float
    #: Round-trip cost (fees + slippage on the entry AND exit legs) priced when
    #: the trade was sized over the full cycle. 0/None for legacy sizing.
    round_trip_cost: Decimal = Decimal("0")


class PaperBalance(NamedTuple):
    """One virtual balance snapshot for the UI."""

    exchange: str
    asset: str
    kind: str
    amount: Decimal
    symbol: str


class PaperEngine:
    """Simulates arbitrage executions against found spreads.

    Balances are *per exchange* so the rebalance flag is meaningful: buying on
    A (spending USDT on A) and selling on B (accumulating USDT on B) creates a
    cross-exchange inventory skew that eventually needs a transfer.
    """

    def __init__(self) -> None:
        settings = get_settings()
        self._enabled = settings.paper_enabled
        #: Serialises all balance mutations (execute, transfer, rebalance) so a
        #: manual transfer concurrent with the scan loop cannot lose an update
        #: (lost-update: both read the same pre-mutation balance, both write).
        self._balance_lock = asyncio.Lock()
        self._notional = settings.paper_trade_notional
        self._notional_abs = settings.paper_trade_notional
        self._capital = settings.paper_starting_quote
        self._notional_pct = settings.paper_notional_pct
        self._resolve_notional()
        self._base_seed_quote = settings.paper_base_seed_quote
        self._base_seed_symbols = list(settings.paper_base_seed_symbols)
        self._cooldown = settings.opportunity_cooldown
        self._min_fraction = settings.paper_rebalance_min_fraction
        self._auto_rebalance = settings.paper_auto_rebalance
        self._buffer_trades = settings.paper_rebalance_buffer_trades
        self._target_trades = settings.paper_rebalance_target_trades
        self._rebalance_cost_bps = settings.paper_rebalance_cost_bps
        #: Per-route cost ceiling: refuse a route whose refill withdrawal fee
        #: exceeds what one refill band can plausibly earn back. A flat fee is
        #: only economic when the volume it amortises over earns more than it.
        self._fee_ceiling_enabled = settings.paper_fee_ceiling_enabled
        self._max_fee_to_margin = settings.paper_max_fee_to_margin_ratio
        self._min_trade_quote = settings.paper_min_trade_quote
        self._liquidity_depth = settings.paper_liquidity_depth
        #: Live entry threshold (bps) mirrored from the scanner; the cost-aware
        #: gate adds ``_rebalance_cost_bps`` on top of it.
        self._threshold_bps = settings.net_bps_threshold
        #: Stop-trading limits on net PnL (quote terms). None = no limit.
        self._stop_pnl_loss: Decimal | None = settings.paper_stop_pnl_loss
        self._withdrawal_fees: dict[str, dict[str, Decimal]] = {
            exch: dict(assets) for exch, assets in settings.paper_withdrawal_fees.items()
        }
        #: Canonical network name -> accepted raw spellings. Must be set before
        #: ``_networks`` below, whose keys are normalised through it.
        self._network_aliases: dict[str, list[str]] = {
            k: list(v) for k, v in settings.paper_network_aliases.items()
        }
        #: Per-asset network map: exchange -> asset -> network -> {fee,min,wd,dep}.
        #: Both directions are tracked because a transfer needs a network the
        #: sender can withdraw on AND the receiver can deposit on — those sets
        #: differ (BigONE accepts USDT on Solana but cannot withdraw there).
        self._networks: dict[str, dict[str, dict[str, dict]]] = {
            exch: {
                asset.upper(): {
                    self._norm_network(net): dict(info)
                    for net, info in nets.items()
                }
                for asset, nets in assets.items()
            }
            for exch, assets in settings.paper_networks.items()
        }

        #: Exchanges known to the engine (set by :meth:`seed`).
        self._exchanges: list[str] = []
        #: Reference price per seed symbol (set by :meth:`seed`), kept to convert
        #: the base working buffer from quote terms to asset units.
        self._ref_prices: dict[str, Decimal] = {}
        #: Live connectors (set by :meth:`attach_connectors`) for book reads.
        self._connectors: dict = {}
        #: Cumulative withdrawal fees paid per asset (asset units).
        self.withdrawal_fees_paid: dict[str, Decimal] = {}
        #: Cumulative withdrawal fees paid per (exchange, asset) — the source
        #: venue charges them, so this is the matrix the UI breaks down.
        self._fees_paid_breakdown: dict[tuple[str, str], Decimal] = {}
        #: Cumulative withdrawal fees paid per (exchange, asset, network) —
        #: the source venue charges them on a specific network, so the UI can
        #: show which one was used (Gate costs 0.04 on Aptos vs 1.5 on TRC20,
        #: a 37x spread that matters when judging rebalance spend).
        self._fees_paid_by_network: dict[tuple[str, str, str], Decimal] = {}
        #: Pairs the user switched off for trading (spreads still shown).
        self._disabled_symbols: set[str] = set()
        #: Venues the user switched off (neither leg may touch them).
        self._disabled_exchanges: set[str] = set()
        #: Pending (kind, key) switch changes waiting to be flushed to the DB.
        self._switches_dirty: set[tuple[str, str]] = set()
        #: Last time a "transfer skip" warning was logged per (asset, from, to),
        #: so a chronically short venue cannot flood the log.
        self._last_skip_log: dict[tuple[str, str, str], float] = {}
        #: Last time the PnL-halt message was logged (throttle: the gate runs
        #: on every opportunity, so an unthrottled line floods the log).
        self._last_halt_log: float = 0.0
        #: Recent transfers, newest first: (asset, from, to, amount, fee, network).
        self.transfers: deque[tuple[str, str, str, Decimal, Decimal, str | None]] = deque(
            maxlen=_MAX_TRADES
        )
        #: Last execution time per (buy_ex, sell_ex, symbol) for de-duping.
        self._last_fired: dict[tuple[str, str, str], float] = {}
        #: In-memory trade log, newest first.
        self.trades: deque[PaperFilledTrade] = deque(maxlen=_MAX_TRADES)
        #: Quote value of recent fills, used to calibrate the amortisation
        #: denominator. The configured notional is the *target* size; the real
        #: fill is often smaller (order-book sizing, min_fraction), and pricing
        #: the refill fee over the nominal understates the true drag.
        self._recent_fill_quote: deque[Decimal] = deque(maxlen=_MAX_TRADES)
        #: Current balances: (exchange, asset) -> Decimal.
        self._balances: dict[tuple[str, str], Decimal] = {}
        #: Quote assets tracked per symbol ("USDT"/"USDC").
        self._quotes: dict[str, str] = {}
        #: Per-symbol whitelist of venues that actually list it, from the live
        #: ticker probe. Rebalance must NEVER move a base onto a venue that
        #: doesn't list the pair (e.g. PEARL on Kraken) — that's fake inventory.
        self._listed_venues: dict[str, set[str]] = {}

    @property
    def enabled(self) -> bool:
        return self._enabled

    def set_enabled(self, value: bool) -> None:
        self._enabled = value

    @property
    def min_fraction(self) -> Decimal:
        return self._min_fraction

    @min_fraction.setter
    def min_fraction(self, value: Decimal) -> None:
        """Live-update the rebalance flag threshold (fraction of seed quote)."""
        self._min_fraction = value

    @property
    def auto_rebalance(self) -> bool:
        return self._auto_rebalance

    @auto_rebalance.setter
    def auto_rebalance(self, value: bool) -> None:
        """Enable/disable automatic post-trade rebalancing."""
        self._auto_rebalance = value

    @property
    def stop_pnl_loss(self) -> Decimal | None:
        """Net-PnL stop-loss as a positive magnitude (50 → stop at -50)."""
        return self._stop_pnl_loss

    @stop_pnl_loss.setter
    def stop_pnl_loss(self, value: Decimal | None) -> None:
        self._stop_pnl_loss = value

    def stop_reason(self) -> str | None:
        """Why trading is halted on PnL grounds, or None when it is not.

        Measured on NET PnL (withdrawal fees included): a positive gross that
        fees have eaten is a loss, so a limit on gross would never fire.
        """
        pnl = self.net_pnl()
        if (
            self._stop_pnl_loss is not None
            and self._stop_pnl_loss > 0
            and pnl <= -self._stop_pnl_loss
        ):
            return f"net PnL {pnl:.2f} hit stop-loss -{self._stop_pnl_loss}"
        return None

    @property
    def threshold_bps(self) -> Decimal:
        return self._threshold_bps

    @threshold_bps.setter
    def threshold_bps(self, value: Decimal) -> None:
        """Mirror the scanner's live entry threshold."""
        self._threshold_bps = value

    @property
    def rebalance_cost_bps(self) -> Decimal:
        """Amortised rebalance cost (bps) added to the entry threshold."""
        return self._rebalance_cost_bps

    @rebalance_cost_bps.setter
    def rebalance_cost_bps(self, value: Decimal) -> None:
        self._rebalance_cost_bps = value

    @property
    def buffer_trades(self) -> Decimal:
        return self._buffer_trades

    @buffer_trades.setter
    def buffer_trades(self, value: Decimal) -> None:
        self._buffer_trades = value

    @property
    def target_trades(self) -> Decimal:
        return self._target_trades

    @target_trades.setter
    def target_trades(self, value: Decimal) -> None:
        self._target_trades = value

    @property
    def fee_ceiling_enabled(self) -> bool:
        """Whether the per-route fee ceiling vetoes unprofitable routes."""
        return self._fee_ceiling_enabled

    @fee_ceiling_enabled.setter
    def fee_ceiling_enabled(self, value: bool) -> None:
        self._fee_ceiling_enabled = bool(value)

    @property
    def max_fee_to_margin(self) -> Decimal:
        """Slack multiplier on the fee ceiling (see ``route_fee_ceiling_block``)."""
        return self._max_fee_to_margin

    @max_fee_to_margin.setter
    def max_fee_to_margin(self, value: Decimal) -> None:
        self._max_fee_to_margin = value

    @property
    def min_trade_quote(self) -> Decimal:
        return self._min_trade_quote

    @min_trade_quote.setter
    def min_trade_quote(self, value: Decimal) -> None:
        self._min_trade_quote = value

    @property
    def liquidity_depth(self) -> int:
        """Order-book depth (levels) fetched to size a trade."""
        return self._liquidity_depth

    @liquidity_depth.setter
    def liquidity_depth(self, value: int) -> None:
        self._liquidity_depth = int(value)

    @property
    def cooldown(self) -> float:
        """Minimum seconds between two executions on the same route."""
        return self._cooldown

    @cooldown.setter
    def cooldown(self, value: float) -> None:
        self._cooldown = float(value)

    def _resolve_notional(self) -> None:
        """Set the effective trade notional from pct-of-capital or absolute.

        When ``paper_notional_pct`` > 0 the trade is ``pct * starting capital``;
        otherwise the absolute ``paper_trade_notional`` is used. Kept as a
        method so live settings updates re-resolve it.
        """
        if self._notional_pct and self._notional_pct > 0 and self._capital > 0:
            self._notional = (self._notional_pct * self._capital).quantize(
                Decimal("0.01")
            )
        else:
            self._notional = self._notional_abs

    @property
    def notional_pct(self) -> Decimal | None:
        return self._notional_pct

    @notional_pct.setter
    def notional_pct(self, value: Decimal | None) -> None:
        """Set trade size as a fraction of capital (None/0 → absolute)."""
        self._notional_pct = value
        self._resolve_notional()

    @property
    def seed_capital_per_venue(self) -> Decimal:
        """Per-venue seed capital (quote), the single source for seeding.

        Was a separate ``_starting_quote`` snapshot taken in ``__init__``, so a
        live "Seed capital / venue" change updated ``_capital`` (hence trade
        size) while Reset kept re-seeding the boot value — set Seed=100, hit
        Reset, and every venue still came up with 1000.
        """
        return self._capital

    @property
    def base_seed_quote(self) -> Decimal:
        """Quote-equivalent value seeded per base asset, per listing venue."""
        return self._base_seed_quote

    @base_seed_quote.setter
    def base_seed_quote(self, value: Decimal) -> None:
        self._base_seed_quote = value

    @property
    def capital(self) -> Decimal:
        """Per-venue starting capital the percentage trade size is based on."""
        return self._capital

    @capital.setter
    def capital(self, value: Decimal) -> None:
        self._capital = value
        self._resolve_notional()

    @property
    def notional(self) -> Decimal:
        """Effective trade notional (quote terms), resolved from pct or abs."""
        return self._notional

    @notional.setter
    def notional(self, value: Decimal) -> None:
        """Set an absolute notional and disable the percentage mode."""
        self._notional_abs = value
        self._notional_pct = None
        self._resolve_notional()

    @property
    def notional_abs(self) -> Decimal:
        return self._notional_abs

    # ------------------------------------------------------------------ #
    # Balances
    # ------------------------------------------------------------------ #
    async def _load_or_seed(self, exchange: str, asset: str, default: Decimal = Decimal("0")) -> Decimal:
        """Return the balance for (exchange, asset), caching it.

        If no row exists yet and no cached value is present, *default* is
        returned (and cached) but NOT persisted — persistence happens via
        :meth:`_set_balance` on the first real mutation or explicit seed.
        """
        key = (exchange, asset)
        if key in self._balances:
            return self._balances[key]

        async with session_scope() as session:
            row = (
                await session.execute(
                    select(PaperBalanceRow)
                    .where(PaperBalanceRow.exchange == exchange)
                    .where(PaperBalanceRow.asset == asset)
                )
            ).scalars().first()

        amount = row.amount if row is not None else default
        self._balances[key] = amount
        return amount

    async def _set_balance(
        self, exchange: str, asset: str, kind: str, symbol: str, amount: Decimal
    ) -> None:
        """Upsert and cache a balance (one row per exchange+asset)."""
        self._balances[(exchange, asset)] = amount
        async with session_scope() as session:
            row = (
                await session.execute(
                    select(PaperBalanceRow)
                    .where(PaperBalanceRow.exchange == exchange)
                    .where(PaperBalanceRow.asset == asset)
                )
            ).scalars().first()
            if row is not None:
                row.amount = amount
                row.kind = kind
                row.symbol = symbol
            else:
                session.add(
                    PaperBalanceRow(
                        exchange=exchange,
                        asset=asset,
                        kind=kind,
                        amount=amount,
                        symbol=symbol,
                    )
                )

    def balances(self) -> dict[str, dict[str, Decimal]]:
        """Return a nested dict ``exchange -> asset -> amount`` for the UI."""
        out: dict[str, dict[str, Decimal]] = {}
        for (exchange, asset), amount in self._balances.items():
            out.setdefault(exchange, {})[asset] = amount
        return out

    # ------------------------------------------------------------------ #
    # Reset / seed
    # ------------------------------------------------------------------ #
    async def reset(self) -> None:
        """Wipe all paper state (trades, balances, counters), in memory and DB."""
        self._balances.clear()
        self._quotes.clear()
        self._last_fired.clear()
        self.trades.clear()
        self._recent_fill_quote.clear()
        # Cumulative counters must reset too, or the UI shows a phantom loss:
        # net_pnl = total_pnl() - rebalance_cost_total(), and with trades gone
        # but withdrawal_fees_paid kept, net PnL becomes a large negative equal
        # to the un-cleared fees. Same for the transfer log.
        self.withdrawal_fees_paid.clear()
        self._fees_paid_breakdown.clear()
        self._fees_paid_by_network.clear()
        self.transfers.clear()
        self._listed_venues.clear()
        async with session_scope() as session:
            await session.execute(delete(PaperBalanceRow))
            await session.execute(delete(PaperTradeRow))
        logger.info("paper engine reset")

    async def seed(
        self,
        exchanges: list[str],
        reference_prices: dict[str, Decimal] | None = None,
    ) -> None:
        """Seed the quote asset (USDT) on every exchange.

        Base holdings are deliberately NOT seeded here: a base must only be
        created on venues that actually list the pair, so base seeding goes
        through :meth:`register_symbol` with a per-symbol venue whitelist.
        Seeding a base on an exchange that doesn't trade it produces inventory
        that can never fill (and a fake row in the balances matrix).
        """
        self._exchanges = list(exchanges)
        # Cross-venue median of the supplied prices, so a single corrupt quote
        # cannot define every base buffer. ``register_symbol`` guards the seed
        # amount itself; this keeps the derived per-trade unit sane too.
        supplied = {
            sym: price for sym, price in (reference_prices or {}).items() if price > 0
        }
        medians: dict[str, Decimal] = {}
        by_asset: dict[str, list[Decimal]] = {}
        for sym, price in supplied.items():
            by_asset.setdefault(sym.split("/", 1)[0], []).append(price)
        for asset, prices in by_asset.items():
            ordered = sorted(prices)
            medians[asset] = ordered[len(ordered) // 2]
        self._ref_prices = {}
        for sym, price in supplied.items():
            med = medians.get(sym.split("/", 1)[0], price)
            if med > 0 and (
                price / med > _MAX_SEED_FACTOR or med / price > _MAX_SEED_FACTOR
            ):
                logger.warning(
                    "seed %s: ignoring implausible reference price %s "
                    "(median %s)", sym, price, med,
                )
                continue
            self._ref_prices[sym] = price
        quote: str | None = None
        first_symbol: str | None = None
        for symbol in self._base_seed_symbols:
            _, q = symbol.split("/", 1)
            self._quotes[symbol] = q
            if quote is None:
                quote = q
                first_symbol = symbol
        if quote is None or first_symbol is None:
            logger.info("paper engine seeded: no seed symbols, no quote cash")
            return
        for exchange in exchanges:
            await self._set_balance(
                exchange, quote, "quote", first_symbol, self._capital
            )
        logger.info(
            "paper engine seeded: quote=%s seed=%s exchanges=%s (bases via register_symbol)",
            quote, self._capital, exchanges,
        )

    async def register_symbol(
        self, symbol: str, ref_price: Decimal, venues: list[str] | None = None
    ) -> None:
        """Register a pair's reference price and listing whitelist (phase 1).

        Doesn't seed yet: cross-pairs (``DOGE/BTC``) need the quote's own USDT
        price resolved first, so seeding is a separate pass
        (:meth:`seed_symbol_base`) that runs once every watched pair has
        registered its price.
        """
        base, quote = symbol.split("/", 1)
        self._quotes[symbol] = quote
        if symbol not in self._base_seed_symbols:
            self._base_seed_symbols.append(symbol)
        if ref_price <= 0:
            logger.warning("paper register %s: no reference price, base not seeded", symbol)
            return
        self._ref_prices[symbol] = ref_price
        targets = (
            self._exchanges
            if venues is None
            else [v for v in venues if v in set(self._exchanges)]
        )
        self._listed_venues[symbol] = set(targets)

    async def seed_symbol_base(self, symbol: str) -> None:
        """Seed *symbol*'s base asset on its listing venues (phase 2).

        Converts the symbol's reference price to USDT first, so a cross-pair
        (``DOGE/BTC``, price in BTC) seeds ``base_seed_quote / usdt_price``
        rather than ``base_seed_quote / btc_price`` — the latter produced
        ~1.05 BILLION DOGE where ~18k was correct.
        """
        base = symbol.split("/", 1)[0]
        ref_price = self._ref_prices.get(symbol)
        if ref_price is None or ref_price <= 0:
            return
        usdt_price = self._usdt_price(base)
        if usdt_price is None or usdt_price <= 0:
            logger.warning(
                "paper register %s: cannot price %s in USDT, base not seeded",
                symbol, base,
            )
            return
        base_amount = (self._base_seed_quote / usdt_price).quantize(
            Decimal("0.00000001")
        )
        # Sanity guard: a plausible quote can still be wrong by orders of
        # magnitude (a feed returning a BTC-denominated price for a USDT pair
        # seeded 1.07 BILLION DOGE where ~54,000 was correct). Refuse a seed
        # whose notional deviates wildly from the configured quote amount
        # rather than writing nonsense into the balances matrix — every later
        # transfer, rebalance and PnL figure would inherit the error.
        if base_amount * usdt_price > self._base_seed_quote * _MAX_SEED_FACTOR:
            logger.error(
                "paper register %s: refusing seed %s %s at ref %s "
                "(notional %s > %sx configured %s) — quote looks corrupt",
                symbol, base_amount, base, ref_price,
                (base_amount * usdt_price).quantize(Decimal("0.01")),
                _MAX_SEED_FACTOR, self._base_seed_quote,
            )
            return
        targets = self._listed_venues.get(symbol, set(self._exchanges))
        seeded: list[str] = []
        for exchange in targets:
            have = await self._load_or_seed(exchange, base, Decimal("0"))
            if have > 0:
                continue  # already holds this base (persisted from a prior run)
            await self._set_balance(exchange, base, "base", symbol, base_amount)
            seeded.append(exchange)
        logger.info(
            "paper register %s @ %s: seeded %s %s on %s",
            symbol, ref_price, base_amount, base, seeded or "none",
        )

    def _asset_quote_value(self, asset: str, amount: Decimal) -> Decimal | None:
        """Value of *amount* of *asset* in USDT terms, or None if unpriced.

        Quote assets pass through unchanged (USDT=1.0); any other asset is
        priced via its reference price **converted to USDT** (see
        :meth:`_usdt_price`). Returns ``None`` when no price is known, so
        callers can skip it rather than treat a coin count as a USDT amount.
        """
        price = self._usdt_price(asset)
        if price is None:
            return None
        return amount * price

    def _usdt_price(self, asset: str) -> Decimal | None:
        """Price of one unit of *asset* in USDT, resolving cross-pairs.

        ``_ref_prices`` stores each symbol's base price *in that symbol's
        quote currency* (e.g. ``DOGE/BTC`` is denominated in BTC, not USDT).
        Feeding that raw number into seed/value/PnL arithmetic silently
        treated a DOGE-BTC rate as a DOGE-USDT rate and overshot the seed by
        the BTC price (~59,000x). This walks the chain back to USDT:

        - USDT (or any fiat-ish quote with no other pair) → 1.0;
        - otherwise ``ref_price(symbol for base=asset) * usdt_price(quote)``.

        Cycles / missing links return None so the caller skips rather than
        inventing a value.
        """
        if asset == "USDT":
            return Decimal("1")
        symbol = next(
            (s for s in self._base_seed_symbols if s.split("/", 1)[0] == asset),
            None,
        )
        if symbol is None:
            return None
        ref = self._ref_prices.get(symbol)
        if ref is None or ref <= 0:
            return None
        quote = symbol.split("/", 1)[1]
        if quote == "USDT":
            return ref
        quote_price = self._usdt_price(quote)
        if quote_price is None:
            return None
        return ref * quote_price

    def _quote_asset(self, symbol: str) -> str:
        """Return the quote asset of *symbol* (``"USDT"`` for USDT pairs)."""
        return symbol.split("/", 1)[1]

    def rebalance_flags(self) -> dict[str, list[str]]:
        """Return ``exchange -> [assets..]`` whose holding value is below the floor.

        A base asset is "low" when its value on that exchange fell below
        ``paper_rebalance_min_fraction`` of the starting quote capital — both
        measured in QUOTE (USDT) terms. Comparing a raw coin count against a
        USDT amount (the old behaviour) flagged every unpriced or newly
        watched asset as depleted: a venue with 0 BTC (never seeded) compared
        ``0 < 100`` and showed "rebalance: BTC" despite no BTC ever trading.
        """
        flags: dict[str, list[str]] = {}
        threshold = self._capital * self._min_fraction
        for (exchange, asset), amount in self._balances.items():
            if asset in self._quotes.values():
                continue  # quotes are fine to be low on one side
            # Don't flag a venue that doesn't list the pair: a 0 holding there
            # is "not held here", not "depleted here".
            symbol = next(
                (s for s in self._base_seed_symbols if s.split("/", 1)[0] == asset),
                None,
            )
            if symbol is not None:
                listed = self._listed_venues.get(symbol)
                if listed is not None and exchange not in listed:
                    continue
            value = self._asset_quote_value(asset, amount)
            if value is None:
                continue  # no reference price → nothing meaningful to flag
            if value < threshold:
                flags.setdefault(exchange, []).append(asset)
        return flags

    def withdrawal_fee(self, exchange: str, asset: str) -> Decimal:
        """Cheapest withdrawal fee (asset units) for *exchange*/*asset*.

        Priced over every network the venue can withdraw this asset on,
        regardless of who receives it. Route pricing uses
        :meth:`best_withdrawal_route`, which also requires the receiver to
        accept that network.
        """
        src = self.withdraw_networks(exchange, asset)
        if src:
            return min(src.values())
        return self._withdrawal_fees.get(exchange, {}).get(asset, Decimal("0"))

    def _norm_network(self, raw: str) -> str:
        """Map a venue's raw network spelling onto the canonical name."""
        low = raw.strip().lower().replace("-", " ").replace("_", " ")
        low = " ".join(low.split())
        for canonical, aliases in self._network_aliases.items():
            for alias in aliases:
                a = alias.lower().replace("-", " ").replace("_", " ")
                a = " ".join(a.split())
                if low == a:
                    return canonical
        return low

    def _net_info(self, exchange: str, asset: str, network: str) -> dict:
        return (
            self._networks.get(exchange, {})
            .get(asset.upper(), {})
            .get(network, {})
        )

    def withdraw_networks(self, exchange: str, asset: str) -> dict[str, Decimal]:
        """``network -> fee`` for networks *exchange* can WITHDRAW *asset* on."""
        out: dict[str, Decimal] = {}
        for net, info in self._networks.get(exchange, {}).get(asset.upper(), {}).items():
            if not info.get("wd"):
                continue
            fee = info.get("fee")
            if fee is not None and fee >= 0:
                out[net] = Decimal(str(fee))
        return out

    def deposit_networks(self, exchange: str, asset: str) -> set[str]:
        """Networks *exchange* can RECEIVE *asset* on."""
        return {
            net
            for net, info in self._networks.get(exchange, {}).get(asset.upper(), {}).items()
            if info.get("dep")
        }

    def best_withdrawal_route(
        self, from_exchange: str, to_exchange: str, asset: str, amount: Decimal
    ) -> tuple[str | None, Decimal]:
        """Cheapest network usable for moving *asset* between two venues.

        A network is usable only when the sender can WITHDRAW on it, the
        receiver can DEPOSIT on it, and ``amount`` clears the sender's minimum.
        Those two sets genuinely differ — BigONE accepts USDT deposits on
        Solana while its Solana withdrawals are closed, and LBank takes TON /
        AVAX-C deposits it cannot send — so matching on the sender's networks
        alone (or on the intersection of withdrawable networks, as an earlier
        fix did) both produce routes the counterpart rejects or 10x overcharges.

        Returns ``(network, fee)``. When no shared network exists returns
        ``(None, cheapest_fee)`` so the caller can still charge something; a
        caller that must not move the asset should treat ``network is None``
        as a hard stop.
        """
        src = self.withdraw_networks(from_exchange, asset)
        if not src:
            return None, Decimal("0")
        dst = self.deposit_networks(to_exchange, asset)
        shared = {n: f for n, f in src.items() if n in dst}
        if not shared:
            return None, min(src.values())
        best_net: str | None = None
        best_fee = Decimal("0")
        for net, fee in shared.items():
            min_amt = self._net_info(from_exchange, asset, net).get("min")
            if min_amt is not None and amount < Decimal(str(min_amt)):
                continue
            if best_net is None or fee < best_fee:
                best_net, best_fee = net, fee
        if best_net is None:
            # Every route exists but the amount is under their minimums.
            return None, min(shared.values())
        return best_net, best_fee

    def can_transfer(self, from_exchange: str, to_exchange: str, asset: str) -> bool:
        """True when the two venues share at least one usable network."""
        src = self.withdraw_networks(from_exchange, asset)
        dst = self.deposit_networks(to_exchange, asset)
        return bool(set(src) & dst)

    @property
    def connectors(self) -> dict:
        """Live exchange connectors (empty until :meth:`attach_connectors`)."""
        return self._connectors

    @property
    def fees_paid_breakdown(self) -> dict[str, dict[str, Decimal]]:
        """Withdrawal fees paid as ``exchange -> asset -> amount``.

        The source venue charges the withdrawal fee, so the breakdown is keyed
        by the *from* exchange. Values are in the asset's own units (like
        ``withdrawal_fees_paid``); the UI prices them via reference prices.
        """
        out: dict[str, dict[str, Decimal]] = {}
        for (exchange, asset), amount in self._fees_paid_breakdown.items():
            out.setdefault(exchange, {})[asset] = amount
        return out

    @property
    def fees_paid_quote(self) -> dict[str, dict[str, Decimal]]:
        """Withdrawal fees paid, each converted to USDT, ``exchange -> asset``.

        Only priced assets are included: an unpriced coin's raw count is not a
        USDT amount, so summing raw units across BTC/ETH/USDT (the old footer
        behaviour) produced a meaningless number. Everything here is addable —
        row totals, column totals and the grand total all compare like for
        like.
        """
        out: dict[str, dict[str, Decimal]] = {}
        for (exchange, asset), amount in self._fees_paid_breakdown.items():
            if amount <= 0:
                continue
            usd = self._asset_quote_value(asset, amount)
            if usd is None:
                continue
            out.setdefault(exchange, {})[asset] = usd
        return out

    @property
    def fees_paid_by_network(self) -> dict[str, dict[str, dict[str, Decimal]]]:
        """Withdrawal fees in USDT, ``exchange -> asset -> network -> amount``.

        Same USDT basis as :attr:`fees_paid_quote`, but split by the network
        the transfer actually used. The network choice drives the cost (a USDT
        transfer is 0.04 on Gate/Aptos and 1.5 on TRC20), so the venue-wide
        number alone cannot show where the money went.

        ``min``-only networks never appear here: only paid transfers land in it.
        """
        out: dict[str, dict[str, dict[str, Decimal]]] = {}
        for (exchange, asset, network), amount in self._fees_paid_by_network.items():
            if amount <= 0:
                continue
            usd = self._asset_quote_value(asset, amount)
            if usd is None:
                continue
            out.setdefault(exchange, {}).setdefault(asset, {})[network] = usd
        return out

    def fees_paid_quote_totals(self) -> dict[str, Any]:
        """Per-asset and per-exchange USDT totals of the fees paid.

        Returns ``{"by_asset": {...}, "by_exchange": {...}, "grand": x}`` so the
        UI never has to re-implement the conversion.
        """
        by_asset: dict[str, Decimal] = {}
        by_exchange: dict[str, Decimal] = {}
        grand = Decimal("0")
        for exchange, assets in self.fees_paid_quote.items():
            for asset, usd in assets.items():
                by_asset[asset] = by_asset.get(asset, Decimal("0")) + usd
                by_exchange[exchange] = by_exchange.get(exchange, Decimal("0")) + usd
                grand += usd
        return {"by_asset": by_asset, "by_exchange": by_exchange, "grand": grand}

    # ------------------------------------------------------------------ #
    # Trading switches (symbol / exchange on-off from the UI)
    # ------------------------------------------------------------------ #
    @property
    def disabled_symbols(self) -> set[str]:
        """Symbols the user switched off (no execution while present)."""
        return self._disabled_symbols

    @property
    def disabled_exchanges(self) -> set[str]:
        """Venues the user switched off (neither leg may touch them)."""
        return self._disabled_exchanges

    def set_symbol_enabled(self, symbol: str, enabled: bool) -> None:
        """Switch trading on/off for one pair, persisted for restarts."""
        if enabled:
            self._disabled_symbols.discard(symbol)
        else:
            self._disabled_symbols.add(symbol)
        self._switches_dirty.add(("symbol", symbol))

    def set_exchange_enabled(self, exchange: str, enabled: bool) -> None:
        """Switch trading on/off for every pair on one venue, persisted."""
        if enabled:
            self._disabled_exchanges.discard(exchange)
        else:
            self._disabled_exchanges.add(exchange)
        self._switches_dirty.add(("exchange", exchange))

    async def persist_switches(self) -> None:
        """Flush pending switch changes to the DB.

        Called by the API right after a toggle so the state survives a restart;
        without it a reboot silently re-enabled every disabled venue/pair.
        """
        if not self._switches_dirty:
            return
        dirty = set(self._switches_dirty)
        self._switches_dirty.clear()
        async with session_scope() as session:
            for kind, key in dirty:
                disabled = (
                    key in self._disabled_symbols
                    if kind == "symbol"
                    else key in self._disabled_exchanges
                )
                row = (
                    await session.execute(
                        select(TradingSwitchRow).where(
                            TradingSwitchRow.kind == kind,
                            TradingSwitchRow.key == key,
                        )
                    )
                ).scalars().first()
                if row is None:
                    if not disabled:
                        continue  # nothing was ever stored, nothing to clear
                    session.add(
                        TradingSwitchRow(kind=kind, key=key, disabled=True)
                    )
                else:
                    row.disabled = disabled

    async def load_switches(self) -> None:
        """Restore persisted on/off switches (called once at boot)."""
        async with session_scope() as session:
            rows = (
                (await session.execute(select(TradingSwitchRow))).scalars().all()
            )
        for row in rows:
            if not row.disabled:
                continue
            if row.kind == "symbol":
                self._disabled_symbols.add(row.key)
            elif row.kind == "exchange":
                self._disabled_exchanges.add(row.key)
        if rows:
            logger.info(
                "paper switches restored: symbols=%s exchanges=%s",
                sorted(self._disabled_symbols),
                sorted(self._disabled_exchanges),
            )

    def is_exchange_enabled(self, exchange: str) -> bool:
        """True when trading on *exchange* is switched on."""
        return exchange not in self._disabled_exchanges

    def is_symbol_enabled(self, symbol: str) -> bool:
        """True when trading the *symbol* pair is switched on."""
        return symbol not in self._disabled_symbols

    def is_route_enabled(self, symbol: str, buy_exchange: str, sell_exchange: str) -> bool:
        """True when neither the pair nor either leg's venue is switched off."""
        return (
            symbol not in self._disabled_symbols
            and buy_exchange not in self._disabled_exchanges
            and sell_exchange not in self._disabled_exchanges
        )

    def _fee_in_quote(self, exchange: str, asset: str) -> Decimal:
        """Convert a withdrawal fee to quote terms (USDT-equivalent).

        Quote-asset fees pass through unchanged; base-asset fees are priced by
        the asset's USDT value (``_usdt_price``), which resolves cross-pairs.
        Unknown price -> the raw fee (still usable for *relative* donor
        ranking, but not an amount).
        """
        fee = self.withdrawal_fee(exchange, asset)
        if fee <= 0:
            return Decimal("0")
        qassets = set(self._quotes.values()) | {
            s.split("/", 1)[1] for s in self._base_seed_symbols
        }
        if asset in qassets:
            return fee
        price = self._usdt_price(asset)
        return fee * price if price and price > 0 else fee

    def attach_connectors(self, connectors: dict) -> None:
        """Give the engine the live connectors so it can read real order books.

        Used to size a trade against actual order-book liquidity instead of
        assuming the full notional always fills at the top of the book.
        """
        self._connectors = dict(connectors)

    # ------------------------------------------------------------------ #
    # Liquidity-aware sizing
    # ------------------------------------------------------------------ #
    @staticmethod
    def _levels_fill(
        levels: list[tuple[Decimal, Decimal]], qty: Decimal
    ) -> tuple[Decimal, Decimal]:
        """Fill *qty* base units against *levels* (best-first).

        Returns ``(filled_qty, cost_quote)``; ``filled_qty < qty`` when the
        book cannot absorb the whole order.
        """
        remaining = qty
        cost = Decimal("0")
        filled = Decimal("0")
        for price, size in levels:
            if remaining <= 0:
                break
            take = min(remaining, size)
            cost += take * price
            filled += take
            remaining -= take
        return filled, cost

    def _fit_trade_size(
        self,
        buy_asks: list[tuple[Decimal, Decimal]],
        sell_bids: list[tuple[Decimal, Decimal]],
        target_qty: Decimal,
        buy_fee: Decimal,
        sell_fee: Decimal,
        round_trip: bool = True,
    ) -> tuple[Decimal, Decimal, Decimal]:
        """Largest base quantity that both fills and stays profitable.

        Walks candidate sizes (the cumulative depth breakpoints of both books,
        capped at *target_qty*) from largest to smallest and returns the first
        one that (a) the buy book can fully supply, (b) the sell book can fully
        absorb, and (c) whose volume-weighted sell price still beats the
        volume-weighted buy price after taker fees. Returns
        ``(qty, buy_vwap, sell_vwap)`` or ``(0, 0, 0)`` when nothing fits.

        ``round_trip`` (default) requires the size to survive the **closing**
        legs too. A two-leg cycle pays four taker fees and walks each book
        twice: the size we accept on entry is also the size we must unwind, so
        a book that only just clears the entry edge is a size we cannot exit
        at a profit. With ``round_trip=True`` the per-unit edge charged is
        ``buy_vwap*(1+buy_fee)*(1+buy_fee)`` against ``sell_vwap*(1-sell_fee)*
        (1-sell_fee)`` — the exit legs priced at the same vwaps and fees as the
        entry. Pass ``False`` for the legacy entry-only sizing.
        """
        cum: set[Decimal] = set()
        running = Decimal("0")
        for _p, sz in buy_asks:
            running += sz
            if running > 0:
                cum.add(running)
        running = Decimal("0")
        for _p, sz in sell_bids:
            running += sz
            if running > 0:
                cum.add(running)

        candidates = {c for c in cum if c <= target_qty}
        candidates.add(target_qty)
        for qty in sorted(candidates, reverse=True):
            if qty <= 0:
                continue
            b_filled, b_cost = self._levels_fill(buy_asks, qty)
            if b_filled < qty:
                continue  # buy book too thin for this size
            s_filled, s_cost = self._levels_fill(sell_bids, qty)
            if s_filled < qty:
                continue  # sell book too thin for this size
            buy_vwap = b_cost / qty
            sell_vwap = s_cost / qty
            if round_trip:
                # Exit reverses both legs at (assumed) the same vwaps, so the
                # entry fee multiplier compounds: (1+f)^2 on the buy side and
                # (1-f)^2 on the sell side.
                buy_cost_unit = buy_vwap * (Decimal("1") + buy_fee) * (
                    Decimal("1") + buy_fee
                )
                sell_unit = sell_vwap * (Decimal("1") - sell_fee) * (
                    Decimal("1") - sell_fee
                )
            else:
                buy_cost_unit = buy_vwap * (Decimal("1") + buy_fee)
                sell_unit = sell_vwap * (Decimal("1") - sell_fee)
            edge = sell_unit - buy_cost_unit
            if edge > 0:
                return qty, buy_vwap, sell_vwap
        return Decimal("0"), Decimal("0"), Decimal("0")

    def _route_fee(self, donor: str, dst: str, asset: str, amount: Decimal) -> Decimal:
        """Real cost of a *donor* -> *dst* transfer, in asset units.

        The old ranking called ``_fee_in_quote(donor, asset)``, which prices the
        donor's *cheapest* network without knowing the receiver. That picks
        routes the counterpart cannot even accept, and overstates/understates
        the real cost: for a SafeTrade top-up it ranked Gate first at 0.04
        (Aptos) when the only common network is TRC20 at 1.5, while BigONE
        ranked last at 0.65 but really cost 0.65. Same inversion for the Gate
        destination, where Kraken (0.1 by its own cheapest) actually pays
        0.6132 while LBank pays 0.2.
        """
        if self._networks:
            _net, fee = self.best_withdrawal_route(donor, dst, asset, amount)
            return fee
        return self.withdrawal_fee(donor, asset)

    def _pick_donor(
        self,
        capable: list[tuple[str, Decimal]],
        low: Decimal,
        need: Decimal,
        asset: str,
        dst: str | None = None,
    ) -> tuple[str, Decimal]:
        """Choose the cheapest donor for a top-up, minimising total fees.

        A withdrawal fee is flat per transfer, so cost = (number of transfers)
        weighted by each donor's fee. Two-tier policy:

        1. **Finishers first** — donors whose spare (``amt - low``) covers the
           remaining *need* entirely. Among them, pick the lowest quote-priced
           fee: one cheap transfer beats any multi-transfer mix. (Real fees:
           LBank USDT 0.2 vs Kraken 1.0 → LBank wins when it can finish.)
        2. **Else largest spare** — nobody can finish, so minimise the
           transfer *count* by draining the biggest reserve first, tie-broken
           by the cheaper fee.

        Fees are priced for the actual *dst* when given: a venue's own cheapest
        network is meaningless if the receiver does not support it.
        """
        q = Decimal("0.00000001")

        def cost(ex: str) -> Decimal:
            fee = (
                self._route_fee(ex, dst, asset, need)
                if dst is not None
                else self._fee_in_quote(ex, asset)
            )
            return self._asset_quote_value(asset, fee) or fee

        finishers = [(ex, amt) for ex, amt in capable if (amt - low) >= need - q]
        if finishers:
            return min(finishers, key=lambda kv: cost(kv[0]))
        # Nobody finishes: largest spare first, then cheaper fee.
        return max(
            capable,
            key=lambda kv: (kv[1] - low, -cost(kv[0])),
        )

    async def transfer(self, asset: str, from_exchange: str, to_exchange: str, amount: Decimal) -> bool:
        """Move ``amount`` of *asset* from one exchange to another (paper).

        Simulates an on-chain/withdrawal transfer to relieve the cross-exchange
        inventory skew that arbitrage creates. The source exchange charges its
        configured ``withdrawal_fee``: the source balance falls by
        ``amount + fee`` while the destination receives ``amount``. Returns
        True on success, False when the source balance (after fee) is
        insufficient or arguments are invalid.
        """
        if from_exchange == to_exchange or amount <= 0:
            return False
        # Only real venues: an unknown exchange has no balances, and writing
        # one would create phantom inventory in the UI matrix and total_pnl.
        if from_exchange not in self._exchanges or to_exchange not in self._exchanges:
            return False
        # Ride the cheapest network the sender can withdraw on AND the receiver
        # can deposit on. With a network map present, "no shared network" means
        # the transfer is physically impossible — refuse it instead of charging
        # a made-up fee and creating inventory the destination could never hold.
        net_name: str | None = None
        if self._networks.get(from_exchange, {}).get(asset.upper()):
            net_name, fee = self.best_withdrawal_route(
                from_exchange, to_exchange, asset, amount
            )
            if net_name is None:
                if not self.can_transfer(from_exchange, to_exchange, asset):
                    logger.warning(
                        "transfer refused %s %s->%s: no network accepts this route",
                        asset, from_exchange, to_exchange,
                    )
                    return False
                fee = self.withdrawal_fee(from_exchange, asset)
        else:
            fee = self.withdrawal_fee(from_exchange, asset)
        async with self._balance_lock:
            src = await self._load_or_seed(from_exchange, asset)
            need = amount + fee
            if src < need:
                # Throttle: this path can be hit every pass for a chronically
                # short venue. Unthrottled it filled 16 GB of log in a minute
                # once the donor loop regressed, so keep it to one line per
                # route per minute.
                key = (asset, from_exchange, to_exchange)
                now_ts = time.time()
                if now_ts - self._last_skip_log.get(key, 0.0) >= 60.0:
                    self._last_skip_log[key] = now_ts
                    logger.warning(
                        "transfer skip %s %s->%s: have %s need %s (amount %s + fee %s)",
                        asset, from_exchange, to_exchange, src, need, amount, fee,
                    )
                return False

            # Determine kind from the asset (base vs quote) — quotes are those
            # tracked in _quotes; anything else is a base holding.
            qassets = set(self._quotes.values())
            kind = "quote" if asset in qassets else "base"

            dst = await self._load_or_seed(to_exchange, asset, default=Decimal("0"))
            # Recover a symbol for the balance rows: use the first symbol whose
            # base or quote matches, else the asset itself as a placeholder.
            symbol = next(
                (s for s in self._base_seed_symbols if asset in s.split("/")),
                asset,
            )

            await self._set_balance(from_exchange, asset, kind, symbol, src - need)
            await self._set_balance(to_exchange, asset, kind, symbol, dst + amount)
            if fee > 0:
                # Track per (exchange, asset) as well as the asset roll-up: the
                # UI shows a venue x asset matrix, and a total per asset cannot
                # be broken down after the fact.
                self._fees_paid_breakdown[(from_exchange, asset)] = (
                    self._fees_paid_breakdown.get((from_exchange, asset), Decimal("0")) + fee
                )
                if net_name:
                    net_key = (from_exchange, asset, net_name)
                    self._fees_paid_by_network[net_key] = (
                        self._fees_paid_by_network.get(net_key, Decimal("0")) + fee
                    )
                self.withdrawal_fees_paid[asset] = (
                    self.withdrawal_fees_paid.get(asset, Decimal("0")) + fee
                )
            self.transfers.appendleft(
                (asset, from_exchange, to_exchange, amount, fee, net_name)
            )
            logger.info(
                "PAPER TRANSFER %s %s %s -> %s via %s (withdrawal fee %s)",
                amount, asset, from_exchange, to_exchange,
                net_name or "native/asset-chain", fee,
            )
        return True

    async def rebalance_all(self) -> int:
        """Lazily refill *depleted* venues instead of equalising every trade.

        War paint: each transfer pays a fixed withdrawal fee, so equalising to
        the mean after *every* trade means one withdrawal (and its full fee)
        per trade, which can exceed the trade's profit. Instead this treats
        each venue's holdings as a working buffer and only moves inventory when
        a venue is actually short:

        - **quote** on a venue is depleted when below ``buffer_trades`` x
          notional; it is refilled to ``target_trades`` x notional.
        - **base** on a venue is depleted when below ``buffer_trades`` x
          (notional / ref price); refilled to ``target_trades`` x that.
        - the top-up is drawn from the single richest donor venue (largest
          holding), never pulling it below *its own* target. This keeps a
          reserve on the donor and batches several trades per withdrawal.

        Net effect: one withdrawal serves ``target_trades`` trades (~`target`
        times fewer fees), and the fixed fee is amortised over far more volume.
        Returns the number of transfers performed.
        """
        if len(self._exchanges) < 2 or self._target_trades <= 0:
            return 0
        # A PnL halt must also stop rebalancing: moving inventory costs a
        # withdrawal fee, which would keep shrinking the very PnL that tripped
        # the limit and defeat the point of stopping.
        if self.stop_reason() is not None:
            return 0

        # Per-asset working-unit definition: (asset, unit_quote_value).
        # A "trade unit" is one trade's worth of the asset in quote terms:
        # quotes -> notional; bases -> notional (same quote value, since one
        # trade moves `notional` of quote for its base). So the unit is
        # notional for both, converted to asset units via the ref price.
        unit_quote = self._notional

        # Distinct assets we track (base + quote of each symbol).
        assets: dict[str, str] = {}  # asset -> symbol it belongs to
        for symbol in self._base_seed_symbols:
            base, quote = symbol.split("/", 1)
            assets.setdefault(base, symbol)
            assets.setdefault(quote, symbol)

        transfers = 0
        q = Decimal("0.00000001")
        for asset, symbol in assets.items():
            qassets = set(self._quotes.values()) | {
                s.split("/", 1)[1] for s in self._base_seed_symbols
            }
            is_quote = asset in qassets
            if is_quote:
                unit_asset = unit_quote  # 1 trade = notional of quote
            else:
                usdt_price = self._usdt_price(asset)
                if not usdt_price or usdt_price <= 0:
                    continue  # unpriced (or cross-pair without a USDT link)
                unit_asset = unit_quote / usdt_price  # base units per trade
            low = unit_asset * self._buffer_trades
            target = unit_asset * self._target_trades
            if target <= low:
                target = low + unit_asset  # ensure room to refill

            holdings: dict[str, Decimal] = {}
            # Base assets live only where the pair is listed; quote (USDT) is
            # everywhere. Rebalancing a base onto a venue that doesn't list it
            # fabricates inventory it can never trade. Switched-off venues are
            # excluded too: moving inventory onto them would pay a withdrawal
            # fee to stock a market that never trades.
            active = [ex for ex in self._exchanges if ex not in self._disabled_exchanges]
            listed = self._listed_venues.get(symbol)
            venue_list = (
                [ex for ex in active if not listed or ex in listed]
                if not is_quote
                else active
            )
            for ex in venue_list:
                holdings[ex] = await self._load_or_seed(ex, asset, Decimal("0"))

            # Venues short of the working buffer need a top-up.
            deficits = {ex: amt for ex, amt in holdings.items() if amt < low}
            if not deficits:
                continue

            # Clamp the target to what the system can actually fund. Inventory
            # is conserved across venues, so if the venues together hold less
            # than ``n * target`` then SOME venue must stay below target no
            # matter how much we shuffle — and every pass would fire another
            # transfer trying to fix it. Measured: seed 2000 with target_trades
            # 6 needs 4440 USDT/venue, so all five stayed "depleted" and the
            # engine burned 74 USDT of fees on 27 trades (net -70). Aiming at
            # the per-venue mean is reachable by construction and ends the loop.
            total_held = sum(holdings.values())
            feasible = total_held / Decimal(len(holdings)) if holdings else target
            if feasible < target:
                # Never below the buffer, or there is nothing to transfer.
                target = max(feasible, low + q)

            for dst_ex, have in sorted(deficits.items(), key=lambda kv: kv[1]):
                need = target - have
                if need <= q:
                    continue
                # Route-aware donor choice. A withdrawal fee is FLAT per
                # transfer, so total cost = sum of the fees of the donors used;
                # the number of transfers dominates (one 1.0 transfer can be
                # cheaper than 0.2 + 1.0). Policy, in order:
                #   1. donors whose spare covers the whole remaining need
                #      ("finishers") → pick the CHEAPEST fee (1 transfer),
                #   2. otherwise nobody finishes → pick the largest spare to
                #      minimise the transfer count, tie-break on cheaper fee.
                # Donors must still keep their own working minimum (low): when
                # inventory is scarce, draining to the floor is the only way to
                # refill at all, and the [low, target] band is what batches
                # trades per withdrawal.
                capable = [
                    (ex, amt) for ex, amt in holdings.items()
                    if ex != dst_ex and (amt - low) > q
                ]
                # Every iteration must make progress or drop a donor. Without
                # that guarantee a failed transfer (source cannot cover
                # amount + fee) re-picks the same donor with the same amount
                # and spins forever: measured 92M "transfer skip" lines in one
                # second (16 GB of log) with the event loop blocked, so the API
                # stopped answering entirely.
                blocked: set[str] = set()
                attempts = 0
                while need > q and attempts < _MAX_REBALANCE_STEPS:
                    attempts += 1
                    capable = [
                        (ex, holdings[ex]) for ex in holdings
                        if ex != dst_ex
                        and ex not in blocked
                        and (holdings[ex] - low) > q
                    ]
                    if not capable:
                        break
                    src_ex, _snapshot = self._pick_donor(capable, low, need, asset, dst_ex)
                    # Re-read the live balance: the snapshot goes stale as
                    # concurrent trades drain the venue, and asking for more
                    # than it actually holds fails forever.
                    src_now = await self._load_or_seed(src_ex, asset, Decimal("0"))
                    holdings[src_ex] = src_now
                    # Price the actual route: the donor's own cheapest network
                    # may be one the destination cannot receive.
                    fee = self._route_fee(src_ex, dst_ex, asset, need)
                    spare = src_now - low
                    if spare <= q or src_now <= fee:
                        blocked.add(src_ex)
                        continue
                    move = min(need, spare)
                    # The source pays amount + fee, so the move itself must
                    # leave the fee covered; shrink instead of failing.
                    if move + fee > src_now:
                        move = src_now - fee
                    move = move.quantize(q)
                    if move <= q:
                        blocked.add(src_ex)
                        continue
                    ok = await self.transfer(asset, src_ex, dst_ex, move)
                    if ok:
                        transfers += 1
                        need -= move
                        holdings[src_ex] = src_now - move - fee
                        holdings[dst_ex] = holdings.get(dst_ex, Decimal("0")) + move
                    else:
                        # Never retry a donor that just failed at this size.
                        blocked.add(src_ex)

        if transfers:
            logger.info("LAZY-REBALANCE: %d transfers performed", transfers)
        return transfers

    # ------------------------------------------------------------------ #
    # Execution
    # ------------------------------------------------------------------ #
    def can_fire(self, buy_ex: str, sell_ex: str, symbol: str, now: float) -> bool:
        key = (buy_ex, sell_ex, symbol)
        last = self._last_fired.get(key, 0.0)
        return (now - last) >= self._cooldown

    def estimated_rebalance_cost_bps(
        self,
        buy_exchange: str | None = None,
        sell_exchange: str | None = None,
        symbol: str | None = None,
    ) -> Decimal:
        """Estimate amortised rebalance drag in bps for a route.

        A round trip transfers the base back from the buy venue and the quote
        back from the sell venue, so the two withdrawal fees that matter are
        ``fee(buy_exchange, base)`` and ``fee(sell_exchange, quote)`` — priced in
        quote terms via the seeded reference price. The drag is that total over
        the volume one withdrawal amortises (``target_trades * notional``).

        ``symbol`` selects the base/quote actually traded; it defaults to the
        first seed symbol. Passing it matters: pricing a BTC trade with PEARL's
        flat fee (Kraken 3.0 vs 0.000015) inflated the required threshold ~200x.

        The quote leg also picks the cheapest USDT network shared by both
        venues, which is where the real savings are (Gate/Aptos 0.04 vs
        TRC20 1.5).

        When the route is unknown, falls back to the most expensive fee across
        all configured venues/assets (conservative). Falls back to the static
        ``paper_rebalance_cost_bps`` when no fees are configured at all.
        """
        qassets = set(self._quotes.values()) | {
            s.split("/", 1)[1] for s in self._base_seed_symbols
        }

        def _fee_quote(exch: str, asset: str, counterpart: str | None = None) -> Decimal:
            # Price the actual route whenever the counterpart is known: a
            # venue's cheapest network is meaningless if the receiver cannot
            # accept it.
            if counterpart and self._networks.get(exch, {}).get(asset.upper()):
                _net, net_fee = self.best_withdrawal_route(
                    exch, counterpart, asset, self._notional
                )
                if net_fee > 0:
                    return net_fee
            fee = self.withdrawal_fee(exch, asset)
            if fee <= 0:
                return Decimal("0")
            if asset in qassets:
                return fee
            price = self._usdt_price(asset)
            return fee * price if price and price > 0 else Decimal("0")

        if buy_exchange and sell_exchange:
            pair = symbol or (
                self._base_seed_symbols[0] if self._base_seed_symbols else None
            )
            if pair is None:
                return self._rebalance_cost_bps
            base, quote = pair.split("/", 1)
            # base returns buy->sell (withdrawn on buy, deposited on sell);
            # quote returns sell->buy, so each leg's counterpart is the other.
            total_quote = _fee_quote(buy_exchange, base, sell_exchange) + _fee_quote(
                sell_exchange, quote, buy_exchange
            )
        else:
            # Conservative: most expensive fee across all venues/assets.
            total_quote = Decimal("0")
            for exch, assets in self._withdrawal_fees.items():
                for asset in assets:
                    total_quote = max(total_quote, _fee_quote(exch, asset))

        if total_quote <= 0 or self._notional <= 0:
            return self._rebalance_cost_bps
        # Volume one refill actually buys. Two independent overstatements were
        # compounding here before (both made the drag look ~2x smaller than it
        # is, so the entry gate admitted trades that could not pay the refill):
        #   (a) a refill only serves the band ABOVE the floor, i.e.
        #       (target - buffer) trades, not `target` — the floor is the
        #       reserve you never spend down to;
        #   (b) the filled size is routinely a fraction of the nominal
        #       notional (order-book sizing / min_fraction), so dividing by
        #       `notional` amortises the fee over volume that never traded.
        band = max(self._target_trades - self._buffer_trades, Decimal("1"))
        fill = self.avg_actual_fill_quote()
        per_trade_volume = band * fill
        if per_trade_volume <= 0:
            return self._rebalance_cost_bps
        return total_quote / per_trade_volume * Decimal("10000")

    # ------------------------------------------------------------------ #
    # Fill calibration / per-route fee ceiling
    # ------------------------------------------------------------------ #
    def _record_fill_quote(self, quote_value: Decimal) -> None:
        """Remember the quote value of a realised fill (bounded, newest last)."""
        if quote_value and quote_value > 0:
            self._recent_fill_quote.append(quote_value)

    def avg_actual_fill_quote(self) -> Decimal:
        """Mean quote value of realised fills, falling back to the notional.

        Calibrating from recorded trades is the whole point: the configured
        notional is a *target*, and a run whose fills are consistently sized
        down is paying the same flat fee over less volume, so its true drag is
        higher than the nominal figure suggests.
        """
        if self._recent_fill_quote:
            total = sum(self._recent_fill_quote, Decimal("0"))
            return total / Decimal(len(self._recent_fill_quote))
        return self._notional

    def _avg_pnl_per_trade(self) -> Decimal:
        """Mean realised PnL per trade (quote terms), 0 when there is no history."""
        if not self.trades:
            return Decimal("0")
        total = sum((t.pnl for t in self.trades), Decimal("0"))
        return total / Decimal(len(self.trades))

    def route_refill_fee_quote(
        self, buy_exchange: str, sell_exchange: str, symbol: str
    ) -> Decimal:
        """Combined withdrawal cost of the round trip, in quote terms.

        A round trip needs the base back from the buy venue and the quote back
        from the sell venue, so the two fees that matter are
        ``fee(buy_exchange, base)`` and ``fee(sell_exchange, quote)``.
        """
        if not symbol or "/" not in symbol:
            return Decimal("0")
        base, quote = symbol.split("/", 1)
        qassets = set(self._quotes.values()) | {
            s.split("/", 1)[1] for s in self._base_seed_symbols
        }

        def _fee_quote(exch: str, asset: str, counterpart: str | None) -> Decimal:
            if counterpart and self._networks.get(exch, {}).get(asset.upper()):
                _net, net_fee = self.best_withdrawal_route(
                    exch, counterpart, asset, self._notional
                )
                if net_fee > 0:
                    return net_fee
            fee = self.withdrawal_fee(exch, asset)
            if fee <= 0:
                return Decimal("0")
            if asset in qassets:
                return fee
            price = self._usdt_price(asset)
            return fee * price if price and price > 0 else Decimal("0")

        return _fee_quote(buy_exchange, base, sell_exchange) + _fee_quote(
            sell_exchange, quote, buy_exchange
        )

    def route_fee_ceiling_block(
        self, buy_exchange: str, sell_exchange: str, symbol: str
    ) -> str | None:
        """Return a human reason when a route cannot pay for its own refill.

        A withdrawal fee is FLAT per transfer, so a route is negative by
        construction — no matter how many times it fires — when the fee of one
        refill exceeds the margin the refilled band can earn::

            fee_per_refill > (target - buffer) * avg_pnl_per_trade

        The amortised-bps gate alone does not catch this: a large band can make
        the drag read as a few bps while the absolute fee still dwarfs the
        edge. Returns ``None`` when the route is acceptable, or when there is
        no trade history yet to price the margin (optimistic by design — an
        empty engine must not block everything).
        """
        if not self._fee_ceiling_enabled or not symbol or "/" not in symbol:
            return None
        avg_pnl = self._avg_pnl_per_trade()
        if avg_pnl <= 0:
            # No history, or the history is loss-making: nothing to compare
            # against here. A loss-making session is the PnL stop-loss's job,
            # not the ceiling's.
            return None
        fee = self.route_refill_fee_quote(buy_exchange, sell_exchange, symbol)
        if fee <= 0:
            return None
        band = max(self._target_trades - self._buffer_trades, Decimal("1"))
        earnable = band * avg_pnl
        # Tolerate a little slack: the ceiling is a structural veto, not a
        # hair-trigger. Live PnL per trade is noisy, so veto only a clear
        # multiple over what the band can earn.
        if fee > earnable * self._max_fee_to_margin:
            return (
                f"refill fee {fee.quantize(Decimal('0.01'))} exceeds "
                f"{self._max_fee_to_margin}x the band's margin "
                f"({band} trades x {avg_pnl.quantize(Decimal('0.01'))} = "
                f"{earnable.quantize(Decimal('0.01'))})"
            )
        return None

    def route_is_viable(
        self, buy_exchange: str, sell_exchange: str, symbol: str
    ) -> bool:
        """False when the route is vetoed by the per-route fee ceiling."""
        return (
            self.route_fee_ceiling_block(buy_exchange, sell_exchange, symbol) is None
        )

    def effective_threshold_range(self) -> tuple[Decimal, Decimal]:
        """Return ``(min, max)`` effective entry threshold over live routes.

        Enumerates ordered exchange pairs and computes the cost-aware threshold
        for each; the min is the realistic entry bar (skipping toxic venues like
        Kraken-PEARL), the max the worst-case. Returns ``(0, 0)`` when there is
        nothing to price.
        """
        exs = self._exchanges
        if len(exs) < 2:
            return Decimal("0"), Decimal("0")
        costs: list[Decimal] = []
        # Cover each watched pair, not just the first: a BTC route priced with
        # PEARL's Kraken fee (3.0 vs 0.000015) is off by orders of magnitude.
        pairs = list(self._base_seed_symbols) or [None]
        for b in exs:
            for s in exs:
                if b == s:
                    continue
                for pair in pairs:
                    costs.append(self.estimated_rebalance_cost_bps(b, s, pair))
        if not costs:
            return Decimal("0"), Decimal("0")
        return min(costs), max(costs)

    def total_pnl(self) -> Decimal:
        """Sum of per-trade PnL (taker fees + slippage already deducted)."""
        total = Decimal("0")
        for t in self.trades:
            total += t.pnl
        return total

    def net_pnl(self) -> Decimal:
        """Realised PnL minus every withdrawal fee paid (quote terms).

        ``t.pnl`` already nets taker fees and slippage, but NOT the rebalance
        withdrawals — those are logged separately in ``withdrawal_fees_paid``.
        Ignoring them overstates results badly: a flat fee per transfer can
        exceed the trade edge. Base-asset fees are priced with the seeded
        reference price.
        """
        total = self.total_pnl()
        for asset, fee in self.withdrawal_fees_paid.items():
            if fee <= 0:
                continue
            qassets = set(self._quotes.values()) | {
                s.split("/", 1)[1] for s in self._base_seed_symbols
            }
            if asset in qassets:
                total -= fee
            else:
                price = self._usdt_price(asset)
                total -= fee * price if price and price > 0 else fee
        return total

    def rebalance_cost_total(self) -> Decimal:
        """Total withdrawal fees paid, priced in quote terms."""
        return self.total_pnl() - self.net_pnl()

    async def execute(self, res: SpreadResult, buy_tick: Tick, sell_tick: Tick) -> PaperFilledTrade | None:
        """Simulate executing *res*, returning the recorded trade (or None).

        Gates, in order:
        1. engine enabled + route not in cooldown;
        2. **cost-aware**: the net spread must clear the rebalance cost too
           (``net_bps >= threshold + rebalance_cost_bps``), so a trade that
           can't pay back the eventual withdrawal is skipped;
        3. **liquidity-aware sizing**: reads the real order books and sizes
           the trade to what both sides can actually fill while staying
           profitable; skips when even the minimum trade can't fill.
        """
        if not self._enabled:
            return None
        # (0a) PnL stop-loss on NET PnL. Checked first so a
        # halted run never touches inventory or pays another withdrawal fee.
        halt = self.stop_reason()
        if halt is not None:
            # Throttled: this path runs on every opportunity.
            now_halt = time.time()
            if now_halt - self._last_halt_log >= 60.0:
                self._last_halt_log = now_halt
                logger.info("PAPER HALTED: %s", halt)
            return None
        # (0) user switches: a disabled pair or venue never trades, though the
        # scanner still shows its spread so the switch is easy to flip back.
        if not self.is_route_enabled(res.symbol, res.buy_exchange, res.sell_exchange):
            return None
        now = time.time()
        if not self.can_fire(res.buy_exchange, res.sell_exchange, res.symbol, now):
            return None

        # (2) cost-aware gate: cover the amortised rebalance cost.
        scanner_threshold = self._threshold_bps
        amortised = self.estimated_rebalance_cost_bps(
            res.buy_exchange, res.sell_exchange, res.symbol
        )
        required_bps = scanner_threshold + amortised
        if res.net_bps < required_bps:
            logger.debug(
                "PAPER SKIP %s %s->%s: net_bps %s < required %s (thr %s + rebal %s)",
                res.symbol, res.buy_exchange, res.sell_exchange, res.net_bps,
                required_bps, scanner_threshold, amortised,
            )
            return None

        # (2b) absolute fee ceiling. The bps gate above can look satisfied for
        # a route whose flat withdrawal fee still dwarfs the margin the band
        # earns — amortising a big fee over a wide band reads as "a few bps".
        # This is the cheap-route check that would have vetoed the TRC20
        # top-ups (1.5 USDT against a ~0.66 USDT/trade edge).
        ceiling = self.route_fee_ceiling_block(
            res.buy_exchange, res.sell_exchange, res.symbol
        )
        if ceiling is not None:
            now_c = time.time()
            key_c = (res.symbol, res.buy_exchange, res.sell_exchange)
            if now_c - self._last_skip_log.get(key_c, 0.0) >= 60.0:
                self._last_skip_log[key_c] = now_c
                logger.info(
                    "PAPER SKIP %s %s->%s: %s",
                    res.symbol, res.buy_exchange, res.sell_exchange, ceiling,
                )
            return None

        settings = get_settings()
        base, quote = res.symbol.split("/", 1)
        self._quotes[res.symbol] = quote

        buy_cfg = settings.exchange_config(res.buy_exchange)
        sell_cfg = settings.exchange_config(res.sell_exchange)

        # The configured notional is in USDT. Prices for a cross-pair
        # (DOGE/BTC) are denominated in BTC, so convert the notional into the
        # pair's quote currency first: quote_usdt is BTC's USDT value.
        quote_usdt = self._usdt_price(quote)
        if quote_usdt is None or quote_usdt <= 0:
            quote_usdt = Decimal("1")  # plain USDT pairs (quote already USDT)
        notional_in_quote = self._notional / quote_usdt
        target_qty = (notional_in_quote / res.buy_price).quantize(
            Decimal("0.00000001")
        )

        # (3) liquidity-aware sizing from real books (best-effort).
        amount = target_qty
        buy_price = buy_tick.ask
        sell_price = sell_tick.bid
        sized_down = False
        buy_conn = self._connectors.get(res.buy_exchange)
        sell_conn = self._connectors.get(res.sell_exchange)
        if buy_conn is not None and sell_conn is not None:
            try:
                b_book = await buy_conn.get_orderbook(res.symbol, depth=self._liquidity_depth)
                s_book = await sell_conn.get_orderbook(res.symbol, depth=self._liquidity_depth)
                asks = [(l.price, l.size) for l in b_book.asks if l.size > 0]
                bids = [(l.price, l.size) for l in s_book.bids if l.size > 0]
                fit_qty, b_vwap, s_vwap = self._fit_trade_size(
                    asks, bids, target_qty, buy_cfg.taker_fee, sell_cfg.taker_fee,
                    round_trip=settings.round_trip_spread,
                )
                if fit_qty <= 0:
                    # Record the (zero) profitable depth so the UI can show
                    # "why this didn't fill" in the opportunities table.
                    res.fillable_quote = Decimal("0")
                    logger.info(
                        "PAPER SKIP %s %s->%s: no profitable fill within book "
                        "(target %s)", res.symbol, res.buy_exchange,
                        res.sell_exchange, target_qty,
                    )
                    return None
                fit_quote = fit_qty * b_vwap * quote_usdt
                # Surface the real profitable depth on the opportunity object,
                # so the Recent opportunities table can render it even when the
                # trade is skipped for being too thin. Normalised to USDT so
                # the cross-pair value reads the same as a USDT pair.
                res.fillable_quote = fit_quote
                if fit_quote < self._min_trade_quote:
                    logger.info(
                        "PAPER SKIP %s %s->%s: fillable %s quote < min %s",
                        res.symbol, res.buy_exchange, res.sell_exchange,
                        fit_quote.quantize(Decimal("0.01")), self._min_trade_quote,
                    )
                    return None
                if fit_qty < target_qty:
                    sized_down = True
                    logger.info(
                        "PAPER SIZE-DOWN %s: %s -> %s base (book-limited)",
                        res.symbol, target_qty, fit_qty,
                    )
                amount = fit_qty
                buy_price = b_vwap
                sell_price = s_vwap
            except Exception as exc:  # noqa: BLE001 — a book miss must not stop trading
                logger.debug("liquidity sizing failed for %s: %s", res.symbol, exc)

        buy_cost = amount * buy_price
        sell_proceeds = amount * sell_price
        buy_fee = buy_cost * buy_cfg.taker_fee
        sell_fee = sell_proceeds * sell_cfg.taker_fee
        total_fees = buy_fee + sell_fee
        # Slippage estimate (from the spread result) in quote terms.
        slip_cost = buy_cost * res.slippage
        pnl = sell_proceeds - buy_cost - total_fees - slip_cost
        # Normalise PnL to USDT: for a cross-pair the figure above is in the
        # pair's quote currency (BTC), which would otherwise be summed into a
        # USDT-denominated ledger as if 1 BTC == 1 USDT.
        pnl = pnl * quote_usdt
        # Round-trip cost, priced on the REAL fill at the SAME vwaps the trade
        # opened at (symmetry with `_fit_trade_size`): the closing legs reverse
        # both sides, so a full cycle pays the entry fees AND exit fees twice
        # over plus slippage on the way in and out. This is the *cost headroom*
        # a paired unwind needs; it is not deducted from `pnl` (the opening PnL
        # above is realisable cash). In USDT terms.
        if settings.round_trip_spread:
            round_trip_cost = (
                (buy_fee + sell_fee) * 2 + slip_cost * 2
            ) * quote_usdt
        else:
            round_trip_cost = Decimal("0")

        # --- sufficient-funds guards + balance mutation, serialised ---
        # The lock spans the reads AND the writes. Without it a manual
        # transfer() (or a concurrent rebalance) that runs in one of these
        # await windows reads the same pre-mutation balance and one of the two
        # updates is silently lost (phantom funds / false deficits / corrupt
        # PnL). Reads of four distinct (exchange, asset) keys are done up front
        # so no key is written twice.
        async with self._balance_lock:
            buy_quote_before = await self._load_or_seed(res.buy_exchange, quote)
            buy_need = buy_cost + buy_fee
            if buy_quote_before < buy_need:
                logger.warning(
                    "PAPER SKIP %s: insufficient quote on %s (have %s need %s)",
                    res.symbol, res.buy_exchange, buy_quote_before, buy_need,
                )
                return None
            sell_base_before = await self._load_or_seed(res.sell_exchange, base)
            if sell_base_before < amount:
                logger.warning(
                    "PAPER SKIP %s: insufficient base on %s (have %s need %s)",
                    res.symbol, res.sell_exchange, sell_base_before, amount,
                )
                return None
            buy_base_before = await self._load_or_seed(res.buy_exchange, base)
            sell_quote_before = await self._load_or_seed(res.sell_exchange, quote)

            # Mark the route in cooldown only now that every guard has passed:
            # a deal rejected for a *temporary* balance deficit must not burn
            # the cooldown window — that blocked the route right after a
            # rebalance had fixed the very deficit that caused the skip.
            self._last_fired[(res.buy_exchange, res.sell_exchange, res.symbol)] = now

            # Buy leg: spend quote on buy exchange, gain base there.
            await self._set_balance(
                res.buy_exchange, quote, "quote", res.symbol,
                buy_quote_before - buy_need,
            )
            await self._set_balance(
                res.buy_exchange, base, "base", res.symbol,
                buy_base_before + amount,
            )
            # Sell leg: the sell exchange 'receives' the base and pays us quote.
            await self._set_balance(
                res.sell_exchange, base, "base", res.symbol,
                sell_base_before - amount,
            )
            await self._set_balance(
                res.sell_exchange, quote, "quote", res.symbol,
                sell_quote_before + sell_proceeds - sell_fee,
            )

        trade = PaperFilledTrade(
            symbol=res.symbol,
            base=base,
            quote=quote,
            buy_exchange=res.buy_exchange,
            sell_exchange=res.sell_exchange,
            amount=amount,
            buy_price=buy_price,
            sell_price=sell_price,
            pnl=pnl,
            fees=total_fees,
            round_trip_cost=round_trip_cost,
            # Realised net edge on the actual fill (vwap-based), not the tick.
            net_bps=(pnl / buy_cost * Decimal("10000")) if buy_cost > 0 else Decimal("0"),
            ts=now,
        )
        self.trades.appendleft(trade)
        # Calibrate the amortisation denominator with the REAL fill: the
        # configured notional is only a target, and a run sized down by the
        # order book pays the same flat withdrawal fee over less volume.
        self._record_fill_quote(buy_cost)
        await self._persist_trade(trade)
        logger.info(
            "PAPER TRADE %s: buy %s %.6f @ %s / sell %s @ %s | pnl=%s fees=%s%s",
            res.symbol, res.buy_exchange, amount, buy_price,
            res.sell_exchange, sell_price, pnl, total_fees,
            " [sized-down]" if sized_down else "",
        )
        # Close the inventory loop after each trade (if enabled).
        if self._auto_rebalance:
            await self.rebalance_all()
        return trade

    async def _persist_trade(self, trade: PaperFilledTrade) -> None:
        from datetime import datetime, timezone

        try:
            async with session_scope() as session:
                session.add(
                    PaperTradeRow(
                        symbol=trade.symbol,
                        base=trade.base,
                        quote=trade.quote,
                        buy_exchange=trade.buy_exchange,
                        sell_exchange=trade.sell_exchange,
                        amount=trade.amount,
                        buy_price=trade.buy_price,
                        sell_price=trade.sell_price,
                        pnl=trade.pnl,
                        fees=trade.fees,
                        net_bps=trade.net_bps,
                        ts=datetime.fromtimestamp(trade.ts, tz=timezone.utc),
                    )
                )
        except Exception as exc:  # noqa: BLE001 — a failed persist must not kill trading
            logger.warning("failed to persist paper trade: %s", exc)