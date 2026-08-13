"""The salary/commission what-if — doc 07 §6, the highest-stakes output in the system.

Reference: docs/architecture/07-analyst-agent.md §6; 00-principles.md R1.

`calculate_commissions` (`app/tools/commission.py:10`) already computes the
**recorded** model: one flat rate or the catalog's stored percentage, over a
whole month. This module is the **what-if** extension R1 asks for — "search
before you create... a what-if salary calculation extends [it]; it does not
duplicate it" — by generalising to the plan schema's arbitrary rule list
(flat base + N per-group rates/percentages) over an arbitrary period, with
every step's derivation kept instead of only the total.

It does NOT import `app/tools/commission.py`: `services/` may not import
`tools/` (doc 10 §3's layer contract — that direction would make business
logic depend on ADK-facing code). The relationship is by design intent, not
a Python import; both stay independently testable.

Non-negotiables from doc 07 §6, all enforced here:
  - Arithmetic runs in `aggregate.py`'s closed op set, never here as ad-hoc
    Python `+`/`*` on raw values — every rule dispatches through it.
  - Every input row that fed a rule stays traceable (07 §6: "an owner asking
    'which 14 haircuts?' gets the list") — `matched_rows` isn't just a count,
    the `compute_rules` result also carries which rows matched.
  - Decimal only (inherited from aggregate.py's Decimal-only contract).
"""
from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Optional

from .aggregate import flat, per_item_rate, percent_of_value
from .money import ComputeError, ComputeResult, to_decimal

# The rule-kind vocabulary doc 07 §2's plan schema example uses verbatim:
#   {"kind": "flat_base", "amount": 2000}
#   {"kind": "per_item", "group": "haircut", "amount": 20}
#   {"kind": "percent_of_value", "group": "facial", "percent": 50}
# A plan referencing any OTHER kind is rejected by plan.py's validator
# (A3) before it ever reaches here; this module's own ComputeError is the
# second, independent gate (defence in depth — this module has no way to
# know whether the caller ran that validator).
RULE_KIND_FLAT_BASE = "flat_base"
RULE_KIND_PER_ITEM = "per_item"
RULE_KIND_PERCENT_OF_VALUE = "percent_of_value"

SUPPORTED_RULE_KINDS = (RULE_KIND_FLAT_BASE, RULE_KIND_PER_ITEM, RULE_KIND_PERCENT_OF_VALUE)


@dataclass(frozen=True)
class RuleStep:
    """One rule's contribution, paired with the ComputeResult that produced it.

    `matched_row_indices` lets a caller resolve "which 14 haircuts" back to
    the original row list without this module needing to know what a row
    means beyond its group/quantity/value keys.
    """

    kind: str
    label: str
    result: ComputeResult
    matched_row_indices: list[int]


@dataclass(frozen=True)
class CommissionWhatIf:
    """The whole derivation: every rule's step plus the summed total.

    `total` is `None` only if every step's own value was `None` — which
    aggregate.py's operations never actually return except `ratio`/`avg` on
    empty input, neither of which this module calls. Kept Optional anyway so
    a future rule kind that CAN produce `None` fails typed, not with a
    silent wrong total.
    """

    steps: list[RuleStep]
    total: Optional[Decimal]


def _group_key_default(row: dict) -> Any:
    return row.get("group")


def _original_index(row: dict, fallback: int) -> int:
    """The row's position in the caller's ORIGINAL (untagged) row list, if the caller recorded
    one (`tools/salary.py::_tag_rows` stamps `_row_index` for exactly this). `rows` here is
    routinely a filtered/reordered/duplicated view of what the caller actually has — one row
    matching two groups is emitted twice, a non-matching row is dropped entirely — so this
    function's own `enumerate(rows)` position is only ever correct by coincidence. Falls back
    to that position for any caller/fixture that predates this field, which is no worse than
    the behaviour before this existed."""
    return row.get("_row_index", fallback)


def compute_rules(
    rows: list[dict],
    rules: list[dict],
    *,
    group_key: str = "group",
    quantity_key: str = "quantity",
    value_key: str = "revenue",
) -> CommissionWhatIf:
    """Run every rule against `rows`, in order, and sum the results.

    `rows` are already tagged with `group_key` by the caller — plan.py's
    service-group matching (A3) decides which catalog items count as
    "haircut" vs "facial"; this function only reads that tag, never infers
    it (07 §5: group membership is stated in the narration, not silently
    assumed by compute).

    Each rule dict has the doc 07 §2 shape: `{"kind": ..., ...}`. An unknown
    kind is a typed ComputeError naming the supported set (07 §8) — this
    function never skips a rule it doesn't understand.
    """
    steps: list[RuleStep] = []
    for rule in rules:
        kind = rule.get("kind")
        if kind == RULE_KIND_FLAT_BASE:
            amount = rule["amount"]
            result = flat(amount)
            steps.append(RuleStep(kind=kind, label="Base", result=result, matched_row_indices=[]))

        elif kind == RULE_KIND_PER_ITEM:
            group, amount = rule["group"], rule["amount"]
            result = per_item_rate(rows, group, amount, group_key=group_key, quantity_key=quantity_key)
            # Normalized independently of per_item_rate's own comparison above — this one does
            # its own `==` check against the row tag, so it needs the same case/whitespace
            # normalization or it silently reports zero matched rows even when the value came
            # out non-zero. `label` keeps the rule's ORIGINAL casing (nicer in the card); only
            # the value used for matching is normalized. Indices trace back to the CALLER's
            # original row list via `_row_index`, not this list's own position (see
            # `_original_index`) — this list is routinely filtered/reordered relative to it.
            needle = str(group or "").strip().lower()
            matched = [
                _original_index(r, i) for i, r in enumerate(rows) if _group_key_default(r) == needle
            ]
            steps.append(RuleStep(kind=kind, label=group, result=result, matched_row_indices=matched))

        elif kind == RULE_KIND_PERCENT_OF_VALUE:
            group, percent = rule["group"], rule["percent"]
            result = percent_of_value(rows, group, percent, group_key=group_key, value_key=value_key)
            needle = str(group or "").strip().lower()
            matched = [
                _original_index(r, i) for i, r in enumerate(rows) if _group_key_default(r) == needle
            ]
            steps.append(RuleStep(kind=kind, label=group, result=result, matched_row_indices=matched))

        else:
            raise ComputeError(
                f"Unsupported rule kind {kind!r} in commission what-if. "
                f"Supported: {SUPPORTED_RULE_KINDS}"
            )

    total = Decimal(0)
    any_value = False
    for step in steps:
        if step.result.value is not None:
            total += step.result.value
            any_value = True

    return CommissionWhatIf(steps=steps, total=total if any_value else None)
