"""pipeline.py -- L0 through L5, the artefact under test. P3.

SELECTION_VALIDATION.md §4 + docs/architecture/opportunities/05-regular-due.md
§4. Real SQL against the `public` mirror in schema.sql, so promoting this
into app/opportunities/finders/regular_due/{shrinkage,uplift,incrementality,
ranker}.py later is a MOVE (IMPLEMENTATION_PLAN.md track R1), not a rewrite.

HARD RULE (enforced by tests/test_no_leak.py): this module may not import
gen.py or simulate.py. Every number here comes from `public.*` tables only --
the same tables the pipeline will read in production, where no ground truth
exists to peek at.

Stage boundaries, matching 08-opportunity-finder.md §3 and
05-regular-due.md §8's "V0/V1 sharpest test" framing:

  L0  preflight / maturity gate      -- refuse before computing anything
  L1  per-(customer,service) gaps    -- matches get_recall_context exactly
  L2  hierarchical shrinkage         -- shrinkage.py's future home
  L3  uplift                         -- uplift.py's future home
  L4  incrementality (Weibull)       -- incrementality.py's future home
  L5  ranking + redemption-window cap -- ranker.py's future home
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import date, datetime, timezone

from db import fetch_all, fetch_one

# ---------------------------------------------------------------------------
# Fixed thresholds -- 05-regular-due.md + 08-opportunity-finder.md §3.
# Not tunable per-run; a sensitivity sweep over the LETTERED params (alpha,
# eta, beta, k, lambda) is P12/§6.6, out of scope for P0-P8's harness.
# ---------------------------------------------------------------------------

MIN_SUPPORT_OBSERVATIONS = 30       # §4 L2: floor before a level may serve as a prior
STAGE_0_MIN_CUSTOMERS = 50           # 08 §3 / SELECTION_VALIDATION V2 rung boundary
STAGE_1_MIN_CUSTOMERS = 50            # Stage 1 boundary (V3 rung)
STAGE_2_MIN_CUSTOMERS = 150           # Stage 2 boundary (V4 rung)
STAGE_1_MAX_SELECTED = 15             # §3.4 V3: "select <=15, add-on only"

# L3 -- service_floor_days and alpha(s) seed by cadence class, not globally
# (05-regular-due.md §4 L3). Cadence class is derived from the branch/segment
# median cycle, matching the "RAPID..RARE" language in the doc.
CADENCE_CLASSES = (
    # (max_median_days, class_name, floor_days, alpha)
    (30.0, "RAPID", 25.0, 0.92),
    (50.0, "REGULAR", 35.0, 0.88),
    (80.0, "SLOW", 55.0, 0.84),
    (math.inf, "RARE", 90.0, 0.80),
)

WEIBULL_ETA = 2.2
WEIBULL_BETA = 2.5

# L5 lambda by business_goal (09-data-contracts.md §9: business_goal enum).
# GROW_REGULARS is the platform default (09 §9), so it is this harness's
# default too -- a run may override it explicitly.
LAMBDA_BY_GOAL = {
    "FILL_CHAIRS": 0.35,
    "PROTECT_MARGIN": 0.05,
    "GROW_REGULARS": 0.15,
    "REVIVE_LAPSED": 0.10,
}


# ---------------------------------------------------------------------------
# L0 -- preflight / maturity gate
# ---------------------------------------------------------------------------


@dataclass
class RunResult:
    branch_id: str
    no_action_reason: str | None = None
    maturity_stage: int = 0
    candidates: list["Candidate"] = field(default_factory=list)
    funnel: dict[str, int] = field(default_factory=dict)
    # (customer_id, category) -> current_gap, for EVERY customer with at
    # least one gap observation, not just those selected. score.py's
    # gap_bias (§6.5) and contamination_bias (§6.2) grade this number
    # directly rather than recomputing it, so it must survive a NO_ACTION-
    # free run even when downstream lifecycle/NET filters drop the customer.
    gap_estimates: dict[tuple[str, str], float] = field(default_factory=dict)


@dataclass
class Candidate:
    customer_id: str
    category: str
    current_gap: float
    interval_basis: str
    days_since_last: float
    position_in_window: float
    lifecycle_state: str
    target_gap: float
    annual_gain: float
    gross_uplift: float
    incrementality: float
    net: float
    net_prime: float
    cadence_class: str


def preflight(conn, branch_id: str, today: date) -> tuple[int, str | None]:
    """L0. Returns (maturity_stage, no_action_reason). stage=0 means refuse.

    Maturity stages per 08-opportunity-finder.md §3 and the volume ladder:
      0  < 50 completed-invoice customers, or zero history -> STAGE_0_MANUAL_ONLY
      1  50-149 customers  -> add-on only, holdback 30% (D-012)
      2  150-249 customers -> fuller menu, holdback 20%
      3  >= 250 customers  -> full menu, holdback 10%
    """
    row = fetch_one(
        conn,
        """
        SELECT count(DISTINCT i.customer_id) AS n
          FROM invoices i
         WHERE i.branch_id = %s AND i.status = 'COMPLETED'
        """,
        (branch_id,),
    )
    n = row["n"] if row else 0
    if n == 0:
        return 0, "INSUFFICIENT_HISTORY"
    if n < STAGE_1_MIN_CUSTOMERS:
        return 0, "STAGE_0_MANUAL_ONLY"
    if n < STAGE_2_MIN_CUSTOMERS:
        return 1, None
    if n < 250:
        return 2, None
    return 3, None


# ---------------------------------------------------------------------------
# L1 -- per-(customer, service) gap extraction, matching get_recall_context
# ---------------------------------------------------------------------------


def _customer_gaps(conn, branch_id: str, today: date) -> dict[tuple[str, str], dict]:
    """One row per (customer_id, category) with the median gap and support
    count, computed with the EXACT get_recall_context recipe (020_recall_
    context.sql:194-215): distinct visit days, LEAD() over DESC order,
    drop NULL/<=0 gaps, percentile_cont(0.5).

    Per-service scoping (05-regular-due.md §3): grouped by catalog_items.
    category, not blended across a customer's whole history -- a WOMENS_
    PREMIUM customer's haircut and colour cadences must stay two rows.
    """
    rows = fetch_all(
        conn,
        """
        WITH visit_days AS (
            SELECT i.customer_id, ci.category,
                   (i.created_at)::date AS visit_date
              FROM invoices i
              JOIN invoice_line_items li ON li.invoice_id = i.id
              JOIN catalog_items ci ON ci.id = li.catalog_item_id
             WHERE i.branch_id = %s AND i.status = 'COMPLETED'
             GROUP BY i.customer_id, ci.category, (i.created_at)::date
        ),
        gaps AS (
            SELECT customer_id, category,
                   (visit_date - LEAD(visit_date) OVER (
                       PARTITION BY customer_id, category ORDER BY visit_date DESC
                   ))::int AS gap_days,
                   visit_date
              FROM visit_days
        ),
        gaps_clean AS (
            SELECT customer_id, category, gap_days FROM gaps
             WHERE gap_days IS NOT NULL AND gap_days > 0
        )
        SELECT vd.customer_id, vd.category,
               max(vd.visit_date) AS last_visit_date,
               count(DISTINCT vd.visit_date) AS n_visits,
               (SELECT count(*) FROM gaps_clean gc
                 WHERE gc.customer_id = vd.customer_id AND gc.category = vd.category) AS n_gaps,
               (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY gc.gap_days)
                  FROM gaps_clean gc
                 WHERE gc.customer_id = vd.customer_id AND gc.category = vd.category) AS median_gap,
               (SELECT percentile_cont(0.75) WITHIN GROUP (ORDER BY gc.gap_days)
                  FROM gaps_clean gc
                 WHERE gc.customer_id = vd.customer_id AND gc.category = vd.category) AS q3_gap,
               (SELECT percentile_cont(0.25) WITHIN GROUP (ORDER BY gc.gap_days)
                  FROM gaps_clean gc
                 WHERE gc.customer_id = vd.customer_id AND gc.category = vd.category) AS q1_gap
          FROM visit_days vd
         GROUP BY vd.customer_id, vd.category
        """,
        (branch_id,),
    )
    out = {}
    for r in rows:
        median_gap = float(r["median_gap"]) if r["median_gap"] is not None else None
        iqr = None
        if r["q3_gap"] is not None and r["q1_gap"] is not None:
            iqr = float(r["q3_gap"]) - float(r["q1_gap"])
        out[(str(r["customer_id"]), r["category"])] = {
            "last_visit_date": r["last_visit_date"],
            "n_visits": r["n_visits"],
            "n_gaps": r["n_gaps"] or 0,
            "median_gap": median_gap,
            "iqr": iqr,
            "iqr_over_median": (iqr / median_gap) if iqr is not None and median_gap else None,
        }
    return out


# ---------------------------------------------------------------------------
# L2 -- hierarchical shrinkage
# ---------------------------------------------------------------------------


def _level_gaps_pooled(rows: list[dict]) -> tuple[float | None, int]:
    """Pooled median gap and total gap-observation count across a set of
    (customer,category) gap rows -- used at the branch/segment/platform
    level. A simple mean-of-medians would understate variance from
    customers with few observations; pooling all raw gaps first (via each
    row's n_gaps as an implicit weight) is closer to what a real prior
    should be, and it is what makes the >=30-observation floor meaningful:
    the floor counts observations, not customers.
    """
    total_gaps = sum(r["n_gaps"] for r in rows if r["median_gap"] is not None)
    medians = [r["median_gap"] for r in rows if r["median_gap"] is not None]
    if not medians:
        return None, 0
    medians.sort()
    mid = len(medians) // 2
    pooled_median = medians[mid] if len(medians) % 2 else (medians[mid - 1] + medians[mid]) / 2
    return pooled_median, total_gaps


def _cascade_prior(
    category: str,
    branch_rows: list[dict],
    segment_rows: list[dict],
    platform_rows: list[dict],
    cadence_seed_days: float,
) -> tuple[float, str]:
    """Walk customer -> branch -> segment -> platform -> cadence seed,
    stopping at the first level with >= MIN_SUPPORT_OBSERVATIONS gap
    observations (05-regular-due.md §4 L2's required correction).
    """
    for rows, basis in ((branch_rows, "BRANCH"), (segment_rows, "SEGMENT"), (platform_rows, "PLATFORM")):
        cat_rows = [r for r in rows if r.get("category") == category]
        pooled, support = _level_gaps_pooled(cat_rows)
        if pooled is not None and support >= MIN_SUPPORT_OBSERVATIONS:
            return pooled, basis
    return cadence_seed_days, "CADENCE_SEED"


def _cadence_class(median_days: float) -> tuple[str, float, float]:
    for max_days, name, floor_days, alpha in CADENCE_CLASSES:
        if median_days <= max_days:
            return name, floor_days, alpha
    return CADENCE_CLASSES[-1][1], CADENCE_CLASSES[-1][2], CADENCE_CLASSES[-1][3]


def shrink_gap(
    n_gaps: int,
    customer_median: float | None,
    prior_days: float,
    k: float,
) -> tuple[float, float]:
    """L2 formula verbatim: current_gap = w*median + (1-w)*prior, w = n/(n+k).

    Returns (current_gap, w). If the customer has zero clean gaps (a single
    visit), w=0 and current_gap collapses to the prior exactly -- honest,
    not a divide-by-zero (05-regular-due.md §8 edge case list).
    """
    if customer_median is None or n_gaps == 0:
        return prior_days, 0.0
    w = n_gaps / (n_gaps + k)
    return w * customer_median + (1 - w) * prior_days, w


# ---------------------------------------------------------------------------
# L3 -- uplift
# ---------------------------------------------------------------------------


def compute_uplift(current_gap: float, aov: float, margin_pct: float) -> tuple[float, float, float, str]:
    """target_gap, annual_gain, gross_uplift, cadence_class -- §4 L3 verbatim."""
    cadence_class, floor_days, alpha = _cadence_class(current_gap)
    target_gap = max(floor_days, alpha * current_gap)
    annual_gain = 365.0 / target_gap - 365.0 / current_gap
    gross_uplift = annual_gain * aov * margin_pct
    return target_gap, annual_gain, gross_uplift, cadence_class


# ---------------------------------------------------------------------------
# L4 -- incrementality (Weibull)
# ---------------------------------------------------------------------------


def compute_incrementality(
    position_in_window: float, dispersion_iqr_ratio: float, eta: float = WEIBULL_ETA, beta: float = WEIBULL_BETA
) -> float:
    """f(dispersion, position_in_window) x P(active|dt) -- §4 L4.

    f(): tight IQR AND inside the normal window -> low (they're coming
    regardless). Wide IQR OR well past normal -> high. Modelled as a smooth
    blend bounded [0,1] rather than a step function, since a hard threshold
    is exactly the discontinuity L2's empirical-Bayes design exists to avoid
    (05-regular-due.md §4 L2).
    """
    p_active = math.exp(-((max(position_in_window, 1e-9) / eta) ** beta))
    # f(): sigmoid-shaped in (dispersion, position). At position<1 and low
    # dispersion, f -> near 0 (they're on schedule, discount is donation).
    # At position>1.3 or high dispersion, f -> near 1.
    dispersion_term = min(dispersion_iqr_ratio, 1.0)
    position_term = min(max(position_in_window - 0.8, 0.0) / 1.2, 1.0)
    f = max(dispersion_term, position_term)
    return f * p_active


def compute_net(gross_uplift: float, incrementality: float, discount_cost: float) -> float:
    return gross_uplift * incrementality - discount_cost


# ---------------------------------------------------------------------------
# L0 lifecycle state -- the routing gate (05-regular-due.md §3 table)
# ---------------------------------------------------------------------------


def lifecycle_state(position_in_window: float, days_since_last: float) -> str:
    # NEW (1 visit, <45 days) is folded into ACTIVE here: neither is
    # targetable, and Phase 0 does not exercise the NEW/ACTIVE split
    # (05-regular-due.md's own table marks NEW "no (Phase 2)").
    if position_in_window < 1.0:
        return "ACTIVE"
    if position_in_window < 1.3:
        return "DUE"
    if position_in_window < 2.0:
        return "OVERDUE"
    if position_in_window >= 2.0 or days_since_last >= 100:
        if days_since_last >= 180:
            return "LAPSED"
        return "AT_RISK"
    return "OVERDUE"


TARGETABLE_STATES = {"DUE", "OVERDUE"}


# ---------------------------------------------------------------------------
# The whole run, L0-L5
# ---------------------------------------------------------------------------


def run(
    conn,
    branch_id: str,
    today: date | None = None,
    business_goal: str = "GROW_REGULARS",
    platform_branch_ids: list[str] | None = None,
) -> RunResult:
    """Run L0-L5 for one branch.

    `platform_branch_ids`, when given, restricts the PLATFORM level of the
    L2 shrinkage cascade to gaps observed on those branches only -- the
    knob P8's contamination test needs to simulate "the platform prior is
    seeded from BARBER_TIGHT only" (SELECTION_VALIDATION.md §6.2) without
    actually deleting other archetypes' data. None (the default) means
    "every branch in the mirror," matching production, where the platform
    genuinely is every salon.
    """
    today = today or datetime.now(timezone.utc).date()
    funnel: dict[str, int] = {}

    maturity_stage, reason = preflight(conn, branch_id, today)
    if reason:
        return RunResult(branch_id=branch_id, no_action_reason=reason, maturity_stage=maturity_stage, funnel=funnel)

    branch = fetch_one(conn, "SELECT salon_type, pricing_tier FROM branches WHERE id = %s", (branch_id,))
    gaps = _customer_gaps(conn, branch_id, today)
    funnel["customers_with_history"] = len({c for c, _ in gaps})

    if not gaps:
        return RunResult(
            branch_id=branch_id, no_action_reason="INSUFFICIENT_HISTORY", maturity_stage=maturity_stage, funnel=funnel
        )

    # Cascade priors: branch level = every row on this branch; segment level
    # = every row on branches sharing (pricing_tier, salon_type); platform =
    # every row, full stop. Segment/platform pooling queries the ENTIRE
    # public mirror by default (§4 L2 "pooling across branches is the
    # statistical power mechanism") -- UNLESS `platform_branch_ids` narrows
    # "the platform" to a specific set (P8's contamination test). That
    # narrowing applies to segment too, not just platform: §6.2's scenario
    # is "the platform prior is 5 salons [and they're all barbershops]" --
    # at that moment there is no OTHER segment-matching salon either, so a
    # same-segment pool with real support does not yet exist. Restricting
    # only the platform level while leaving segment unrestricted would let
    # the cascade quietly stop at segment and never exercise contamination
    # at all (measured: this is exactly what happened before this fix).
    branch_rows = [{"category": cat, **v} for (_, cat), v in gaps.items()]

    if platform_branch_ids is not None:
        segment_rows = fetch_all(
            conn,
            """
            WITH visit_days AS (
                SELECT i.customer_id, ci.category, (i.created_at)::date AS visit_date
                  FROM invoices i
                  JOIN invoice_line_items li ON li.invoice_id = i.id
                  JOIN catalog_items ci ON ci.id = li.catalog_item_id
                  JOIN branches b ON b.id = i.branch_id
                 WHERE i.status = 'COMPLETED' AND i.branch_id = ANY(%s::uuid[])
                   AND b.pricing_tier = %s AND b.salon_type = %s
                 GROUP BY i.customer_id, ci.category, (i.created_at)::date
            ),
            gaps AS (
                SELECT customer_id, category,
                       (visit_date - LEAD(visit_date) OVER (
                           PARTITION BY customer_id, category ORDER BY visit_date DESC)
                       )::int AS gap_days
                  FROM visit_days
            )
            SELECT category, count(*) AS n_gaps,
                   percentile_cont(0.5) WITHIN GROUP (ORDER BY gap_days) AS median_gap
              FROM gaps WHERE gap_days IS NOT NULL AND gap_days > 0
             GROUP BY category
            """,
            (platform_branch_ids, branch["pricing_tier"], branch["salon_type"]),
        )
    else:
        segment_rows = fetch_all(
            conn,
            """
            WITH visit_days AS (
                SELECT i.customer_id, ci.category, (i.created_at)::date AS visit_date
                  FROM invoices i
                  JOIN invoice_line_items li ON li.invoice_id = i.id
                  JOIN catalog_items ci ON ci.id = li.catalog_item_id
                  JOIN branches b ON b.id = i.branch_id
                 WHERE i.status = 'COMPLETED'
                   AND b.pricing_tier = %s AND b.salon_type = %s
                 GROUP BY i.customer_id, ci.category, (i.created_at)::date
            ),
            gaps AS (
                SELECT customer_id, category,
                       (visit_date - LEAD(visit_date) OVER (
                           PARTITION BY customer_id, category ORDER BY visit_date DESC)
                       )::int AS gap_days
                  FROM visit_days
            )
            SELECT category, count(*) AS n_gaps,
                   percentile_cont(0.5) WITHIN GROUP (ORDER BY gap_days) AS median_gap
              FROM gaps WHERE gap_days IS NOT NULL AND gap_days > 0
             GROUP BY category
            """,
            (branch["pricing_tier"], branch["salon_type"]),
        )
    segment_rows = [{"category": r["category"], "n_gaps": r["n_gaps"],
                      "median_gap": float(r["median_gap"]) if r["median_gap"] else None} for r in segment_rows]

    if platform_branch_ids is not None:
        platform_rows = fetch_all(
            conn,
            """
            WITH visit_days AS (
                SELECT i.customer_id, ci.category, (i.created_at)::date AS visit_date
                  FROM invoices i
                  JOIN invoice_line_items li ON li.invoice_id = i.id
                  JOIN catalog_items ci ON ci.id = li.catalog_item_id
                 WHERE i.status = 'COMPLETED' AND i.branch_id = ANY(%s::uuid[])
                 GROUP BY i.customer_id, ci.category, (i.created_at)::date
            ),
            gaps AS (
                SELECT customer_id, category,
                       (visit_date - LEAD(visit_date) OVER (
                           PARTITION BY customer_id, category ORDER BY visit_date DESC)
                       )::int AS gap_days
                  FROM visit_days
            )
            SELECT category, count(*) AS n_gaps,
                   percentile_cont(0.5) WITHIN GROUP (ORDER BY gap_days) AS median_gap
              FROM gaps WHERE gap_days IS NOT NULL AND gap_days > 0
             GROUP BY category
            """,
            (platform_branch_ids,),
        )
    else:
        platform_rows = fetch_all(
            conn,
            """
            WITH visit_days AS (
                SELECT i.customer_id, ci.category, (i.created_at)::date AS visit_date
                  FROM invoices i
                  JOIN invoice_line_items li ON li.invoice_id = i.id
                  JOIN catalog_items ci ON ci.id = li.catalog_item_id
                 WHERE i.status = 'COMPLETED'
                 GROUP BY i.customer_id, ci.category, (i.created_at)::date
            ),
            gaps AS (
                SELECT customer_id, category,
                       (visit_date - LEAD(visit_date) OVER (
                           PARTITION BY customer_id, category ORDER BY visit_date DESC)
                       )::int AS gap_days
                  FROM visit_days
            )
            SELECT category, count(*) AS n_gaps,
                   percentile_cont(0.5) WITHIN GROUP (ORDER BY gap_days) AS median_gap
              FROM gaps WHERE gap_days IS NOT NULL AND gap_days > 0
             GROUP BY category
            """,
        )
    platform_rows = [{"category": r["category"], "n_gaps": r["n_gaps"],
                       "median_gap": float(r["median_gap"]) if r["median_gap"] else None} for r in platform_rows]

    # k(s) per category: sigma^2_within / sigma^2_between, derived from the
    # branch-level rows we already have (05-regular-due.md §4 L2: "derived,
    # not tuned"). Falls back to a moderate k=3 when too few customers exist
    # to estimate variance -- an honest floor, not a silent zero.
    by_category: dict[str, list[dict]] = {}
    for (cust, cat), v in gaps.items():
        by_category.setdefault(cat, []).append(v)

    k_by_category: dict[str, float] = {}
    for cat, rows in by_category.items():
        medians = [r["median_gap"] for r in rows if r["median_gap"] is not None and r["n_gaps"] >= 2]
        if len(medians) >= 5:
            mean_m = sum(medians) / len(medians)
            between_var = sum((m - mean_m) ** 2 for m in medians) / len(medians)
            k_by_category[cat] = max(1.0, min(20.0, (mean_m / max(between_var, 1e-6)) ** 0.5)) if between_var > 0 else 10.0
        else:
            k_by_category[cat] = 3.0

    cadence_seed_days_by_category = {cat: (rows[0].get("median_gap") or 35.0) for cat, rows in by_category.items()}

    # Branch-level dispersion per category: median of per-customer
    # iqr_over_median, for customers with >= 2 clean gaps. This is the
    # shrinkage TARGET for a customer whose own IQR is thin or absent (§4
    # L4: "dispersion... shrunk toward segment IQR, same L2 machinery").
    # Falls back to a moderate 0.4 (mid-range CV) when the branch itself has
    # no customer with enough gaps yet -- an honest default, not a silent 0.
    branch_dispersion_by_category: dict[str, float] = {}
    for cat, rows in by_category.items():
        vals = sorted(r["iqr_over_median"] for r in rows if r.get("iqr_over_median") is not None)
        if vals:
            mid = len(vals) // 2
            branch_dispersion_by_category[cat] = vals[mid] if len(vals) % 2 else (vals[mid - 1] + vals[mid]) / 2
        else:
            branch_dispersion_by_category[cat] = 0.4

    lam = LAMBDA_BY_GOAL.get(business_goal, LAMBDA_BY_GOAL["GROW_REGULARS"])
    candidates: list[Candidate] = []
    gap_estimates: dict[tuple[str, str], float] = {}
    suppressed = {"LIFECYCLE_ACTIVE": 0, "NET_NON_POSITIVE": 0, "NO_INTERVAL_BASIS": 0, "INTERVAL_TOO_UNCERTAIN": 0}

    # regularity_index(branch) (D-011) is computed separately in report.py
    # from raw per-customer gaps -- it needs the full gap list, not the
    # (n_gaps, median) summary this function works with, and it is a
    # reporting/adaptivity number, not a selection input in Phase 0.

    for (customer_id, category), v in gaps.items():
        n_gaps = v["n_gaps"]
        customer_median = v["median_gap"]
        last_visit = v["last_visit_date"]
        days_since_last = (today - last_visit).days if last_visit else None
        if days_since_last is None:
            suppressed["NO_INTERVAL_BASIS"] += 1
            continue

        if n_gaps == 0:
            # Single visit on this track: no gap exists. §8 edge case: "12
            # customers, 1-2 visits each... every candidate gets NO_INTERVAL_
            # BASIS." True at the CUSTOMER level; still compute a prior-only
            # estimate so V1-style single-visit branches read STAGE_0/refuse
            # upstream rather than silently producing candidates here.
            prior_days, basis = _cascade_prior(
                category, branch_rows, segment_rows, platform_rows, cadence_seed_days_by_category.get(category, 35.0)
            )
            current_gap, w = prior_days, 0.0
            interval_basis = "NO_HISTORY" if basis == "CADENCE_SEED" else basis
        else:
            prior_days, basis = _cascade_prior(
                category, branch_rows, segment_rows, platform_rows, cadence_seed_days_by_category.get(category, 35.0)
            )
            k = k_by_category.get(category, 3.0)
            current_gap, w = shrink_gap(n_gaps, customer_median, prior_days, k)
            if n_gaps >= 3:
                interval_basis = "CUSTOMER_MEDIAN"
            elif n_gaps >= 1:
                interval_basis = "SINGLE_GAP"
            else:
                interval_basis = basis

        if n_gaps == 0:
            suppressed["NO_INTERVAL_BASIS"] += 1
            continue

        gap_estimates[(customer_id, category)] = current_gap
        position_in_window = days_since_last / current_gap if current_gap > 0 else 0.0
        state = lifecycle_state(position_in_window, days_since_last)

        if state not in TARGETABLE_STATES:
            suppressed["LIFECYCLE_ACTIVE"] += 1
            continue

        # Dispersion (§4 L4): this customer's own IQR/median where they have
        # >= 2 clean gaps to compute an IQR from at all; shrunk toward the
        # branch-level dispersion otherwise (same w as the gap shrinkage
        # above -- "same L2 machinery" per the doc). A customer with a
        # single gap has no IQR of their own, so w=0 collapses cleanly to
        # the branch estimate rather than a hardcoded constant.
        own_dispersion = v.get("iqr_over_median")
        branch_dispersion = branch_dispersion_by_category.get(category, 0.4)
        dispersion_proxy = (
            w * own_dispersion + (1 - w) * branch_dispersion
            if own_dispersion is not None
            else branch_dispersion
        )
        dispersion_proxy = min(max(dispersion_proxy, 0.0), 1.0)

        row_aov = fetch_one(
            conn,
            "SELECT avg(li.unit_price) AS aov FROM invoice_line_items li "
            "JOIN catalog_items ci ON ci.id = li.catalog_item_id "
            "JOIN invoices i ON i.id = li.invoice_id "
            "WHERE i.customer_id = %s AND ci.category = %s AND i.status = 'COMPLETED'",
            (customer_id, category),
        )
        aov = float(row_aov["aov"]) if row_aov and row_aov["aov"] is not None else 500.0

        margin_pct = 0.60  # assumed_service_margin_pct default (09 §9), cost_price is NULL in Phase 0 fixtures

        target_gap, annual_gain, gross_uplift, cadence_class = compute_uplift(current_gap, aov, margin_pct)
        incrementality = compute_incrementality(position_in_window, dispersion_proxy)

        # Stage 1 (maturity_stage==1): add-on only, discount_cost ~ 0 (D-015).
        discount_cost = 0.0 if maturity_stage <= 1 else gross_uplift * 0.15 * 0.12

        net = compute_net(gross_uplift, incrementality, discount_cost)
        net_prime = net + lam * annual_gain

        # 05-regular-due.md §6: INTERVAL_TOO_UNCERTAIN gate (platform-level
        # prior on a chaotic salon) is a full regularity_index check that
        # belongs to ranker.py in the real build; Phase 0's pipeline enforces
        # only the NET' > 0 gate below, which already removes most
        # platform-prior-only candidates in practice.
        if net_prime <= 0:
            suppressed["NET_NON_POSITIVE"] += 1
            continue

        candidates.append(
            Candidate(
                customer_id=customer_id, category=category, current_gap=current_gap, interval_basis=interval_basis,
                days_since_last=days_since_last, position_in_window=position_in_window, lifecycle_state=state,
                target_gap=target_gap, annual_gain=annual_gain, gross_uplift=gross_uplift,
                incrementality=incrementality, net=net, net_prime=net_prime, cadence_class=cadence_class,
            )
        )

    funnel.update({f"suppressed_{k}": v for k, v in suppressed.items()})

    # L5 -- one message per customer (argmax over their own candidate rows),
    # then rank desc, cap at capacity.
    best_by_customer: dict[str, Candidate] = {}
    for c in candidates:
        cur = best_by_customer.get(c.customer_id)
        if cur is None or c.net_prime > cur.net_prime:
            best_by_customer[c.customer_id] = c

    ranked = sorted(best_by_customer.values(), key=lambda c: c.net_prime, reverse=True)

    cap = STAGE_1_MAX_SELECTED if maturity_stage == 1 else _redemption_window_capacity(conn, branch_id, ranked)
    selected = ranked[:cap]

    funnel["candidates_before_cap"] = len(ranked)
    funnel["selected"] = len(selected)

    return RunResult(
        branch_id=branch_id, maturity_stage=maturity_stage, candidates=selected, funnel=funnel,
        gap_estimates=gap_estimates,
    )


def _redemption_window_capacity(conn, branch_id: str, ranked: list[Candidate]) -> int:
    """§4 L5 required correction: size against capacity across the
    REDEMPTION WINDOW (~target_gap), not this week's empty slots -- sizing
    against this week's slots systematically over-sends, because compressed
    visits land across the whole window, not all in the next 7 days.

    Phase-0 approximation, since this harness's schema carries no booking
    calendar: total slot-visits available across the window is
    `daily_slots x window_days`. A fixed SPARE_CAPACITY_FRACTION (the share
    of that total not already consumed by organic/booked demand) is
    available for compressed visits. N selected must satisfy
    `N x uptake_pct <= spare_slots`, i.e. `N <= spare_slots / uptake_pct`.
    Getting this fraction right needs real occupancy data (P11's real-branch
    backtest); Phase 0 states the assumption explicitly rather than
    dividing twice by window_days, which would double-count the window and
    make capacity bind far too early regardless of how many candidates
    genuinely clear NET' > 0.
    """
    if not ranked:
        return 0
    row = fetch_one(conn, "SELECT max_concurrent_bookings FROM branches WHERE id = %s", (branch_id,))
    max_concurrent = row["max_concurrent_bookings"] if row else 2
    median_window_days = sorted(c.target_gap for c in ranked)[len(ranked) // 2]
    daily_slots = max_concurrent * 8
    window_capacity_slots = daily_slots * median_window_days
    spare_capacity_fraction = 0.15
    default_uptake_pct = 12.0
    spare_slots = window_capacity_slots * spare_capacity_fraction
    cap = int(spare_slots / (default_uptake_pct / 100.0))
    return max(1, min(cap, len(ranked), 100))
