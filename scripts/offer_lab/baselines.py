"""baselines.py -- B0, B1, B2. P4. SELECTION_VALIDATION.md §5.

The single most valuable test in the whole harness is whether pipeline.py
(B3) beats these. Same import ban as pipeline.py (tests/test_no_leak.py):
these must be exactly as blind to ground truth as the artefact they compete
against, or the bake-off (P6) is rigged in B3's favour without anyone
noticing.

Each function returns a list of customer_ids "selected" -- the same shape
score.py needs regardless of which selector produced it, so P6 can score
all four uniformly.
"""
from __future__ import annotations

import random
from datetime import date

from db import fetch_all, fetch_one

DEFAULT_CAP = 40  # rulebook.max_recipients_per_run default (09 §9)


def b0_random(conn, branch_id: str, today: date, cap: int = DEFAULT_CAP, seed: int = 0) -> list[str]:
    """B0 -- random N customers. The floor: any real selector must beat this."""
    rows = fetch_all(
        conn,
        "SELECT DISTINCT customer_id FROM invoices WHERE branch_id = %s AND status = 'COMPLETED'",
        (branch_id,),
    )
    ids = [str(r["customer_id"]) for r in rows]
    rng = random.Random(seed)
    rng.shuffle(ids)
    return ids[:cap]


def b1_top_days_since_last(conn, branch_id: str, today: date, cap: int = DEFAULT_CAP) -> list[str]:
    """B1 -- top N by days-since-last-visit. One query, no personalisation."""
    rows = fetch_all(
        conn,
        """
        SELECT customer_id, max((created_at)::date) AS last_visit
          FROM invoices
         WHERE branch_id = %s AND status = 'COMPLETED'
         GROUP BY customer_id
         ORDER BY last_visit ASC
         LIMIT %s
        """,
        (branch_id, cap),
    )
    return [str(r["customer_id"]) for r in rows]


def b2_personal_median_ratio(
    conn, branch_id: str, today: date, cap: int = DEFAULT_CAP, ratio: float = 1.3
) -> list[str]:
    """B2 -- days_since > 1.3 x personal median gap, cap N.

    "Personal median gap" here is the customer's OWN median across all their
    visits at this branch, blended across service categories -- unlike
    pipeline.py, B2 deliberately does NOT do per-service scoping. That
    absence is the point: it's the one-line heuristic §0 asks whether the
    twelve-layer pipeline actually beats. A customer with <2 visits has no
    median and cannot be evaluated by B2 at all -- it has no fallback prior,
    which is exactly why P6 predicts B3 wins THIN_NEW (§5: "B2 has no
    median to work with").
    """
    rows = fetch_all(
        conn,
        """
        WITH visit_days AS (
            SELECT customer_id, (created_at)::date AS visit_date
              FROM invoices
             WHERE branch_id = %s AND status = 'COMPLETED'
             GROUP BY customer_id, (created_at)::date
        ),
        gaps AS (
            SELECT customer_id,
                   (visit_date - LEAD(visit_date) OVER (
                       PARTITION BY customer_id ORDER BY visit_date DESC))::int AS gap_days
              FROM visit_days
        ),
        gaps_clean AS (
            SELECT customer_id, gap_days FROM gaps WHERE gap_days IS NOT NULL AND gap_days > 0
        ),
        per_customer AS (
            SELECT vd.customer_id,
                   max(vd.visit_date) AS last_visit,
                   percentile_cont(0.5) WITHIN GROUP (ORDER BY gc.gap_days) AS median_gap,
                   count(gc.gap_days) AS n_gaps
              FROM visit_days vd
              LEFT JOIN gaps_clean gc ON gc.customer_id = vd.customer_id
             GROUP BY vd.customer_id
        )
        SELECT customer_id, last_visit, median_gap
          FROM per_customer
         WHERE n_gaps >= 1 AND median_gap IS NOT NULL AND median_gap > 0
        """,
        (branch_id,),
    )
    scored = []
    for r in rows:
        days_since = (today - r["last_visit"]).days
        median_gap = float(r["median_gap"])
        if days_since > ratio * median_gap:
            excess = days_since / median_gap
            scored.append((excess, str(r["customer_id"])))
    scored.sort(reverse=True)
    return [cid for _, cid in scored[:cap]]
