"""contamination.py -- P8, cross-archetype prior contamination. §6.2.

"With 5 salons, the platform prior is 5 salons. If they're all barbershops
on a 26-day clock and salon #6 is a colour specialist, every one of their
colour customers inherits a 26-day prior and reads as catastrophically
overdue on week one." This module measures exactly that, using
pipeline.py's `platform_branch_ids` parameter (added for this purpose) to
simulate a platform pool drawn from ONE archetype only.

STOP GATE: this script computes the bias table. The decision whether
cross-archetype borrowing ships at all is written into report.py per §8's
P8 row and §6.2's bias-band table.
"""
from __future__ import annotations

from datetime import date

import pipeline
import score
from db import connect, fetch_all

TODAY = date(2026, 8, 8)


def _branch_ids_for_archetype(conn, archetype: str, rungs: tuple[str, ...] = ("V3", "V4", "V5", "V6")) -> list[str]:
    rows = fetch_all(
        conn,
        """
        SELECT branch_id FROM offer_lab.dataset_manifest
         WHERE archetype = %s AND rung = ANY(%s) AND seed = 42
        """,
        (archetype, list(rungs)),
    )
    return [str(r["branch_id"]) for r in rows]


def _branch_id_for(conn, dataset_id: str) -> str:
    rows = fetch_all(conn, "SELECT branch_id FROM offer_lab.dataset_manifest WHERE dataset_id = %s", (dataset_id,))
    if not rows:
        raise ValueError(f"unknown dataset_id {dataset_id!r} -- run gen.py first")
    return str(rows[0]["branch_id"])


def run_contamination_case(cold_start_archetype: str, prior_source_archetype: str) -> dict:
    """Cold-start `cold_start_archetype` at V3, once with the platform prior
    restricted to `prior_source_archetype`'s branches (mis-primed unless
    the two are equal), once with the FULL platform pool (the "correctly-
    primed control" -- every archetype contributes, which is what
    production actually does. §6.2 calls the same-archetype-only case the
    "mirror case").
    """
    dataset_id = f"{cold_start_archetype}_V3_seed42"
    with connect() as conn:
        branch_id = _branch_id_for(conn, dataset_id)
        prior_branch_ids = _branch_ids_for_archetype(conn, prior_source_archetype)

        mis_primed = pipeline.run(conn, branch_id, today=TODAY, platform_branch_ids=prior_branch_ids)
        control = pipeline.run(conn, branch_id, today=TODAY, platform_branch_ids=None)

        bias = score.contamination_bias(mis_primed.gap_estimates, control.gap_estimates)
        selected_ratio = (
            len(mis_primed.candidates) / len(control.candidates) if control.candidates else None
        )

        return {
            "cold_start_archetype": cold_start_archetype,
            "prior_source_archetype": prior_source_archetype,
            "mis_primed_selected": len(mis_primed.candidates),
            "control_selected": len(control.candidates),
            "selected_ratio": selected_ratio,
            "gap_bias": bias,
            "mis_primed_no_action": mis_primed.no_action_reason,
            "control_no_action": control.no_action_reason,
        }


def classify(bias: float | None, selected_ratio: float | None) -> str:
    """§6.2's bias-band table, verbatim."""
    if bias is None:
        return "NOT_MEASURABLE"
    abs_bias = abs(bias)
    over_selecting = selected_ratio is not None and selected_ratio > 2.0
    if abs_bias > 0.40 or over_selecting:
        return "UNSAFE_AT_CURRENT_SCALE"
    if abs_bias >= 0.15:
        return "NEEDS_GUARD"
    return "ROBUST"


def run_all() -> list[dict]:
    """Primary case (§6.2's worked example) plus the mirror case it asks for."""
    cases = [
        ("WOMENS_PREMIUM", "BARBER_TIGHT"),   # primary: barber-only prior on a cold colour specialist
        ("BARBER_TIGHT", "WOMENS_PREMIUM"),   # mirror: premium prior on a cold barbershop
    ]
    results = []
    for cold_start, prior_source in cases:
        r = run_contamination_case(cold_start, prior_source)
        r["classification"] = classify(r["gap_bias"], r["selected_ratio"])
        results.append(r)
    return results


if __name__ == "__main__":
    for r in run_all():
        bias_str = f"{r['gap_bias']:+.1%}" if r["gap_bias"] is not None else "n/a"
        ratio_str = f"{r['selected_ratio']:.2f}x" if r["selected_ratio"] is not None else "n/a"
        print(
            f"{r['cold_start_archetype']:16s} primed from {r['prior_source_archetype']:16s} "
            f"bias={bias_str:>8s} selected_ratio={ratio_str:>8s} -> {r['classification']}"
        )
