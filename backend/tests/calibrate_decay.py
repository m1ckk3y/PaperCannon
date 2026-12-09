"""Calibrate ``spread_decay_per_second`` from recorded opportunities.

The decay term models how much of a cross-exchange spread survives the
latency between a scan and a fill: a spread seen at width ``s`` at time ``t``
is expected to be ``s * rho(lag)`` at ``t + lag`` where ``rho`` decays from
1.  ``spread_decay_per_second`` is the fitted loss rate: the fraction of the
spread lost per second of execution delay.

We measure it directly from history instead of guessing: build a gap-timed
series of ``gross_spread`` per route, resample onto a fixed grid to remove the
uneven scan cadence, then fit ``rho(dt) = mean(s(t+dt) / s(t))`` for a ladder
of lags.  The half-life of the spread is ``ln(2) / decay``.

Run:  ``venv/bin/python -m backend.tests.calibrate_decay [db]``
"""

from __future__ import annotations

import math
import sqlite3
import sys
from datetime import datetime

#: Resample step (seconds).  Much larger than the ~0.09 s median scan gap so
#: neighbouring samples are near-independent, much smaller than the lags we fit.
STEP = 1.0
#: Lags (seconds) to fit the survival curve over.
LAGS = [1.0, 2.0, 5.0, 10.0, 30.0, 60.0]


def load_route(con: sqlite3.Connection, sym: str, buy: str, sell: str) -> list[tuple[float, float]]:
    rows = con.execute(
        "SELECT ts, gross_spread FROM opportunities "
        "WHERE symbol=? AND buy_exchange=? AND sell_exchange=? ORDER BY ts",
        (sym, buy, sell),
    ).fetchall()
    t0 = datetime.fromisoformat(rows[0][0]).timestamp()
    return [(datetime.fromisoformat(r[0]).timestamp() - t0, float(r[1])) for r in rows]


def resample(series: list[tuple[float, float]], step: float) -> list[tuple[float, float]]:
    """Last-observation-carried-forward onto an even time grid."""
    if not series:
        return []
    out: list[tuple[float, float]] = []
    i = 0
    last_s = series[0][1]
    t = 0.0
    end = series[-1][0]
    while t <= end:
        # advance source pointer to the latest sample <= t
        while i < len(series) and series[i][0] <= t:
            last_s = series[i][1]
            i += 1
        out.append((t, last_s))
        t += step
    return out


def fit_rho(series: list[tuple[float, float]], lag: float) -> tuple[float, int]:
    """Mean survival ratio s(t+lag)/s(t) for pairs exactly `lag` apart."""
    times = [t for t, _ in series]
    vals = [s for _, s in series]
    # index by rounded grid position
    j = 0
    num = 0
    den = 0.0
    ratios: list[float] = []
    for i, t in enumerate(times):
        target = t + lag
        while j < len(times) and times[j] < target:
            j += 1
        if j >= len(times):
            break
        s0 = vals[i]
        s1 = vals[j]
        if s0 > 0 and s1 > 0:
            ratios.append(s1 / s0)
    if not ratios:
        return 0.0, 0
    return sorted(ratios)[len(ratios) // 2], len(ratios)


def main(db: str) -> None:
    con = sqlite3.connect(db)
    # Fit on a few representative high-volume routes, then aggregate.
    routes = [
        ("DOGE/USDT", "bigone", "safetrade"),
        ("DOGE/USDT", "lbank", "safetrade"),
        ("PEARL/USDT", "bigone", "safetrade"),
        ("PEARL/USDT", "gate", "safetrade"),
    ]
    fits: list[tuple[str, dict[float, float]]] = []
    for sym, buy, sell in routes:
        series = load_route(con, sym, buy, sell)
        if len(series) < 1000:
            print(f"[skip] {sym} {buy}->{sell}: {len(series)} samples")
            continue
        grid = resample(series, STEP)
        label = f"{sym} {buy}->{sell}"
        curve: dict[float, float] = {}
        print(f"\n== {label}  ({len(grid)} grid points) ==")
        for lag in LAGS:
            rho, n = fit_rho(grid, lag)
            curve[lag] = rho
            if rho > 0 and rho < 1:
                decay = -math.log(rho) / lag
                hl = math.log(2) / decay if decay > 0 else float("inf")
                print(f"   lag={lag:6.1f}s  survival={rho:6.4f}  decay={decay:7.5f}/s  half-life={hl:8.1f}s  n={n}")
            else:
                print(f"   lag={lag:6.1f}s  survival={rho:6.4f}  decay=<0 detectable>  n={n}")
        fits.append((label, curve))

    # Pick a consensus decay from the short-lag end (most relevant to execution
    # latency, which is sub-second to a few seconds).
    short = [1.0, 2.0]
    decays: list[float] = []
    for _label, curve in fits:
        for lag in short:
            if lag in curve and curve[lag] > 0 and -math.log(curve[lag]) / lag > 0:
                decays.append(-math.log(curve[lag]) / lag)
    if decays:
        median = sorted(decays)[len(decays) // 2]
        print(f"\n=== consensus spread_decay_per_second (median, short lags) = {median:.6f} ===")
        print(f"    => suggested config: spread_decay_per_second = {median:.6f}")
        print(f"    => half-life ~ {math.log(2)/median:.1f}s")
    else:
        print("\nno positive decay measured -- the spread is persistent at short lag")
    con.close()


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "arbitrage.db")