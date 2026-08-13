"""The closed operation set — doc 07 §4's table, verbatim. Nothing else exists.

Reference: docs/architecture/07-analyst-agent.md §4, §8, §9.

Every function takes plain data (rows as `list[dict]`, or bare numeric
values) and returns a `ComputeResult`. No ADK, no asyncpg — this module is
pure Python, which is what makes it unit-testable with no LLM and no HTTP
(doc 10 §3's layer contract for `services/`).

`OPERATIONS` is the closed set itself: a rule naming any kind not in this
dict is a typed `ComputeError`, never an improvisation (doc 07 §8: "compute
gets an unimplemented rule kind -> Typed error naming supported kinds").
`commission_calc.py` is the only caller that dispatches through it; the
individual functions below are also exported directly for callers (tests,
or a future op) that already know which one they want.
"""
from __future__ import annotations

from decimal import Decimal
from typing import Callable, Optional

from .money import ComputeError, ComputeResult, Numeric, to_decimal

# Default keys read off each row dict. Callers whose rows use different key
# names pass `group_key=`/`value_key=`/`quantity_key=` rather than this
# module reaching for a project-specific column name — keeps aggregate.py
# ignorant of where its rows came from (query_data, a fixture, anything).
_DEFAULT_GROUP_KEY = "group"
_DEFAULT_QUANTITY_KEY = "quantity"
_DEFAULT_VALUE_KEY = "revenue"


def sum_rows(rows: list[dict], column: str) -> ComputeResult:
    """Sum a numeric column across every row. No grouping, no filtering —
    the caller pre-filters `rows` (e.g. via query_data) before calling this."""
    total = sum((to_decimal(r.get(column, 0)) for r in rows), start=Decimal(0))
    return ComputeResult(
        value=total,
        inputs={"column": column, "row_count": len(rows)},
        formula=f"sum({column}) over {len(rows)} row(s)",
    )


def count_rows(rows: list[dict]) -> ComputeResult:
    return ComputeResult(value=Decimal(len(rows)), inputs={"row_count": len(rows)}, formula=f"count({len(rows)} rows)")


def avg_rows(rows: list[dict], column: str) -> ComputeResult:
    """Average of a column. Empty input is a legitimate "undefined", exactly
    like `ratio`'s NULLIF guard — never a ZeroDivisionError reaching the caller."""
    if not rows:
        return ComputeResult(value=None, inputs={"column": column, "row_count": 0}, formula=f"avg({column}) of 0 rows (undefined)")
    total = sum((to_decimal(r.get(column, 0)) for r in rows), start=Decimal(0))
    value = total / Decimal(len(rows))
    return ComputeResult(
        value=value,
        inputs={"column": column, "row_count": len(rows), "total": total},
        formula=f"avg({column}) over {len(rows)} row(s)",
    )


def per_item_rate(
    rows: list[dict],
    group: str,
    amount: Numeric,
    *,
    group_key: str = _DEFAULT_GROUP_KEY,
    quantity_key: str = _DEFAULT_QUANTITY_KEY,
) -> ComputeResult:
    """rate x count-in-group — "₹20 x 14 haircuts" (doc 07 §4).

    `rows` are pre-tagged with `group_key` by the caller (plan.py's service-
    group matching, A3) — this function only filters and sums; it never
    decides what belongs in a group (07 §5: group membership is stated in
    the narration, not silently assumed here).

    `group` is normalized (stripped, lowercased) before the comparison: the tag on `rows` is
    always the caller's already-normalized form (e.g. `_tag_rows` in tools/salary.py), but an
    owner or an LLM naturally writes a group in whatever case the catalog displays it
    ("Facial", "Head Massage") — comparing that verbatim against a normalized tag silently
    matches nothing. Every sibling implementation of this same match (tools/commission.py,
    salary.ts, migration 033's evaluate_salary_rules) normalizes at this exact comparison
    site; this one previously didn't.
    """
    needle = str(group or "").strip().lower()
    matched = [r for r in rows if r.get(group_key) == needle]
    quantity = sum((to_decimal(r.get(quantity_key, 0)) for r in matched), start=Decimal(0))
    rate = to_decimal(amount)
    value = quantity * rate
    return ComputeResult(
        value=value,
        inputs={"group": group, "quantity": quantity, "rate": rate, "matched_rows": len(matched)},
        formula=f"{rate} × {quantity} ({group})",
    )


def percent_of_value(
    rows: list[dict],
    group: str,
    percent: Numeric,
    *,
    group_key: str = _DEFAULT_GROUP_KEY,
    value_key: str = _DEFAULT_VALUE_KEY,
) -> ComputeResult:
    """pct% of the summed value in a group — "50% of ₹6,400 facials" (doc 07 §4).

    See `per_item_rate` above for why `group` is normalized before the comparison.
    """
    needle = str(group or "").strip().lower()
    matched = [r for r in rows if r.get(group_key) == needle]
    base_value = sum((to_decimal(r.get(value_key, 0)) for r in matched), start=Decimal(0))
    pct = to_decimal(percent)
    value = base_value * pct / Decimal(100)
    return ComputeResult(
        value=value,
        inputs={"group": group, "base_value": base_value, "percent": pct, "matched_rows": len(matched)},
        formula=f"{pct}% × {base_value} ({group})",
    )


def flat(amount: Numeric) -> ComputeResult:
    """A fixed amount with no row dependency — "base salary" (doc 07 §4)."""
    value = to_decimal(amount)
    return ComputeResult(value=value, inputs={"amount": value}, formula=f"flat {value}")


def delta(a: Numeric, b: Numeric) -> ComputeResult:
    """Absolute AND percentage change, b relative to a (doc 07 §4).

    `value` is the absolute delta (b - a); `percent_change` lives in
    `inputs` since ComputeResult carries one headline value per step, and
    the absolute figure is what a derivation step's `value` field (doc 09
    §3, `steps[].value`) is expected to hold. `percent_change` is `None`
    when `a` is zero — the NULLIF guard, same rule as `ratio` below.
    """
    da, db = to_decimal(a), to_decimal(b)
    absolute = db - da
    percent_change: Optional[Decimal] = None if da == 0 else (absolute / da) * Decimal(100)
    return ComputeResult(
        value=absolute,
        inputs={"from": da, "to": db, "percent_change": percent_change},
        formula=f"{db} − {da}",
    )


def ratio(a: Numeric, b: Numeric) -> ComputeResult:
    """a / b, with a NULLIF guard — division by zero is `None`, never a raise (doc 07 §4)."""
    da, db = to_decimal(a), to_decimal(b)
    if db == 0:
        return ComputeResult(value=None, inputs={"numerator": da, "denominator": db}, formula=f"{da} ÷ {db} (undefined)")
    return ComputeResult(value=da / db, inputs={"numerator": da, "denominator": db}, formula=f"{da} ÷ {db}")


# The closed set itself (doc 07 §4's table). Adding an operation means adding
# it here — nothing dispatches to a function this dict doesn't name.
OPERATIONS: dict[str, Callable[..., ComputeResult]] = {
    "sum": sum_rows,
    "count": count_rows,
    "avg": avg_rows,
    "per_item_rate": per_item_rate,
    "percent_of_value": percent_of_value,
    "flat": flat,
    "delta": delta,
    "ratio": ratio,
}


def run_operation(kind: str, /, *args, **kwargs) -> ComputeResult:
    """Dispatch by name, for callers (commission_calc.py, tests) that build
    the operation name dynamically. Unknown `kind` is a typed ComputeError
    naming what IS supported (doc 07 §8) — never a silent no-op."""
    op = OPERATIONS.get(kind)
    if op is None:
        raise ComputeError(f"Unknown compute operation {kind!r}. Supported: {sorted(OPERATIONS)}")
    return op(*args, **kwargs)
