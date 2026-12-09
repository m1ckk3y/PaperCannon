"""Guards against a corrupt quote destroying the paper inventory.

A single bad ticker used to be enough to seed 20,000x too much base currency:
one venue answered ~2.79e-6 for DOGE/USDT (a DOGE/BTC-scale number) instead of
~0.0558, and the seeder took the FIRST non-zero mid, so 3000 USDT became
1,074,209,877 DOGE instead of ~54,000. Every later transfer, rebalance and PnL
figure inherited the error, and the only visible symptom was one absurd number
in the balances table.

Two independent defences are covered here:
  * the reference price is a median with outlier rejection, so one wrong feed
    cannot define the seed size;
  * ``register_symbol`` refuses a seed whose notional exceeds
    ``_MAX_SEED_FACTOR`` x the configured quote, so even a plausible-but-wrong
    price cannot write nonsense into the balances matrix.

Run: ``venv/bin/python -m backend.tests.test_seed_guard``
"""

from __future__ import annotations

import asyncio
import unittest
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import patch

from backend.app.engine import paper as paper_mod
from backend.app.engine.paper import PaperEngine
from backend.app.main import _MAX_PRICE_SPREAD, _listing_and_price


class FakeConnector:
    """Minimal connector returning a fixed ticker (or raising)."""

    def __init__(self, mid: str | None) -> None:
        self._mid = Decimal(mid) if mid is not None else None

    async def get_ticker(self, symbol: str):
        if self._mid is None:
            raise RuntimeError("feed down")
        return SimpleNamespace(mid=self._mid)


class TestRobustReferencePrice(unittest.TestCase):
    def _price(self, mids: dict[str, str | None]) -> tuple[list[str], Decimal]:
        conns = {name: FakeConnector(m) for name, m in mids.items()}
        return asyncio.run(_listing_and_price("DOGE/USDT", conns))

    def test_median_ignores_one_corrupt_quote(self):
        """The regression: one venue off by 20,000x must not set the price."""
        venues, price = self._price({
            "gate": "0.05585",
            "lbank": "0.05586",
            "bigone": "0.05584",
            "safetrade": "0.00000279275034",   # corrupt DOGE/BTC-scale value
        })
        self.assertIn("safetrade", venues, "venue still lists the pair")
        self.assertGreater(price, Decimal("0.05"),
                           "reference must come from the sane cluster")
        seeded = Decimal("3000") / price
        self.assertLess(seeded, Decimal("100000"),
                        f"seed {seeded} should be ~54000, not ~1e9")

    def test_all_quotes_healthy_average_is_median(self):
        _, price = self._price({"a": "0.055", "b": "0.056", "c": "0.054"})
        self.assertEqual(price, Decimal("0.055"))

    def test_single_venue_is_trusted(self):
        venues, price = self._price({"only": "1.23"})
        self.assertEqual(venues, ["only"])
        self.assertEqual(price, Decimal("1.23"))

    def test_dead_feeds_are_skipped(self):
        venues, price = self._price({"a": "2.0", "b": None})
        self.assertEqual(venues, ["a"])
        self.assertEqual(price, Decimal("2.0"))

    def test_no_live_quotes_yields_zero(self):
        venues, price = self._price({"a": None, "b": None})
        self.assertEqual(venues, [])
        self.assertEqual(price, Decimal("0"))

    def test_threshold_boundary(self):
        """Twice the median is inside the cap; far beyond it is rejected."""
        inside = str(Decimal("0.055") * (_MAX_PRICE_SPREAD - Decimal("0.1")))
        _, price = self._price({"a": "0.055", "b": "0.055", "c": inside})
        self.assertEqual(price, Decimal("0.055"),
                         "in-cap quote survives; median still governs")


class TestSeedNotionalGuard(unittest.TestCase):
    """The guard must refuse a seed whose notional explodes.

    ``register_symbol`` now only records the reference price + whitelist
    (phase 1); the actual seed (and its guard) runs in ``seed_symbol_base``
    (phase 2), which happens after every pair's price is known so cross-pairs
    can resolve their quote currency to USDT.
    """

    def _engine(self) -> PaperEngine:
        eng = PaperEngine()
        eng._exchanges = ["gate"]
        eng._base_seed_quote = Decimal("3000")
        return eng

    def test_corrupt_price_is_refused(self):
        """A price far below the configured quote inflates the notional past
        the cap, so the seed must be skipped entirely."""
        eng = self._engine()
        # 0.05585 is a *sane* DOGE price, so force the cap low enough to prove
        # the guard branch actually fires and short-circuits the seed.
        async def run():
            with patch.object(paper_mod, "_MAX_SEED_FACTOR", Decimal("0.5")):
                await eng.register_symbol("DOGE/USDT", Decimal("0.05585"), ["gate"])
                await eng.seed_symbol_base("DOGE/USDT")
        asyncio.run(run())
        # The price is still registered (phase 1 always records it); the guard
        # refuses the *seed* (phase 2), so no balance is created.
        self.assertIn("DOGE/USDT", eng._ref_prices,
                      "phase 1 must record the reference price")
        self.assertFalse(any(a == "DOGE" for _, a in eng._balances),
                         "refused seed must not create a balance")

    def test_sane_price_is_seeded(self):
        eng = self._engine()

        # Isolate from the shared SQLite database: this suite must not read or
        # write real paper balances (a previous run left a corrupt DOGE row
        # that made an unrelated assertion fail).
        async def fake_load(exchange, asset, default=Decimal("0")):
            return eng._balances.get((exchange, asset), default)

        async def fake_set(exchange, asset, kind, symbol, amount):
            eng._balances[(exchange, asset)] = amount

        async def run():
            with patch.object(eng, "_load_or_seed", fake_load), patch.object(
                eng, "_set_balance", fake_set
            ):
                await eng.register_symbol("DOGE/USDT", Decimal("0.05585"), ["gate"])
                await eng.seed_symbol_base("DOGE/USDT")

        asyncio.run(run())
        self.assertIn("DOGE/USDT", eng._ref_prices)
        amount = eng._balances.get(("gate", "DOGE"))
        self.assertIsNotNone(amount, "a sane price must still seed")
        self.assertLess(amount, Decimal("100000"),
                        f"seeded {amount} should be ~54000")

    def test_cross_pair_seeds_in_usdt_not_quote(self):
        """DOGE/BTC (price in BTC) must seed in USDT-equivalent, not by
        dividing 3000 USDT by a BTC-denominated rate (~59,000x overshoot)."""
        eng = self._engine()
        eng._exchanges = ["gate"]
        eng._base_seed_quote = Decimal("1000")

        async def fake_load(exchange, asset, default=Decimal("0")):
            return eng._balances.get((exchange, asset), default)

        async def fake_set(exchange, asset, kind, symbol, amount):
            eng._balances[(exchange, asset)] = amount

        async def run():
            with patch.object(eng, "_load_or_seed", fake_load), patch.object(
                eng, "_set_balance", fake_set
            ):
                # BTC/USDT anchors BTC -> 60000 USDT.
                await eng.register_symbol("BTC/USDT", Decimal("60000"), ["gate"])
                await eng.seed_symbol_base("BTC/USDT")
                # DOGE/BTC: 1 DOGE = 0.05585 / 60000 ... no — 9.55e-7 BTC.
                await eng.register_symbol("DOGE/BTC", Decimal("0.000000955"), ["gate"])
                await eng.seed_symbol_base("DOGE/BTC")

        asyncio.run(run())
        # DOGE USDT price = 9.55e-7 * 60000 ≈ 0.0573 USDT.
        dobes = eng._balances.get(("gate", "DOGE"))
        self.assertIsNotNone(dobes, "cross-pair base must still seed")
        expected = Decimal("1000") / (Decimal("0.000000955") * Decimal("60000"))
        self.assertAlmostEqual(float(dobes), float(expected), delta=float(expected) * 0.01)
        self.assertLess(dobes, Decimal("100000"),
                        f"cross seed {dobes} should be ~17.5k, not billions")


if __name__ == "__main__":
    unittest.main()
