"""Market data aggregator.

Subscribes all active connectors to the configured symbols and merges their
ticks into a single pool:

    dict[symbol][exchange] -> Tick

A connector that crashes or degrades is isolated: its watch task logs the
error and is restarted, so the aggregate loop never dies. Consumers subscribe
via :meth:`subscribe` and receive the full pool snapshot on each update.
"""

from __future__ import annotations

import asyncio
import logging
from collections import defaultdict
from typing import Awaitable, Callable

from ..config import ExchangeConfig, get_settings
from ..exchanges import base
from ..schemas import Tick

logger = logging.getLogger(__name__)

#: Full pool snapshot callback; receives the *entire* pool dict.
PoolCallback = Callable[[dict[str, dict[str, Tick]]], Awaitable[None] | None]


class Aggregator:
    """Aggregates ticks from multiple connectors into one pool.

    Watches a *mutable* symbol list (:attr:`symbols`) that is shared with the
    connectors' polling loops: appending/removing a symbol here is picked up by
    every connector on its next iteration, without restarting the pipeline.
    """

    def __init__(
        self,
        connectors: dict[str, base.ExchangeConnector] | None = None,
        symbols: list[str] | None = None,
    ) -> None:
        self._connectors: dict[str, base.ExchangeConnector] = connectors or {}
        #: Active watch list (mutable, shared with connector loops).
        self._symbols: list[str] = symbols or []
        #: symbol -> exchange -> Tick
        self._pool: dict[str, dict[str, Tick]] = defaultdict(dict)
        self._subscribers: list[PoolCallback] = []
        self._tasks: list[asyncio.Task] = []
        self._run = False
        self._lock = asyncio.Lock()

    @property
    def symbols(self) -> list[str]:
        """Current watch list (order preserved, deduplicated by insertion)."""
        return list(self._symbols)

    @property
    def pool(self) -> dict[str, dict[str, Tick]]:
        """Return a shallow copy of the current pool."""
        return {sym: dict(exch) for sym, exch in self._pool.items()}

    def snapshot(self) -> dict[str, dict[str, Tick]]:
        """Alias for :attr:`pool` (readable, non-blocking snapshot)."""
        return self.pool

    def add_symbol(self, symbol: str) -> None:
        """Start watching *symbol* (canonical form). No-op if already present."""
        if symbol not in self._symbols:
            self._symbols.append(symbol)

    def remove_symbol(self, symbol: str) -> None:
        """Stop watching *symbol* and drop its pool entries. No-op if absent."""
        if symbol in self._symbols:
            self._symbols.remove(symbol)
        self._pool.pop(symbol, None)
        # Drop the connector-side cached ticks too, or a long-lived connector
        # keeps a Tick per symbol ever watched.
        for connector in self._connectors.values():
            connector._ticks.pop(symbol, None)

    def add_connector(self, connector: base.ExchangeConnector) -> None:
        self._connectors[connector.name] = connector

    def subscribe(self, callback: PoolCallback) -> None:
        """Register *callback* to be invoked with the pool on every update."""
        self._subscribers.append(callback)

    async def _on_tick(self, tick: Tick) -> None:
        """Store a tick and fan out to subscribers.

        Ticks for symbols no longer on the watch list are dropped, so an
        in-flight request that lands after a *remove* can't resurrect the
        pool entry.
        """
        if tick.symbol not in self._symbols:
            return
        async with self._lock:
            self._pool[tick.symbol][tick.exchange] = tick
        snapshot = self.pool
        for cb in self._subscribers:
            try:
                result = cb(snapshot)
                if asyncio.iscoroutine(result):
                    await result
            except Exception as exc:  # noqa: BLE001 — a subscriber must not kill us
                logger.warning("subscriber error: %s", exc)

    async def _run_connector(self, connector: base.ExchangeConnector) -> None:
        """Run one connector's watch loop, restarting it on failure.

        The connector re-reads the mutable :attr:`_symbols` list via a callable
        on every polling round, so symbols added/removed at runtime are picked
        up live.
        """
        backoff = 1.0
        while self._run:
            try:
                await connector.watch_ticks(
                    # Snapshot per round: add/remove_symbol mutates the live
                    # list, and iterating it across awaits skips or repeats
                    # symbols mid-round.
                    lambda: list(self._symbols),
                    self._on_tick,
                    poll_interval=get_settings().poll_interval,
                )
                backoff = 1.0
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 — isolate connector crashes
                # Exponential backoff: a rate-limit ban restarts every 1 s and
                # re-polls every symbol, exactly when the API wants quiet.
                logger.error(
                    "connector %s watch loop crashed: %s; restarting in %.0fs",
                    connector.name, exc, backoff,
                )
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 60.0)

    async def start(self) -> None:
        """Start all connector watch tasks (idempotent)."""
        if self._run:
            return
        self._run = True
        for connector in self._connectors.values():
            task = asyncio.create_task(
                self._run_connector(connector), name=f"watch:{connector.name}"
            )
            self._tasks.append(task)

    async def stop(self) -> None:
        """Stop all watch tasks and close connectors."""
        self._run = False
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()
        for connector in self._connectors.values():
            try:
                await connector.close()
            except Exception:  # noqa: BLE001
                logger.debug("error closing connector %s", connector.name, exc_info=True)


def build_connectors() -> dict[str, base.ExchangeConnector]:
    """Instantiate connectors for the configured exchanges.

    Unknown names are skipped with a warning so a bad config value cannot
    crash startup.
    """
    from ..exchanges.bigone import BigOneConnector
    from ..exchanges.bybit import BybitConnector
    from ..exchanges.gate import GateConnector
    from ..exchanges.kraken import KrakenConnector
    from ..exchanges.lbank import LBankConnector
    from ..exchanges.safetrade import SafeTradeConnector

    registry = {
        "kraken": KrakenConnector,
        "gate": GateConnector,
        "safetrade": SafeTradeConnector,
        "lbank": LBankConnector,
        "bigone": BigOneConnector,
        "bybit": BybitConnector,
    }
    connectors: dict[str, base.ExchangeConnector] = {}
    for name in get_settings().exchanges:
        cls = registry.get(name)
        if cls is None:
            logger.warning("unknown exchange %r — skipped", name)
            continue
        cfg: ExchangeConfig = get_settings().exchange_config(name)
        connectors[name] = cls(cfg)
    return connectors