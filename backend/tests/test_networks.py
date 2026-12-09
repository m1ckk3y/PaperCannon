"""Guards for the withdrawal/deposit network routing model.

A transfer between two venues is only possible on a network the SENDER can
withdraw on AND the RECEIVER can deposit on. Those sets differ in practice:

  * BigONE accepts USDT deposits on Solana but cannot withdraw there.
  * LBank accepts TON / AVAX-C deposits while its withdrawals are closed.
  * Gate cannot withdraw USDT on TON at all, though it can deposit there.

Two bugs this guards against:
  1. pricing a route off the sender's own cheapest network, ignoring the
     receiver, which picks networks the counterpart cannot accept;
  2. treating "no shared network" as merely expensive, so the engine invented
     an inventory transfer that could never settle.

Run: ``venv/bin/python -m backend.tests.test_networks``
"""

from __future__ import annotations

import asyncio
import unittest
from decimal import Decimal

from backend.app.engine.paper import PaperEngine


def engine_with(networks: dict) -> PaperEngine:
    """PaperEngine whose network map is *networks* (already canonical)."""
    eng = PaperEngine()
    eng._networks = networks
    eng._withdrawal_fees = {}
    return eng


class TestNetworkRouting(unittest.TestCase):
    def test_receiver_must_accept_the_network(self):
        """A cheap sender network the receiver cannot take must be skipped."""
        eng = engine_with(
            {
                "gate": {
                    "USDT": {
                        # Gate's cheapest by far — but BigONE cannot receive it.
                        "aptos": {"fee": Decimal("0.04"), "min": Decimal("1"),
                                  "wd": True, "dep": True},
                        "bep20": {"fee": Decimal("0.5"), "min": Decimal("1"),
                                  "wd": True, "dep": True},
                    }
                },
                "bigone": {
                    "USDT": {
                        "bep20": {"fee": Decimal("1"), "min": Decimal("1"),
                                  "wd": True, "dep": True},
                    }
                },
            }
        )
        net, fee = eng.best_withdrawal_route("gate", "bigone", "USDT", Decimal("100"))
        self.assertEqual(net, "bep20")
        self.assertEqual(fee, Decimal("0.5"))

    def test_deposit_only_network_is_a_valid_destination(self):
        """Receiver may deposit on a network it cannot withdraw on."""
        eng = engine_with(
            {
                "gate": {
                    "USDT": {
                        "sol": {"fee": Decimal("0.5"), "min": Decimal("1"),
                                "wd": True, "dep": True},
                    }
                },
                "bigone": {
                    "USDT": {
                        # Deposits open, withdrawals closed.
                        "sol": {"fee": Decimal("3"), "min": Decimal("1"),
                                "wd": False, "dep": True},
                    }
                },
            }
        )
        net, fee = eng.best_withdrawal_route("gate", "bigone", "USDT", Decimal("100"))
        self.assertEqual(net, "sol")
        self.assertEqual(fee, Decimal("0.5"))

    def test_no_shared_network_is_impossible_not_expensive(self):
        """Empty intersection must not yield a usable route."""
        eng = engine_with(
            {
                "gate": {"USDT": {"aptos": {"fee": Decimal("0.04"),
                                            "min": Decimal("1"),
                                            "wd": True, "dep": True}}},
                "safetrade": {"USDT": {"trc20": {"fee": Decimal("1"),
                                                 "min": Decimal("1"),
                                                 "wd": True, "dep": True}}},
            }
        )
        self.assertFalse(eng.can_transfer("gate", "safetrade", "USDT"))
        net, _fee = eng.best_withdrawal_route(
            "gate", "safetrade", "USDT", Decimal("100")
        )
        self.assertIsNone(net)

    def test_transfer_refuses_impossible_route(self):
        """transfer() must not move funds when no network can carry them."""
        eng = engine_with(
            {
                "gate": {"USDT": {"aptos": {"fee": Decimal("0.04"),
                                            "min": Decimal("1"),
                                            "wd": True, "dep": True}}},
                "safetrade": {"USDT": {"trc20": {"fee": Decimal("1"),
                                                 "min": Decimal("1"),
                                                 "wd": True, "dep": True}}},
            }
        )

        async def fake_load(exchange, asset, default=Decimal("0")):
            return Decimal("1000")

        writes: list = []

        async def fake_set(exchange, asset, kind, symbol, amount):
            writes.append((exchange, asset, amount))

        eng._load_or_seed = fake_load
        eng._set_balance = fake_set
        eng._quotes = {"PEARL/USDT": "USDT"}
        eng._base_seed_symbols = ["PEARL/USDT"]

        ok = asyncio.run(eng.transfer("USDT", "gate", "safetrade", Decimal("10")))
        self.assertFalse(ok)
        self.assertEqual(writes, [], "no balance may be written for a dead route")

    def test_minimum_respected(self):
        """A route under the sender's minimum is not selected."""
        eng = engine_with(
            {
                "gate": {
                    "USDT": {
                        "arbitrum": {"fee": Decimal("0.05"), "min": Decimal("500"),
                                     "wd": True, "dep": True},
                        "bep20": {"fee": Decimal("0.5"), "min": Decimal("1"),
                                  "wd": True, "dep": True},
                    }
                },
                "lbank": {
                    "USDT": {
                        "arbitrum": {"fee": Decimal("0.5"), "min": Decimal("5"),
                                     "wd": True, "dep": True},
                        "bep20": {"fee": Decimal("0.2"), "min": Decimal("2"),
                                  "wd": True, "dep": True},
                    }
                },
            }
        )
        # 100 is below arbitrum's 500 minimum, so BEP20 must win.
        net, fee = eng.best_withdrawal_route("gate", "lbank", "USDT", Decimal("100"))
        self.assertEqual(net, "bep20")
        self.assertEqual(fee, Decimal("0.5"))


if __name__ == "__main__":
    unittest.main()