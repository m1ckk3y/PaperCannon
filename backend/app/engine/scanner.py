"""Opportunity scanner.

Subscribes to the aggregator's tick pool, evaluates every ordered exchange
pair for each symbol, and logs opportunities whose net spread exceeds the
configured threshold (default 10 bps). This stage does **not** execute any
trade: it only detects and (optionally) persists opportunities.

The scanner also keeps a small in-memory window of state for the API layer:

- :attr:`pair_spreads` — the latest computed spread for every pair/symbol
  (both above and below the threshold, so the UI can show the full matrix).
- :attr:`opportunities` — a bounded deque of the most recent *above-threshold*
  opportunities.
"""

from __future__ import annotations

import logging
from collections import defaultdict, deque
from decimal import Decimal
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .paper import PaperEngine

from ..config import get_settings
from ..db import session_scope
from ..market.fees import FeeEstimate
from ..models import OpportunityRow
from ..schemas import OrderBook, OrderBookLevel, SpreadResult, Tick, utc_now
from .spread import compare_exchanges, crossing_spreads

logger = logging.getLogger(__name__)

#: Max opportunities kept in memory for the API/UI.
_MAX_OPPS = 200


class Scanner:
    """Continuously scans the tick pool for cross-exchange spreads.

    When a paper engine is attached (``scanner.paper = engine``), each
    above-threshold opportunity is also *executed* virtually by the engine.
    """

    def __init__(self, threshold_bps: Decimal | None = None) -> None:
        settings = get_settings()
        self._threshold_bps = threshold_bps or settings.net_bps_threshold
        self._depth = settings.orderbook_depth
        #: Fraction (taker) used when simplifying tick-based (not book-based) scans.
        self._notional = Decimal("1000")

        #: symbol -> list of SpreadResult (all pairs, latest snapshot, ranked).
        self.pair_spreads: dict[str, list[SpreadResult]] = defaultdict(list)
        #: Bounded deque of above-threshold opportunities, newest first.
        self.opportunities: deque[SpreadResult] = deque(maxlen=_MAX_OPPS)
        #: Optional paper engine that executes found opportunities.
        self.paper: PaperEngine | None = None
        #: Live connectors (set by :meth:`attach_connectors`), used to re-price
        #: above-threshold candidates on real order-book depth.
        self._connectors: dict = {}
        #: (exchange, symbol) -> (monotonic ts, OrderBook), one poll interval.
        self._book_cache: dict[tuple[str, str], tuple[float, OrderBook]] = {}

    def attach_connectors(self, connectors: dict) -> None:
        """Give the scanner the live connectors so it can read real depth."""
        self._connectors = dict(connectors)

    @property
    def threshold_bps(self) -> Decimal:
        return self._threshold_bps

    @threshold_bps.setter
    def threshold_bps(self, value: Decimal) -> None:
        """Live-update the spread threshold (applies on the next scan)."""
        self._threshold_bps = value

    @property
    def depth(self) -> int:
        """Order-book depth used to estimate slippage per scan."""
        return self._depth

    @depth.setter
    def depth(self, value: int) -> None:
        self._depth = max(1, int(value))

    def drop_symbol(self, symbol: str) -> None:
        """Remove all in-memory state for *symbol* (spreads + opportunities)."""
        self.pair_spreads.pop(symbol, None)
        self.opportunities = deque(
            (r for r in self.opportunities if r.symbol != symbol),
            maxlen=_MAX_OPPS,
        )

    async def _orderbook_from_tick(self, tick: Tick) -> OrderBook:
        """Build a synthetic depth-1 orderbook from a tick (best-only).

        The level size is scaled to the scan notional, i.e. it says "the top of
        book can absorb one scan-sized order at the best price" and therefore
        prices ZERO slippage — the honest answer when depth is unknown.

        An earlier attempt used a fixed ``size=1`` stub so that the thin-book
        penalty would fire. That is not scale-free and it broke every cheap
        pair: with a 1000 USDT scan notional and a 1.32 USDT price, one unit is
        1.32 USDT of liquidity, so ``estimate_slippage`` hit
        ``THIN_BOOK_SLIPPAGE`` on BOTH legs and charged 400 bps of phantom
        slippage to PEARL, DOGE, XRP and SOL alike — no such route could ever
        clear the threshold again. A fixed unit cannot express "thin" for
        assets of different price scales, so real depth is fetched instead for
        every candidate (see ``_reprice_on_depth``) and this synth stays
        neutral.
        """
        # 2% headroom on the stub size: ``notional / price`` divides to 28
        # significant digits, so ``price * size`` lands a hair BELOW the
        # notional and ``estimate_slippage`` sees a non-zero remainder and
        # charges the full thin-book penalty. The pad keeps the synth at
        # "top of book absorbs one scan-sized order".
        pad = self._notional * Decimal("1.02")
        bid_size = pad / tick.bid if tick.bid > 0 else Decimal("1")
        ask_size = pad / tick.ask if tick.ask > 0 else Decimal("1")
        return OrderBook(
            exchange=tick.exchange,
            symbol=tick.symbol,
            bids=[OrderBookLevel(price=tick.bid, size=bid_size)],
            asks=[OrderBookLevel(price=tick.ask, size=ask_size)],
        )

    async def _real_book(
        self, exchange: str, symbol: str, now_ts: float
    ) -> OrderBook | None:
        """Fetch (or reuse) a real depth book for one leg; None when unavailable.

        Cached for one poll interval: ``on_pool_update`` runs once per incoming
        tick, i.e. many times per polling round, and an uncached depth call
        here would multiply the REST load by the number of ticks.
        """
        connector = self._connectors.get(exchange)
        if connector is None:
            return None
        key = (exchange, symbol)
        ttl = max(1.0, float(get_settings().poll_interval))
        cached = self._book_cache.get(key)
        if cached is not None and now_ts - cached[0] < ttl:
            return cached[1]
        try:
            book = await connector.get_orderbook(symbol, depth=self._depth)
        except Exception as exc:  # noqa: BLE001 — depth is best-effort
            logger.debug("depth unavailable for %s on %s: %s", symbol, exchange, exc)
            return None
        if not book.bids or not book.asks:
            return None
        self._book_cache[key] = (now_ts, book)
        return book

    async def _reprice_on_depth(
        self,
        symbol: str,
        results: list[SpreadResult],
        fees: dict[str, FeeEstimate],
        age_by_exchange: dict[str, Decimal],
        now_ts: float,
    ) -> list[SpreadResult]:
        """Re-price above-threshold candidates on REAL books, not the tick stub.

        Only candidates are re-priced: that keeps the extra depth requests
        proportional to actual opportunities instead of to the whole watchlist
        (six venues x every symbol, every round, is a rate-limit storm). The
        synth book prices zero slippage, so this pass is what turns an
        optimistic ranking into an honest one — and it can only *remove* edge,
        never add it.
        """
        candidates = [r for r in results if r.net_bps > self._threshold_bps]
        if not candidates or not self._connectors:
            return results
        settings = get_settings()
        real: dict[tuple[str, str], OrderBook] = {}
        for r in candidates:
            for ex in (r.buy_exchange, r.sell_exchange):
                if (ex, symbol) in real:
                    continue
                book = await self._real_book(ex, symbol, now_ts)
                if book is not None:
                    real[(ex, symbol)] = book
        if not real:
            return results

        latency_s = Decimal(settings.execution_latency_ms) / Decimal("1000")
        repriced: dict[tuple[str, str], SpreadResult] = {}
        for r in candidates:
            buy_book = real.get((r.buy_exchange, symbol))
            sell_book = real.get((r.sell_exchange, symbol))
            if buy_book is None or sell_book is None:
                continue
            try:
                repriced[(r.buy_exchange, r.sell_exchange)] = compare_exchanges(
                    symbol,
                    buy_book,
                    sell_book,
                    fees[r.buy_exchange],
                    fees[r.sell_exchange],
                    notional=self._notional,
                    depth=self._depth,
                    round_trip=settings.round_trip_spread,
                    decay_per_second=settings.spread_decay_per_second,
                    latency_seconds=latency_s,
                    buy_age_seconds=age_by_exchange.get(
                        r.buy_exchange, Decimal("0")
                    ),
                    sell_age_seconds=age_by_exchange.get(
                        r.sell_exchange, Decimal("0")
                    ),
                    stale_after_seconds=Decimal(str(settings.stale_after)),
                    stale_max_penalty=settings.stale_max_penalty,
                )
            except (ValueError, ZeroDivisionError) as exc:
                logger.debug(
                    "depth reprice dropped %s->%s for %s: %s",
                    r.buy_exchange, r.sell_exchange, symbol, exc,
                )
                continue
        if not repriced:
            return results
        return [
            repriced.get((r.buy_exchange, r.sell_exchange), r) for r in results
        ]

    async def on_pool_update(self, pool: dict[str, dict[str, Tick]]) -> None:
        """Handle one aggregator pool update: scan, store, log, persist, execute."""
        if not pool:
            return
        settings = get_settings()
        # Skip pairs and venues the user switched off: a disabled instrument
        # must not produce opportunities (or log lines) at all. Without this
        # the switches only stopped execution, so the UI kept reporting live
        # spreads for markets the user had turned off.
        paper = self.paper
        if paper is not None:
            off_symbols = set(paper.disabled_symbols)
            off_exchanges = set(paper.disabled_exchanges)
            pool = {
                sym: {ex: t for ex, t in ticks.items() if ex not in off_exchanges}
                for sym, ticks in pool.items()
                if sym not in off_symbols
            }
        # Keep the (non-stale) ticks per exchange so `_execute` can read the
        # exact leg prices from the live pool rather than recomputing.
        for symbol, ticks_by_exchange in pool.items():
            if len(ticks_by_exchange) < 2:
                continue
            live_ticks: dict[str, Tick] = {
                ex: tick for ex, tick in ticks_by_exchange.items() if not tick.is_stale
            }
            books: dict[str, OrderBook] = {}
            fees: dict[str, FeeEstimate] = {}
            age_by_exchange: dict[str, Decimal] = {}
            now_ts = utc_now().timestamp()
            for ex, tick in live_ticks.items():
                books[ex] = await self._orderbook_from_tick(tick)
                cfg = settings.exchange_config(ex)
                fees[ex] = FeeEstimate(cfg.maker_fee, cfg.taker_fee)
                # Real quote age: how long since this venue's price was seen.
                age_by_exchange[ex] = Decimal(str(max(0.0, now_ts - tick.ts.timestamp())))

            if len(books) < 2:
                continue

            latency_s = Decimal(settings.execution_latency_ms) / Decimal("1000")
            results = crossing_spreads(
                symbol,
                books,
                fees,
                notional=self._notional,
                depth=self._depth,
                round_trip=settings.round_trip_spread,
                decay_per_second=settings.spread_decay_per_second,
                latency_seconds=latency_s,
                age_by_exchange=age_by_exchange,
                stale_after_seconds=Decimal(str(settings.stale_after)),
                stale_max_penalty=settings.stale_max_penalty,
            )
            # The books above are depth-1 synthetics built from ticks: they
            # cannot show slippage. Re-price the candidates that actually clear
            # the threshold on real depth before ranking/logging/executing, so
            # `net_bps` and the UI's Slippage column stop being optimistic.
            results = await self._reprice_on_depth(
                symbol, results, fees, age_by_exchange, now_ts
            )
            # Ranked best-first.
            self.pair_spreads[symbol] = sorted(
                results, key=lambda r: r.net_bps, reverse=True
            )

            for res in results:
                if res.net_bps > self._threshold_bps:
                    self.opportunities.appendleft(res)
                    self._log_opportunity(res)
                    await self._persist(res)
                    await self._execute(res, live_ticks)

    async def _execute(self, res: SpreadResult, ticks: dict[str, Tick]) -> None:
        """Hand one above-threshold spread to the paper engine (if attached)."""
        if self.paper is None:
            return
        buy_tick = ticks.get(res.buy_exchange)
        sell_tick = ticks.get(res.sell_exchange)
        if buy_tick is None or sell_tick is None:
            return
        try:
            await self.paper.execute(res, buy_tick, sell_tick)
        except Exception as exc:  # noqa: BLE001 — execution must not break scanning
            logger.warning("paper execution failed: %s", exc)

    def _log_opportunity(self, res) -> None:
        logger.info(
            "OPPORTUNITY %s: buy %s @ %s / sell %s @ %s | net_bps=%s | "
            "gross=%s fees=%s slip=%s decay=%s stale=%s | round_trip=%s cost=%s",
            res.symbol,
            res.buy_exchange,
            res.buy_price,
            res.sell_exchange,
            res.sell_price,
            res.net_bps,
            res.gross_spread,
            res.total_fees,
            res.slippage,
            res.decay,
            res.stale_penalty,
            res.round_trip,
            res.round_trip_cost,
        )

    async def _persist(self, res) -> None:
        """Persist one opportunity to SQLite (best-effort; never fatal)."""
        try:
            async with session_scope() as session:
                session.add(
                    OpportunityRow(
                        symbol=res.symbol,
                        buy_exchange=res.buy_exchange,
                        sell_exchange=res.sell_exchange,
                        buy_price=res.buy_price,
                        sell_price=res.sell_price,
                        gross_spread=res.gross_spread,
                        net_spread=res.net_spread,
                        net_bps=res.net_bps,
                        slippage=res.slippage,
                        ts=res.ts,
                    )
                )
        except Exception as exc:  # noqa: BLE001 — persistence must not break scanning
            logger.warning("failed to persist opportunity: %s", exc)