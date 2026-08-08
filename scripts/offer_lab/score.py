"""score.py -- precision / waste / harm / calibration / stability / concentration. P5.

SELECTION_VALIDATION.md §5-§6. Reads ground truth from offer_lab.* tables
directly via SQL -- this is the ONE module in the harness that is allowed
to, because it is the scorer, not the artefact under test. pipeline.py and
baselines.py never call anything here; score.py calls THEM (by taking their
output list of customer_ids) and separately reads truth to grade it.

Two-tier framing carried verbatim from §0/§3's "strong vs comparative"
split -- every docstring below says which tier its number belongs to.
"""
from __future__ import annotations

from datetime import date

from db import fetch_all, fetch_one

# ---------------------------------------------------------------------------
# Tier 2 -- response-class metrics (comparative only; §0's Tier framing)
# ---------------------------------------------------------------------------


def _response_classes(conn, customer_ids: list[str]) -> dict[str, str]:
    if not customer_ids:
        return {}
    rows = fetch_all(
        conn,
        "SELECT customer_id, response_class FROM offer_lab.customer_latent WHERE customer_id = ANY(%s::uuid[])",
        (customer_ids,),
    )
    return {str(r["customer_id"]): r["response_class"] for r in rows}


def precision(conn, selected: list[str]) -> float | None:
    """Tier 2. Of N selected, how many are OFFER_MOVED -- the only class
    where messaging creates value (SELECTION_VALIDATION.md §3.3). None if
    nothing was selected (undefined, not zero -- zero would misreport a
    correct abstention as a failed precision test).
    """
    if not selected:
        return None
    classes = _response_classes(conn, selected)
    moved = sum(1 for c in classes.values() if c == "OFFER_MOVED")
    return moved / len(selected)


def waste_rate(conn, selected: list[str]) -> float | None:
    """Tier 2. Fraction of selected who are ALWAYS_COMES -- margin donated
    to people who would have visited regardless of the message."""
    if not selected:
        return None
    classes = _response_classes(conn, selected)
    always = sum(1 for c in classes.values() if c == "ALWAYS_COMES")
    return always / len(selected)


def harm_rate(conn, selected: list[str]) -> float | None:
    """Tier 2. Fraction of selected who are ANNOYED -- active destruction:
    elevated churn hazard plus an opt-out risk (§3.3)."""
    if not selected:
        return None
    classes = _response_classes(conn, selected)
    annoyed = sum(1 for c in classes.values() if c == "ANNOYED")
    return annoyed / len(selected)


# ---------------------------------------------------------------------------
# Tier 1 -- calibration (strong; depends only on WHEN people visit)
# ---------------------------------------------------------------------------


def gap_bias(conn, dataset_id: str, estimates: dict[tuple[str, str], float]) -> float | None:
    """Tier 1. signed median (predicted - actual) / predicted, per §6.5.

    `estimates` is {(customer_id, category): current_gap} from pipeline.py's
    internal state -- callers must thread this out of pipeline.run() rather
    than recomputing it, since the whole point is grading the SAME number
    the pipeline used for selection, not a freshly recomputed one.

    Ground truth (`true_cycle_days`) comes from offer_lab.customer_service_
    latent, written by gen.py and never read by pipeline.py.
    """
    if not estimates:
        return None
    rows = fetch_all(
        conn,
        """
        SELECT csl.customer_id, csl.category, csl.true_cycle_days
          FROM offer_lab.customer_service_latent csl
          JOIN offer_lab.dataset_manifest dm ON dm.branch_id = (
              SELECT branch_id FROM customers WHERE id = csl.customer_id
          )
         WHERE dm.dataset_id = %s
        """,
        (dataset_id,),
    )
    truth = {(str(r["customer_id"]), r["category"]): float(r["true_cycle_days"]) for r in rows}
    signed = []
    for key, predicted in estimates.items():
        actual = truth.get(key)
        if actual is None or predicted == 0:
            continue
        signed.append((predicted - actual) / predicted)
    if not signed:
        return None
    signed.sort()
    mid = len(signed) // 2
    return signed[mid] if len(signed) % 2 else (signed[mid - 1] + signed[mid]) / 2


def non_degeneracy(n_selected: int, n_eligible: int) -> float | None:
    """Tier 1. selected / eligible. §6.5 pass band: 5%-40%."""
    if n_eligible == 0:
        return None
    return n_selected / n_eligible


# ---------------------------------------------------------------------------
# Longitudinal (P9 scope, provided here since it's a pure function of two
# selection sets and needs no new ground truth read)
# ---------------------------------------------------------------------------


def jaccard(set_a: list[str], set_b: list[str]) -> float:
    """Tier 1. Week-over-week selection stability. §6.3: pass >= 0.50."""
    a, b = set(set_a), set(set_b)
    if not a and not b:
        return 1.0
    union = a | b
    if not union:
        return 1.0
    return len(a & b) / len(union)


def contact_concentration(sends_per_customer: dict[str, int]) -> dict:
    """Tier 1. §6.3: no customer > 8 messages over 26 weeks, p95 <= 5."""
    if not sends_per_customer:
        return {"max": 0, "p95": 0.0}
    counts = sorted(sends_per_customer.values())
    p95_idx = min(int(len(counts) * 0.95), len(counts) - 1)
    return {"max": counts[-1], "p95": float(counts[p95_idx])}


# ---------------------------------------------------------------------------
# Contamination (P8 scope) -- bias comparing a mis-primed vs correctly-primed run
# ---------------------------------------------------------------------------


def contamination_bias(mis_primed_gaps: dict, control_gaps: dict) -> float | None:
    """§6.2. Signed relative difference in mean estimated current_gap
    between a cold-started salon whose platform prior came from the WRONG
    archetype, and a correctly-primed control. Both dicts are
    {(customer_id, category): current_gap} from two separate pipeline.run()
    calls against two differently-seeded platform pools.
    """
    common_keys = set(mis_primed_gaps) & set(control_gaps)
    if not common_keys:
        return None
    diffs = [(mis_primed_gaps[k] - control_gaps[k]) / control_gaps[k] for k in common_keys if control_gaps[k] != 0]
    if not diffs:
        return None
    return sum(diffs) / len(diffs)
