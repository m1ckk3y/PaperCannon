"""Guards for the Bybit network map and its routing behaviour.

Bybit's USDT fees span 0 (`mantle`, `hyperevm`) to 1.3 (`trc20`) — an infinite
ratio on the free chains and 18x between the paid ones — so getting the
network choice wrong is as expensive here as on Gate. The map also has the
mirror-image asymmetry the router must respect: `plasma` and `aptos` accept
DEPOSITS while withdrawals are suspended, so a transfer may leave Bybit on
those chains but never arrive on them.

Two classes of bug this guards against:
  1. the network map drifting out of sync with the live API (a chain renamed,
     a fee changed), which silently mis-prices every Bybit route;
  2. the router picking a suspended chain or ignoring Bybit's per-chain
     minimum (DOGE min 8 is easy to trip with a small test amount).

Run: ``venv/bin/python -m backend.tests.test_bybit_networks``
"""

from __future__ import annotations

import unittest
from decimal import Decimal

from backend.app.config import Settings
from backend.app.engine.paper import PaperEngine


def bybit_engine() -> PaperEngine:
    """A PaperEngine carrying the real default network map."""
    eng = PaperEngine()
    # Reload the shipped map so the test tracks config.py, not a stale cache.
    eng._networks = Settings().paper_networks
    return eng


class TestBybitNetworkMap(unittest.TestCase):
    def setUp(self) -> None:
        self.eng = bybit_engine()
        self.usdt = self.eng._networks.get("bybit", {}).get("USDT", {})

    def test_bybit_is_configured(self):
        self.assertTrue(self.usdt, "Bybit must be present in paper_networks")

    def test_usdt_chains_have_fee_and_flags(self):
        for net, info in self.usdt.items():
            with self.subTest(network=net):
                self.assertIsNotNone(info["fee"], f"{net} needs a fee")
                self.assertIn("wd", info)
                self.assertIn("dep", info)

    def test_suspended_chains_are_deposit_only(self):
        """Aptos and Plasma were withdrawal-suspended when checked; a transfer
        must not plan to arrive on them."""
        for net in ("aptos", "plasma"):
            with self.subTest(network=net):
                info = self.usdt.get(net)
                self.assertIsNotNone(info, f"{net} should still be mapped")
                self.assertFalse(info["wd"], f"{net} withdrawal is suspended")
                self.assertTrue(info["dep"], f"{net} still accepts deposits")

    def test_cheapest_chains_are_the_free_ones(self):
        """mantle/hyperevm are free; nothing may undercut them."""
        costs = {n: info["fee"] for n, info in self.usdt.items() if info["wd"]}
        cheapest = min(costs.values())
        self.assertEqual(cheapest, Decimal("0"))
        self.assertIn("mantle", [n for n, f in costs.items() if f == cheapest])

    def test_known_fee_anchors(self):
        """Pin the values from Bybit's status page (checked 2026-11-24) so a
        map edit cannot silently change the economics."""
        anchors = {
            "polygon": Decimal("0.07"),
            "arbitrum": Decimal("0.1"),
            "bep20": Decimal("0.15"),
            "erc20": Decimal("0.8"),
            "trc20": Decimal("1.3"),
        }
        for net, fee in anchors.items():
            with self.subTest(network=net):
                self.assertEqual(self.usdt[net]["fee"], fee)

    def test_single_chain_assets_present(self):
        for asset in ("BTC", "ETH", "SOL", "DOGE", "XRP"):
            with self.subTest(asset=asset):
                self.assertIn(asset, self.eng._networks["bybit"])

    def test_pearl_is_not_listed(self):
        """Bybit has no PEARL market; inventing one would seed un-tradeable
        inventory there."""
        self.assertNotIn("PEARL", self.eng._networks.get("bybit", {}))


class TestBybitRouting(unittest.TestCase):
    def setUp(self) -> None:
        self.eng = bybit_engine()

    def test_outbound_uses_cheapest_shared_chain(self):
        """Bybit -> Gate should ride Polygon (0.07) over TRC20 (1.3)."""
        net, fee = self.eng.best_withdrawal_route(
            "bybit", "gate", "USDT", Decimal("100")
        )
        self.assertIsNotNone(net, "Bybit->Gate must be routable")
        self.assertLessEqual(fee, Decimal("0.15"))

    def test_inbound_prefers_receiver_supported_chain(self):
        """Gate -> Bybit cannot use Gate's own cheapest (Aptos is deposit-only
        at Bybit), so the route must still resolve to something valid."""
        net, fee = self.eng.best_withdrawal_route(
            "gate", "bybit", "USDT", Decimal("100")
        )
        self.assertIsNotNone(net)
        # Whatever chain is chosen must be withdrawable at Bybit.
        info = self.eng._networks["bybit"]["USDT"].get(net)
        self.assertIsNotNone(info, f"{net} is not a Bybit chain")
        self.assertTrue(info["dep"], f"Bybit cannot deposit on {net}")

    def test_suspended_chain_is_never_selected(self):
        """No route may plan to *arrive* on aptos/plasma: Bybit cannot send
        from them, so they must never appear as a sender-side choice either."""
        for donor in ("gate", "kraken", "lbank", "bigone", "safetrade"):
            with self.subTest(donor=donor):
                net, _ = self.eng.best_withdrawal_route(
                    "bybit", donor, "USDT", Decimal("100")
                )
                self.assertNotIn(net, (None, "aptos", "plasma"))

    def test_below_minimum_is_refused(self):
        """Bybit's DOGE minimum is 8 — asking to move 1 must not be planned."""
        net, _ = self.eng.best_withdrawal_route(
            "bybit", "gate", "DOGE", Decimal("1")
        )
        self.assertIsNone(net, "a move below the chain minimum must be refused")

    def test_above_minimum_is_routable(self):
        net, fee = self.eng.best_withdrawal_route(
            "bybit", "gate", "DOGE", Decimal("50")
        )
        self.assertEqual(net, "doge")
        self.assertEqual(fee, Decimal("4"))

    def test_pearl_route_to_bybit_is_impossible(self):
        """Bybit does not list PEARL, so no chain can carry it there."""
        net, _ = self.eng.best_withdrawal_route(
            "gate", "bybit", "PEARL", Decimal("10")
        )
        self.assertIsNone(net)


if __name__ == "__main__":
    unittest.main()
