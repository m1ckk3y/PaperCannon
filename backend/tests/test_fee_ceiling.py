"""Guards for the per-route fee ceiling and the corrected amortisation base.

Three defects, all of which let the engine pay withdrawal fees it could never
earn back:

1. **The band had no viable width.** ``rebalance_all`` clamps a refill target
   to the per-venue mean, but the floor stayed at ``low = buffer * unit``. When
   the clamp landed at or below the floor the refill width was zero, so the
   depleted venue was never actually refilled and every later pass tried
   again. Measured on a live session: 200 transfers on 200 trades, one
   withdrawal fee per trade.
2. **Amortisation used the wrong volume.** The drag was divided by
   ``target_trades * notional``, but one refill only buys
   ``target - buffer`` trades, and the real fill is usually smaller than the
   nominal notional. Both overstate the denominator, so the entry gate
   under-prices the refill and admits trades whose margin never covers it.
3. **No cost ceiling on a route.** A route whose flat withdrawal fee exceeds
   what the whole band can earn is negative by construction, yet it was only
   ever compared against an amortised bps figure that can look small.

Run: ``venv/bin/python -m backend.tests.test_fee_ceiling``
"""

from __future__ import annotations

import asyncio
import unittest
from decimal import Decimal
from unittest import mock

from backend.app.engine.paper import PaperEngine


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #
async def _noop_set_balance(self, exchange, asset, kind, symbol, amount):  # noqa: ANN001
    self._balances[(exchange, asset)] = amount


def make_engine(
    *,
    notional: str = "100",
    buffer: str = "1",
    target: str = "3",
    exchanges: tuple[str, ...] = ("gate", "lbank", "bigone"),
) -> PaperEngine:
    eng = PaperEngine()
    eng._notional = Decimal(notional)
    eng._notional_abs = Decimal(notional)
    eng._buffer_trades = Decimal(buffer)
    eng._target_trades = Decimal(target)
    eng._exchanges = list(exchanges)
    eng._base_seed_symbols = ["PEARL/USDT"]
    eng._quotes = {"PEARL/USDT": "USDT"}
    eng._ref_prices = {"PEARL/USDT": Decimal("2")}
    return eng


class TestBandWidth(unittest.TestCase):
    """(v) Lost-compat guard: the original band invariants must be preserved.

    The scarce-inventory clamp and the ``target <= low`` widening are what make
    the donor loop terminate — removing them regressed 200 trades into a
    multi-thousand-transfer loop (net -1966 on +100 gross). These two tests pin
    the invariants the regression broke.
    """

    def test_target_equal_buffer_still_terminates(self):
        """buffer == target must not spin: the widening keeps room to refill."""
        eng = make_engine(buffer="3", target="3")
        balances = {
            ("gate", "USDT"): Decimal("0"),
            ("lbank", "USDT"): Decimal("1000"),
            ("bigone", "USDT"): Decimal("1000"),
        }
        eng._balances.update(balances)

        with mock.patch.object(PaperEngine, "_set_balance", _noop_set_balance):
            n = asyncio.run(eng.rebalance_all())

        self.assertGreaterEqual(n, 1)
        self.assertGreater(
            eng._balances[("gate", "USDT")], Decimal("0"),
            "a zero-width band left the venue depleted — the refill never landed",
        )

    def test_scarce_inventory_does_not_spin(self):
        """The clamp guarantees reachability; verify a bounded transfer count."""
        eng = make_engine(buffer="1", target="5")
        # Total held is far below what target_trades=5 needs, so the clamp to
        # the per-venue mean must keep the pass bounded and terminating.
        eng._balances.update({
            ("gate", "USDT"): Decimal("0"),
            ("lbank", "USDT"): Decimal("150"),
            ("bigone", "USDT"): Decimal("150"),
        })

        with mock.patch.object(PaperEngine, "_set_balance", _noop_set_balance):
            n = asyncio.run(eng.rebalance_all())

        # The point: a fixed, small number of transfers, not a spin. This
        # scenario seeds both PEARL (base) and USDT (quote), so each depleted
        # venue can receive 1-2 transfers — a spin would be far larger and
        # non-terminating. Bound it loosely.
        self.assertLessEqual(n, 6)


class TestAmortisationBase(unittest.TestCase):
    """(b) Drag must divide by trades-per-refill x real fill, not target x nominal."""

    def test_band_width_is_in_the_denominator(self):
        """A single refill buys (target - buffer) trades, not target."""
        eng = make_engine(notional="100", buffer="1", target="5")
        eng._networks = {}            # force the flat-fee path
        eng._withdrawal_fees = {"lbank": {"USDT": Decimal("1")}}
        eng._quotes = {"PEARL/USDT": "USDT"}

        # Route: sell-side quote comes home from lbank -> gate, flat fee 1.
        bps = eng.estimated_rebalance_cost_bps("gate", "lbank", "PEARL/USDT")

        # Denominated over (5 - 1) * 100 = 400 -> 1/400 = 25 bps.
        self.assertAlmostEqual(float(bps), 25.0, places=4)

    def test_real_fill_shrinks_the_denominator(self):
        """A sized-down fill amortises the fee over less volume, so drag rises."""
        eng = make_engine(notional="100", buffer="1", target="3")
        eng._networks = {}
        eng._withdrawal_fees = {"lbank": {"USDT": Decimal("1")}}
        eng._quotes = {"PEARL/USDT": "USDT"}

        full = eng.estimated_rebalance_cost_bps("gate", "lbank", "PEARL/USDT")
        # Record realised fills at half the nominal notional.
        eng._record_fill_quote(Decimal("50"))
        half = eng.estimated_rebalance_cost_bps("gate", "lbank", "PEARL/USDT")

        self.assertGreater(half, full)
        self.assertAlmostEqual(float(full), 50.0, places=4)   # 1 / (2 * 100)
        self.assertAlmostEqual(float(half), 100.0, places=4)  # 1 / (2 * 50)


class TestFeeCeiling(unittest.TestCase):
    """(a) A route whose refill fee cannot be earned is refused outright."""

    def test_route_is_blocked_when_fee_exceeds_band_earnings(self):
        eng = make_engine(notional="100", buffer="1", target="3")
        eng._networks = {}
        eng._withdrawal_fees = {"lbank": {"USDT": Decimal("50")}}
        eng._quotes = {"PEARL/USDT": "USDT"}
        eng._avg_pnl_per_trade = lambda: Decimal("1")   # band earns 2 USDT
        eng._fee_ceiling_enabled = True

        reason = eng.route_fee_ceiling_block("gate", "lbank", "PEARL/USDT")
        self.assertIsNotNone(reason, "a 50 USDT fee cannot be paid by 2 USDT of margin")
        self.assertFalse(eng.route_is_viable("gate", "lbank", "PEARL/USDT"))

    def test_cheap_route_passes_the_ceiling(self):
        eng = make_engine(notional="100", buffer="1", target="3")
        eng._networks = {}
        eng._withdrawal_fees = {"lbank": {"USDT": Decimal("0.2")}}
        eng._quotes = {"PEARL/USDT": "USDT"}
        eng._avg_pnl_per_trade = lambda: Decimal("1")
        eng._fee_ceiling_enabled = True

        self.assertIsNone(eng.route_fee_ceiling_block("gate", "lbank", "PEARL/USDT"))
        self.assertTrue(eng.route_is_viable("gate", "lbank", "PEARL/USDT"))

    def test_ceiling_is_off_when_disabled(self):
        eng = make_engine(notional="100", buffer="1", target="3")
        eng._networks = {}
        eng._withdrawal_fees = {"lbank": {"USDT": Decimal("50")}}
        eng._quotes = {"PEARL/USDT": "USDT"}
        eng._avg_pnl_per_trade = lambda: Decimal("1")
        eng._fee_ceiling_enabled = False

        self.assertIsNone(eng.route_fee_ceiling_block("gate", "lbank", "PEARL/USDT"))

    def test_no_history_means_best_case_margin_is_used(self):
        """Without trade history the ceiling must be optimistic, not blocking."""
        eng = make_engine(notional="100", buffer="1", target="3")
        eng._networks = {}
        eng._withdrawal_fees = {"lbank": {"USDT": Decimal("0.2")}}
        eng._quotes = {"PEARL/USDT": "USDT"}
        eng.trades.clear()
        eng._fee_ceiling_enabled = True

        # Nothing to price the margin off: must not refuse a cheap refill.
        self.assertTrue(eng.route_is_viable("gate", "lbank", "PEARL/USDT"))


if __name__ == "__main__":
    unittest.main()
