"""Regression guard for the rebalance donor loop.

The bug: when ``transfer()`` failed (the source could not cover ``amount +
fee``), ``rebalance_all`` re-picked the same donor at the same size forever.
Measured 92M warning lines in one second (16 GB of log) with the event loop
blocked, so the HTTP API stopped answering entirely.

Run with: ``venv/bin/python -m backend.tests.test_rebalance_loop``
These must finish in well under a second; a hang means the spin is back.
"""

from __future__ import annotations

import asyncio
import time
import unittest
from decimal import Decimal
from unittest import mock

from backend.app.engine.paper import PaperEngine


def make_engine(
    *,
    balances: dict[tuple[str, str], str],
    prices: dict[str, str],
    symbols: list[str],
    fees: dict[str, dict[str, str]] | None = None,
) -> PaperEngine:
    """Build a PaperEngine in a known state, bypassing DB seeding."""
    eng = PaperEngine()
    eng._exchanges = sorted({ex for ex, _ in balances})
    eng._base_seed_symbols = list(symbols)
    eng._ref_prices = {s: Decimal(p) for s, p in prices.items()}
    eng._quotes = {s: s.split("/", 1)[1] for s in symbols}
    eng._balances = {k: Decimal(v) for k, v in balances.items()}
    if fees is not None:
        eng._withdrawal_fees = {
            ex: {a: Decimal(v) for a, v in assets.items()}
            for ex, assets in fees.items()
        }
    eng._notional = Decimal("500")
    eng._buffer_trades = Decimal("1")
    eng._target_trades = Decimal("3")
    return eng


async def _noop_set_balance(self, exchange, asset, kind, symbol, amount):  # noqa: ANN001
    """Keep balances in memory only (no DB in these tests)."""
    self._balances[(exchange, asset)] = amount


class RebalanceLoopTermination(unittest.TestCase):
    def test_donor_loop_terminates_when_source_cannot_cover_fee(self) -> None:
        """A donor that cannot cover amount + fee must not spin forever."""
        eng = make_engine(
            balances={
                ("kraken", "USDT"): "100",
                ("gate", "USDT"): "100",
                ("safetrade", "USDT"): "0",
                ("kraken", "PEARL"): "100",
                ("gate", "PEARL"): "100",
                ("safetrade", "PEARL"): "100",
            },
            prices={"PEARL/USDT": "2"},
            symbols=["PEARL/USDT"],
            fees={
                "kraken": {"USDT": "1"},
                "gate": {"USDT": "0.5"},
                "safetrade": {"USDT": "1"},
            },
        )
        with mock.patch.object(PaperEngine, "_set_balance", _noop_set_balance):
            started = time.time()
            transfers = asyncio.run(asyncio.wait_for(eng.rebalance_all(), timeout=5))
            elapsed = time.time() - started

        self.assertLess(elapsed, 5, f"rebalance_all hung for {elapsed:.1f}s")
        self.assertGreaterEqual(transfers, 0)

    def test_failing_transfer_blocks_donor_and_moves_on(self) -> None:
        """After a donor fails once it is dropped, never retried in the pass."""
        eng = make_engine(
            balances={
                ("kraken", "USDT"): "1000",
                ("gate", "USDT"): "1000",
                ("safetrade", "USDT"): "0",
                ("kraken", "PEARL"): "500",
                ("gate", "PEARL"): "500",
                ("safetrade", "PEARL"): "500",
            },
            prices={"PEARL/USDT": "2"},
            symbols=["PEARL/USDT"],
            fees={
                "kraken": {"USDT": "1"},
                "gate": {"USDT": "0.5"},
                "safetrade": {"USDT": "1"},
            },
        )
        calls: list[tuple[str, str, Decimal]] = []

        async def flaky(self, asset, from_exchange, to_exchange, amount):  # noqa: ANN001
            calls.append((from_exchange, to_exchange, amount))
            return False  # never succeeds

        with mock.patch.object(PaperEngine, "_set_balance", _noop_set_balance), \
                mock.patch.object(PaperEngine, "transfer", flaky):
            started = time.time()
            transfers = asyncio.run(asyncio.wait_for(eng.rebalance_all(), timeout=5))
            elapsed = time.time() - started

        self.assertLess(elapsed, 5, "rebalance_all hung when every transfer failed")
        self.assertEqual(transfers, 0)
        donors = [c[0] for c in calls]
        self.assertEqual(
            len(donors), len(set(donors)), f"donor retried within a pass: {donors}"
        )

    def test_skip_warning_is_throttled(self) -> None:
        """Repeated failed transfers log at most once per route per minute."""
        eng = make_engine(
            balances={("kraken", "USDT"): "1", ("gate", "USDT"): "0"},
            prices={"PEARL/USDT": "2"},
            symbols=["PEARL/USDT"],
            fees={"kraken": {"USDT": "1"}},
        )
        warnings: list[str] = []

        async def hammer() -> None:
            for _ in range(50):
                await eng.transfer("USDT", "kraken", "gate", Decimal("500"))

        with mock.patch.object(PaperEngine, "_set_balance", _noop_set_balance), \
                mock.patch(
                    "backend.app.engine.paper.logger.warning",
                    lambda msg, *a: warnings.append(msg % a if a else msg),
                ):
            asyncio.run(hammer())

        self.assertEqual(
            len(warnings), 1, f"expected 1 throttled warning, got {len(warnings)}"
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)