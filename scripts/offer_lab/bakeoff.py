"""bakeoff.py -- P6, the single most valuable test in the harness.

SELECTION_VALIDATION.md §5 + §8 (P6). Runs B0-B3 against all 42 datasets
(6 archetypes x 7 volume rungs), scores identically, and checks the pass
bar: B3 must beat B2 by >= 8pp precision and >= 3pp harm rate in >= 4 of 6
archetypes.

STOP GATE: this module computes the comparison table. The go/revise/narrow
decision is written by report.py after this runs, per §8's P6 row --
"if it doesn't [clear the bar], stop and re-scope."

Only run against V3+ rungs (V0-V2 are refusal-only by construction --
scoring "0 selected" against a baseline that also selects something at V0
would just be measuring cold-start, which is P7's job, not P6's).
"""
from __future__ import annotations

from datetime import date

import baselines
import pipeline
import score
from db import connect, fetch_all

ARCHETYPES = ("BARBER_TIGHT", "UNISEX_CHAOTIC", "WOMENS_PREMIUM", "BIMODAL_MIXED", "THIN_NEW", "SEASONAL_BRIDAL")
SCORED_RUNGS = ("V3", "V4", "V5", "V6")  # V0-V2 are refusal-only; see module docstring
TODAY = date(2026, 8, 8)  # matches gen.py's `now` so days_since_last is stable and reproducible


def _run_one(conn, dataset_id: str) -> dict:
    rows = fetch_all(conn, "SELECT branch_id FROM offer_lab.dataset_manifest WHERE dataset_id = %s", (dataset_id,))
    if not rows:
        raise ValueError(f"unknown dataset_id {dataset_id!r} -- run gen.py first")
    branch_id = str(rows[0]["branch_id"])

    b0 = baselines.b0_random(conn, branch_id, TODAY)
    b1 = baselines.b1_top_days_since_last(conn, branch_id, TODAY)
    b2 = baselines.b2_personal_median_ratio(conn, branch_id, TODAY)
    b3_result = pipeline.run(conn, branch_id, today=TODAY)
    b3 = [c.customer_id for c in b3_result.candidates]

    out = {"dataset_id": dataset_id, "branch_id": branch_id, "b3_no_action_reason": b3_result.no_action_reason}
    for name, selected in (("B0", b0), ("B1", b1), ("B2", b2), ("B3", b3)):
        out[name] = {
            "n_selected": len(selected),
            "precision": score.precision(conn, selected),
            "waste": score.waste_rate(conn, selected),
            "harm": score.harm_rate(conn, selected),
        }
    return out


def run_bakeoff() -> list[dict]:
    results = []
    with connect() as conn:
        for archetype in ARCHETYPES:
            for rung in SCORED_RUNGS:
                dataset_id = f"{archetype}_{rung}_seed42"
                results.append(_run_one(conn, dataset_id))
    return results


def summarize_pass_bar(results: list[dict]) -> dict:
    """§5's pass bar, evaluated per archetype (pooling across the 4 scored
    rungs per archetype into one precision/harm delta -- the bar is stated
    per archetype, not per archetype-rung cell).
    """
    by_archetype: dict[str, list[dict]] = {}
    for r in results:
        archetype = r["dataset_id"].split("_V")[0]
        by_archetype.setdefault(archetype, []).append(r)

    verdict = {}
    wins = 0
    for archetype, rows in by_archetype.items():
        b2_precisions = [r["B2"]["precision"] for r in rows if r["B2"]["precision"] is not None]
        b3_precisions = [r["B3"]["precision"] for r in rows if r["B3"]["precision"] is not None]
        b2_harms = [r["B2"]["harm"] for r in rows if r["B2"]["harm"] is not None]
        b3_harms = [r["B3"]["harm"] for r in rows if r["B3"]["harm"] is not None]

        b2_prec_mean = sum(b2_precisions) / len(b2_precisions) if b2_precisions else 0.0
        b3_prec_mean = sum(b3_precisions) / len(b3_precisions) if b3_precisions else 0.0
        b2_harm_mean = sum(b2_harms) / len(b2_harms) if b2_harms else 0.0
        b3_harm_mean = sum(b3_harms) / len(b3_harms) if b3_harms else 0.0

        precision_delta_pp = (b3_prec_mean - b2_prec_mean) * 100
        harm_delta_pp = (b2_harm_mean - b3_harm_mean) * 100  # positive = B3 harms LESS

        cleared = precision_delta_pp >= 8.0 and harm_delta_pp >= 3.0
        if cleared:
            wins += 1
        verdict[archetype] = {
            "b2_precision_mean": b2_prec_mean, "b3_precision_mean": b3_prec_mean,
            "precision_delta_pp": precision_delta_pp,
            "b2_harm_mean": b2_harm_mean, "b3_harm_mean": b3_harm_mean,
            "harm_delta_pp": harm_delta_pp,
            "cleared_bar": cleared,
        }

    verdict["_summary"] = {
        "archetypes_cleared": wins,
        "archetypes_total": len(by_archetype),
        "pass_bar_met": wins >= 4,  # §5: "in at least 4 of 6 archetypes"
    }
    return verdict


if __name__ == "__main__":
    results = run_bakeoff()
    verdict = summarize_pass_bar(results)
    for archetype, v in verdict.items():
        if archetype == "_summary":
            continue
        print(f"{archetype:20s} B2 prec={v['b2_precision_mean']:.3f} B3 prec={v['b3_precision_mean']:.3f} "
              f"delta={v['precision_delta_pp']:+.1f}pp  harm_delta={v['harm_delta_pp']:+.1f}pp  "
              f"cleared={v['cleared_bar']}")
    s = verdict["_summary"]
    print(f"\n{s['archetypes_cleared']}/{s['archetypes_total']} archetypes cleared the bar. "
          f"PASS_BAR_MET={s['pass_bar_met']}")
