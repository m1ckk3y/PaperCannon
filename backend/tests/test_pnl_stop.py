"""Guards for the net-PnL stop-loss trading halt.

The limit must be measured on NET PnL, i.e. after withdrawal fees. A run can
show a positive gross and still be a realised loss once rebalance transfers are
paid, so a limit on gross would never fire; and once halted the engine must stop
paying those transfers too, or the halting losses keep growing.

Run: ``venv/bin/python -m backend.tests.test_pnl_stop``
"""

from __future__ import annotations

import asyncio
import unittest
from decimal import Decimal

from backend.app.engine.paper import PaperEngine, PaperFilledTrade


def engine(*, loss: str | None = None) -> PaperEngine:
    eng = PaperEngine()
    eng._stop_pnl_loss = Decimal(loss) if loss is not None else None
    return eng


def trade(pnl: str) -> PaperFilledTrade:
    """Minimal filled trade carrying a fixed ``pnl`` (taker fees already in)."""
    return PaperFilledTrade(
        symbol="PEARL/USDT",
        base="PEARL",
        quote="USDT",
        buy_exchange="gate",
        sell_exchange="bigone",
        amount=Decimal("10"),
        buy_price=Decimal("2"),
        sell_price=Decimal("2.1"),
        pnl=Decimal(pnl),
        fees=Decimal("0"),
        net_bps=Decimal("50"),
        ts=0.0,
    )


class TestPnlStop(unittest.TestCase):
    def test_no_limits_never_halts(self):
        eng = engine()
        eng.trades.append(trade("10000"))
        self.assertIsNone(eng.stop_reason())

    def test_stop_loss_uses_positive_magnitude(self):
        eng = engine(loss="50")
        eng.trades.append(trade("-49.99"))
        self.assertIsNone(eng.stop_reason())
        eng.trades.append(trade("-0.01"))  # -50.00
        self.assertIsNotNone(eng.stop_reason())
        self.assertIn("stop-loss", eng.stop_reason() or "")

    def test_limit_is_measured_on_net_not_gross(self):
        """Positive gross eaten by withdrawal fees must still trip the loss."""
        eng = engine(loss="10")
        eng.trades.append(trade("20"))                     # gross +20
        eng._quotes = {"PEARL/USDT": "USDT"}
        eng._base_seed_symbols = ["PEARL/USDT"]
        eng.withdrawal_fees_paid["USDT"] = Decimal("35")   # net -15
        self.assertEqual(eng.total_pnl(), Decimal("20"))
        self.assertLess(eng.net_pnl(), Decimal("0"))
        self.assertIsNotNone(
            eng.stop_reason(), "a net loss must halt despite gross profit"
        )

    def test_halt_blocks_execution_and_rebalance(self):
        eng = engine(loss="5")
        eng.trades.append(trade("-5"))
        eng._enabled = True
        eng._exchanges = ["gate", "bigone"]
        eng._target_trades = Decimal("3")

        # execute() must refuse before touching anything else.
        class Res:
            symbol = "PEARL/USDT"
            buy_exchange = "gate"
            sell_exchange = "bigone"
            net_bps = Decimal("999")

        class Tick:
            mid = Decimal("2")

        result = asyncio.run(eng.execute(Res(), Tick(), Tick()))
        self.assertIsNone(result)
        self.assertEqual(asyncio.run(eng.rebalance_all()), 0)


if __name__ == "__main__":
    unittest.main()