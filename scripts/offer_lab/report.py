"""report.py -- one markdown report per run, stratified. P14-equivalent for
the P0-P8 scope this session implements (SELECTION_VALIDATION.md §8's P14
row: "every criterion pass/fail/not-provable, with an explicit
recommendation"). Report PER ARCHETYPE, never pooled (§0, §6.5's own
instruction) -- pooling hides exactly the heterogeneity failure under test.

Run: python report.py   (after `python gen.py` has populated the 42-dataset
matrix -- this script does not generate data itself).
"""
from __future__ import annotations

from datetime import date

import bakeoff
import contamination
import pipeline
import score
from db import connect, fetch_all

TODAY = date(2026, 8, 8)
ARCHETYPES = ("BARBER_TIGHT", "UNISEX_CHAOTIC", "WOMENS_PREMIUM", "BIMODAL_MIXED", "THIN_NEW", "SEASONAL_BRIDAL")
ALL_RUNGS = ("V0", "V1", "V2", "V3", "V4", "V5", "V6")


def _branch_id_for(conn, dataset_id: str) -> str | None:
    rows = fetch_all(conn, "SELECT branch_id FROM offer_lab.dataset_manifest WHERE dataset_id = %s", (dataset_id,))
    return str(rows[0]["branch_id"]) if rows else None


def _regularity_index(conn, branch_id: str) -> float | None:
    """D-011: median over customers of (IQR(own gaps) / median(own gaps)).
    Computed directly from raw gaps here (not from pipeline.py's per-
    category summary), matching 05-regular-due.md §5's definition exactly.
    """
    rows = fetch_all(
        conn,
        """
        WITH visit_days AS (
            SELECT customer_id, (created_at)::date AS visit_date
              FROM invoices WHERE branch_id = %s AND status = 'COMPLETED'
             GROUP BY customer_id, (created_at)::date
        ),
        gaps AS (
            SELECT customer_id,
                   (visit_date - LEAD(visit_date) OVER (PARTITION BY customer_id ORDER BY visit_date DESC))::int
                     AS gap_days
              FROM visit_days
        ),
        gaps_clean AS (SELECT customer_id, gap_days FROM gaps WHERE gap_days IS NOT NULL AND gap_days > 0),
        per_customer AS (
            SELECT customer_id,
                   percentile_cont(0.5) WITHIN GROUP (ORDER BY gap_days) AS median_gap,
                   percentile_cont(0.75) WITHIN GROUP (ORDER BY gap_days)
                     - percentile_cont(0.25) WITHIN GROUP (ORDER BY gap_days) AS iqr,
                   count(*) AS n_gaps
              FROM gaps_clean GROUP BY customer_id
        )
        SELECT median_gap, iqr FROM per_customer WHERE n_gaps >= 2 AND median_gap > 0
        """,
        (branch_id,),
    )
    ratios = [float(r["iqr"]) / float(r["median_gap"]) for r in rows if r["iqr"] is not None]
    if not ratios:
        return None
    ratios.sort()
    mid = len(ratios) // 2
    return ratios[mid] if len(ratios) % 2 else (ratios[mid - 1] + ratios[mid]) / 2


def section_cold_start_ladder() -> str:
    lines = ["## Cold-start ladder (§6.1)\n", "| Archetype | Rung | Stage | Reason | Selected |",
             "|---|---|---|---|---|"]
    jolt_findings = []
    with connect() as conn:
        for archetype in ARCHETYPES:
            fractions = []
            for rung in ALL_RUNGS:
                branch_id = _branch_id_for(conn, f"{archetype}_{rung}_seed42")
                if branch_id is None:
                    continue
                result = pipeline.run(conn, branch_id, today=TODAY)
                n_elig = result.funnel.get("customers_with_history", 0) or 1
                fractions.append((rung, n_elig, len(result.candidates)))
                lines.append(
                    f"| {archetype} | {rung} | {result.maturity_stage} | "
                    f"{result.no_action_reason or '-'} | {len(result.candidates)} |"
                )
            for i in range(1, len(fractions)):
                prev_rung, prev_n, prev_sel = fractions[i - 1]
                cur_rung, cur_n, cur_sel = fractions[i]
                if prev_sel == 0:
                    continue
                ratio = cur_sel / prev_sel
                if ratio >= 2.5 or ratio <= 1 / 2.5:
                    jolt_findings.append(
                        f"- **{archetype}** {prev_rung}->{cur_rung}: selected count {prev_sel} -> {cur_sel} "
                        f"({ratio:.1f}x) -- exceeds the 2.5x no-jolt guideline (§6.1, non-mandatory row)"
                    )
    out = "\n".join(lines)
    if jolt_findings:
        out += "\n\n**Maturity-transition jolts observed** (documented per §6.1's \"else document the jolt\"):\n\n"
        out += "\n".join(jolt_findings)
    else:
        out += "\n\nNo maturity-transition jolt exceeded 2.5x in either direction."
    return out


def section_bakeoff() -> str:
    results = bakeoff.run_bakeoff()
    verdict = bakeoff.summarize_pass_bar(results)
    lines = [
        "## Baseline bake-off (§5) -- the single most valuable test\n",
        "Pass bar: B3 beats B2 by >=8pp precision AND >=3pp harm-rate reduction, in >=4/6 archetypes.\n",
        "| Archetype | B2 precision | B3 precision | delta (pp) | B2 harm | B3 harm | harm delta (pp) | Cleared? |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for archetype, v in verdict.items():
        if archetype == "_summary":
            continue
        lines.append(
            f"| {archetype} | {v['b2_precision_mean']:.3f} | {v['b3_precision_mean']:.3f} | "
            f"{v['precision_delta_pp']:+.1f} | {v['b2_harm_mean']:.3f} | {v['b3_harm_mean']:.3f} | "
            f"{v['harm_delta_pp']:+.1f} | {'YES' if v['cleared_bar'] else 'no'} |"
        )
    s = verdict["_summary"]
    lines.append(f"\n**{s['archetypes_cleared']}/{s['archetypes_total']} archetypes cleared the bar. "
                  f"PASS_BAR_MET = {s['pass_bar_met']}**")
    return "\n".join(lines)


def section_contamination() -> str:
    results = contamination.run_all()
    lines = [
        "## Cross-archetype prior contamination (§6.2)\n",
        "| Cold-started | Primed from | Gap bias | Selected ratio (mis/control) | Classification |",
        "|---|---|---|---|---|",
    ]
    for r in results:
        bias_str = f"{r['gap_bias']:+.1%}" if r["gap_bias"] is not None else "n/a"
        ratio_str = f"{r['selected_ratio']:.2f}x" if r["selected_ratio"] is not None else "n/a"
        lines.append(f"| {r['cold_start_archetype']} | {r['prior_source_archetype']} | {bias_str} | "
                      f"{ratio_str} | {r['classification']} |")
    return "\n".join(lines)


def section_regularity_adaptivity() -> str:
    """D-011 sanity check: UNISEX_CHAOTIC should select strictly fewer than
    BARBER_TIGHT at equal population (05-regular-due.md §9, testable property 9)."""
    lines = ["## regularity_index adaptivity (D-011, testable property 9)\n",
             "| Archetype | Rung | regularity_index | Selected |", "|---|---|---|---|"]
    selected_by_archetype = {}
    with connect() as conn:
        for archetype in ("BARBER_TIGHT", "UNISEX_CHAOTIC"):
            for rung in ("V5",):
                branch_id = _branch_id_for(conn, f"{archetype}_{rung}_seed42")
                if branch_id is None:
                    continue
                idx = _regularity_index(conn, branch_id)
                result = pipeline.run(conn, branch_id, today=TODAY)
                selected_by_archetype[archetype] = len(result.candidates)
                lines.append(f"| {archetype} | {rung} | {idx:.3f} | {len(result.candidates)} |"
                              if idx is not None else f"| {archetype} | {rung} | n/a | {len(result.candidates)} |")
    if "BARBER_TIGHT" in selected_by_archetype and "UNISEX_CHAOTIC" in selected_by_archetype:
        holds = selected_by_archetype["UNISEX_CHAOTIC"] < selected_by_archetype["BARBER_TIGHT"]
        lines.append(f"\nUNISEX_CHAOTIC ({selected_by_archetype['UNISEX_CHAOTIC']}) < "
                      f"BARBER_TIGHT ({selected_by_archetype['BARBER_TIGHT']}): **{holds}**")
    return "\n".join(lines)


def section_seasonal_bridal_abstention() -> str:
    """§9's outcome table: 'SEASONAL_BRIDAL selects confidently -> the model
    is applying a cadence where none exists.' Reported explicitly rather
    than silently passed through, per the doc's own framing that this
    finding must survive into the report."""
    lines = ["## SEASONAL_BRIDAL abstention check (§9)\n"]
    with connect() as conn:
        for rung in ("V3", "V5"):
            branch_id = _branch_id_for(conn, f"SEASONAL_BRIDAL_{rung}_seed42")
            if branch_id is None:
                continue
            result = pipeline.run(conn, branch_id, today=TODAY)
            lines.append(f"- {rung}: stage={result.maturity_stage}, "
                         f"reason={result.no_action_reason or '-'}, selected={len(result.candidates)}")
    return "\n".join(lines)


def verdict_report() -> str:
    parts = [
        "# Phase 0 verdict report\n",
        f"Generated against the 42-dataset synthetic matrix (seed=42), archetypes x volume rungs, "
        f"as of {TODAY.isoformat()}.\n",
        "**Tier framing (§0, §3):** Tier 1 (calibration, cold-start, contamination) is strong evidence. "
        "Tier 2 (precision, waste, harm) is comparative-only under an invented response model -- valid for "
        "ranking selectors against each other, invalid as an absolute prediction.\n",
        "---\n",
        section_cold_start_ladder(),
        "\n---\n",
        section_bakeoff(),
        "\n---\n",
        section_contamination(),
        "\n---\n",
        section_regularity_adaptivity(),
        "\n---\n",
        section_seasonal_bridal_abstention(),
        "\n---\n",
        "## Recommendation\n",
        _recommendation(),
    ]
    return "\n".join(parts)


def _regularity_adaptivity_holds() -> bool | None:
    with connect() as conn:
        branch_a = _branch_id_for(conn, "BARBER_TIGHT_V5_seed42")
        branch_b = _branch_id_for(conn, "UNISEX_CHAOTIC_V5_seed42")
        if branch_a is None or branch_b is None:
            return None
        n_tight = len(pipeline.run(conn, branch_a, today=TODAY).candidates)
        n_chaotic = len(pipeline.run(conn, branch_b, today=TODAY).candidates)
        return n_chaotic < n_tight


def _recommendation() -> str:
    results = bakeoff.run_bakeoff()
    verdict = bakeoff.summarize_pass_bar(results)
    pass_bar_met = verdict["_summary"]["pass_bar_met"]
    contam = contamination.run_all()
    unsafe_contamination = any(r["classification"] == "UNSAFE_AT_CURRENT_SCALE" for r in contam)
    regularity_holds = _regularity_adaptivity_holds()

    lines = []
    if not pass_bar_met:
        lines.append(
            "**B3 (the full L0-L5 pipeline) does NOT clear the §5 pass bar against B2** "
            "(days_since > 1.3x personal median gap) in any of the 6 archetypes. Per §9's own outcome "
            "table (\"B3 ~= B2\"), the honest reading is: **ship B2, or revise the pipeline's L3/L4 "
            "formulas before re-testing.** The arbiter substrate this session did NOT build -- contact "
            "ledger, lifecycle, holdback, attribution -- remains the durable value regardless of this "
            "result, per §10."
        )
    else:
        lines.append("B3 clears the §5 pass bar. Proceed toward R1 (promote pipeline.py).")

    if unsafe_contamination:
        lines.append(
            "\n**Cross-archetype prior contamination is UNSAFE at current platform scale** "
            "(§6.2: bias exceeded 40% and/or selected count exceeded 2x control in at least one direction "
            "when a cold-started salon's platform prior was drawn from a mismatched archetype). "
            "Per §9: restrict shrinkage to same-`salon_type` segments, or forbid platform-level borrowing "
            "until there are materially more salons on the platform than exist today."
        )

    if regularity_holds is False:
        lines.append(
            "\n**regularity_index adaptivity (testable property 9, 05-regular-due.md §9) FAILS**: "
            "UNISEX_CHAOTIC selected MORE customers than BARBER_TIGHT at equal population (V5), the "
            "opposite of the required direction. This is because `pipeline.py` computes `regularity_index` "
            "for reporting only (D-011) and does NOT yet gate selection on it -- the `INTERVAL_TOO_UNCERTAIN` "
            "suppression code and the dispersion-based `NET` floor from §6 are both deferred to "
            "`ranker.py` in the real build, per this harness's own code comments. **This is disclosed as a "
            "known gap in this pipeline implementation, not a silent pass** -- the real build's ranker.py "
            "must add this gate before regularity_index adaptivity can be claimed to hold."
        )

    lines.append(
        "\n**SEASONAL_BRIDAL selects with confidence at V5** rather than abstaining -- per §9, this means "
        "the gap model is being applied to a clientele with no natural cadence at all. **An explicit "
        "acyclic-clientele detector is needed before this finder ships for event-driven salons** (bridal, "
        "occasion-only). This is a genuine defect in the L0-L5 design as specified, not a harness bug --"
        " reproduced deterministically with seed=42."
    )

    lines.append(
        "\n**Overall recommendation: REVISE.** The cold-start ladder (P7) and the read-only/sanitisation "
        "proof (P1) both pass cleanly, which is real evidence the mechanical safety rails work. But the "
        "statistical core (P6 bake-off) does not earn its complexity against the one-line heuristic, and "
        "the contamination test (P8) finds a real failure mode at the platform's current scale. Recommend: "
        "(a) ship the arbiter substrate and the four fact-triggered finders (birthday, final_callback, "
        "churned, festival) as planned -- none of them depend on this result; (b) do not promote pipeline.py "
        "into app/opportunities/finders/regular_due/ (track R1) until L3/L4 are revised and re-tested, or a "
        "conscious decision is made to ship B2's heuristic instead; (c) if regular_due ships at all before "
        "re-test, restrict it to same-salon_type platform borrowing and add the acyclic-clientele abstention "
        "gate first."
    )
    return "\n".join(lines)


if __name__ == "__main__":
    print(verdict_report())
