"""Read-only: is a 2-hop transfer (B -> C -> A) ever cheaper than direct (B -> A)?

Enumerates every (source, dest, intermediate) triple for USDT using the live
network map and compares `fee(B->A)` against `fee(B->C) + fee(C->A)`, where
`fee(X->Y)` is the cheapest shared withdrawal-deposit network between X and Y.

No DB writes, no transfers: this only reads the fee model.

Run: ``venv/bin/python -m backend.tests.probe_2hop``
"""

from __future__ import annotations

import itertools
from decimal import Decimal

from backend.app.config import Settings
from backend.app.engine.paper import PaperEngine


def main() -> None:
    eng = PaperEngine()
    eng._networks = Settings().paper_networks

    venues = ["kraken", "gate", "safetrade", "lbank", "bigone", "bybit"]
    asset = "USDT"
    amount = Decimal("500")

    def fee(src: str, dst: str) -> Decimal | None:
        net, f = eng.best_withdrawal_route(src, dst, asset, amount)
        return f if net is not None else None

    print(f"=== USDT: direct vs 2-hop, amount={amount} ===\n")

    wins = 0
    total_direct_savings = Decimal("0")
    rows = []
    for src, dst in itertools.permutations(venues, 2):
        direct = fee(src, dst)
        if direct is None:
            continue
        best_hop = None
        best_hop_cost = None
        for mid in venues:
            if mid in (src, dst):
                continue
            leg1 = fee(src, mid)
            leg2 = fee(mid, dst)
            if leg1 is None or leg2 is None:
                continue
            hop_cost = leg1 + leg2
            if best_hop_cost is None or hop_cost < best_hop_cost:
                best_hop_cost = hop_cost
                best_hop = (mid, leg1, leg2)
        if best_hop_cost is not None and best_hop_cost < direct:
            savings = direct - best_hop_cost
            wins += 1
            total_direct_savings += savings
            rows.append((direct, savings, src, dst, best_hop[0],
                         best_hop[1], best_hop[2], best_hop_cost))

    rows.sort(key=lambda r: -r[1])
    print(f"проверено маршрутов (с прямым переводом): см. ниже; "
          f"случаев, где 2-hop дешевле: {wins}\n")
    if rows:
        print("  direct | выигрыш | B      -> A       -> C-посредник | leg1+leg2")
        print("  " + "-" * 72)
        for direct, sav, src, dst, mid, l1, l2, hc in rows[:15]:
            print(f"  {direct:>6} | {sav:>7} | {src:9}->{dst:9}->{mid:9} | "
                  f"{l1}+{l2} = {hc}")
    else:
        print("  2-hop нигде не дешевле прямого перевода.")

    print(f"\nсуммарный выигрыш (если бы все такие маршруты шли через хоп): "
          f"{total_direct_savings} USDT")


if __name__ == "__main__":
    main()