"""A2 — the closed compute operation set. Decimal only, {value, inputs, formula}.

Reference: docs/architecture/07-analyst-agent.md §4, §6, §9.

No database, no LLM — every operation here is pure Python over plain dicts,
which is the point (doc 10 §3: "if you can't unit-test it without an LLM and
without HTTP, it's in the wrong layer").

Run: python -m pytest gemini-orchestrator/tests/test_compute.py -q
"""
from __future__ import annotations

import sys
from decimal import Decimal
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services.compute.aggregate import (  # noqa: E402
    OPERATIONS,
    avg_rows,
    count_rows,
    delta,
    flat,
    per_item_rate,
    percent_of_value,
    ratio,
    run_operation,
    sum_rows,
)
from app.services.compute.commission_calc import ComputeError as CommissionComputeError  # noqa: E402
from app.services.compute.commission_calc import compute_rules  # noqa: E402
from app.services.compute.money import ComputeError, round_money, to_decimal  # noqa: E402


# ── to_decimal — the float refusal is the load-bearing property ────────────


def test_to_decimal_accepts_int_str_decimal():
    assert to_decimal(20) == Decimal("20")
    assert to_decimal("6400.50") == Decimal("6400.50")
    assert to_decimal(Decimal("3.14")) == Decimal("3.14")


def test_to_decimal_refuses_float():
    """doc 07 §9.5: 'no float anywhere in compute. Lintable.' A float has
    already lost precision by the time it reaches here — converting it
    silently would launder that loss into something that looks exact."""
    with pytest.raises(ComputeError):
        to_decimal(20.5)


def test_to_decimal_refuses_bool():
    """bool is an int subclass in Python; True/False are not amounts."""
    with pytest.raises(ComputeError):
        to_decimal(True)


def test_to_decimal_refuses_unparseable_string():
    with pytest.raises(ComputeError):
        to_decimal("not a number")


def test_round_money_half_up():
    assert round_money(Decimal("10.005")) == Decimal("10.01")
    assert round_money(Decimal("10.004")) == Decimal("10.00")


# ── aggregate operations — each returns {value, inputs, formula} ───────────


ROWS = [
    {"group": "haircut", "quantity": 4, "revenue": 800},
    {"group": "haircut", "quantity": 10, "revenue": 2000},
    {"group": "facial", "quantity": 1, "revenue": 6400},
]


def test_sum_rows():
    r = sum_rows(ROWS, "revenue")
    assert r.value == Decimal(800 + 2000 + 6400)
    assert r.inputs["row_count"] == 3
    assert r.formula


def test_count_rows():
    r = count_rows(ROWS)
    assert r.value == Decimal(3)


def test_avg_rows():
    r = avg_rows(ROWS, "quantity")
    assert r.value == (Decimal(4) + Decimal(10) + Decimal(1)) / Decimal(3)


def test_avg_rows_empty_is_none_not_a_crash():
    r = avg_rows([], "quantity")
    assert r.value is None


def test_per_item_rate_haircut_example():
    """The doc 07 §5 worked example: 14 haircuts × ₹20 = ₹280."""
    r = per_item_rate(ROWS, "haircut", 20)
    assert r.value == Decimal(280)
    assert r.inputs["quantity"] == Decimal(14)
    assert r.inputs["matched_rows"] == 2


def test_per_item_rate_no_match_is_zero_not_an_error():
    r = per_item_rate(ROWS, "massage", 20)
    assert r.value == Decimal(0)
    assert r.inputs["matched_rows"] == 0


def test_percent_of_value_facial_example():
    """The doc 07 §5 worked example: 50% × ₹6,400 facials = ₹3,200."""
    r = percent_of_value(ROWS, "facial", 50)
    assert r.value == Decimal(3200)
    assert r.inputs["base_value"] == Decimal(6400)


def test_per_item_rate_matches_regardless_of_group_casing():
    """Regression: `rows` are always tagged with a lowercased, stripped group (tools/salary.py
    ::_tag_rows) — but an owner or an LLM naturally writes "Haircut", not "haircut". Comparing
    that verbatim against the tag used to silently match zero rows and report a correct-looking
    ₹0. This must match exactly like the lowercase case."""
    r = per_item_rate(ROWS, "Haircut", 20)
    assert r.value == Decimal(280)
    assert r.inputs["matched_rows"] == 2

    r2 = per_item_rate(ROWS, "  HAIRCUT  ", 20)
    assert r2.value == Decimal(280)


def test_percent_of_value_matches_regardless_of_group_casing():
    """Same regression as above, for the other group-matching operation."""
    r = percent_of_value(ROWS, "Facial", 50)
    assert r.value == Decimal(3200)


def test_flat():
    r = flat(2000)
    assert r.value == Decimal(2000)


def test_flat_refuses_float_input():
    with pytest.raises(ComputeError):
        flat(2000.50)


def test_delta_absolute_and_percent():
    r = delta(100, 150)
    assert r.value == Decimal(50)
    assert r.inputs["percent_change"] == Decimal(50)


def test_delta_from_zero_percent_change_is_none():
    """NULLIF guard: percentage change from a zero base is undefined, not
    a ZeroDivisionError and not a fabricated infinity."""
    r = delta(0, 150)
    assert r.value == Decimal(150)
    assert r.inputs["percent_change"] is None


def test_ratio_normal():
    r = ratio(150, 3)
    assert r.value == Decimal(50)


def test_ratio_by_zero_is_none_not_a_crash():
    r = ratio(150, 0)
    assert r.value is None
    assert r.inputs["denominator"] == Decimal(0)


# ── closed set / dispatch (doc 07 §8) ───────────────────────────────────────


def test_operations_dict_matches_doc_07_table():
    """The exact eight names from doc 07 §4's table. Adding a ninth is a
    change to that doc AND this dict together, never silently one or the
    other."""
    assert set(OPERATIONS) == {"sum", "count", "avg", "per_item_rate", "percent_of_value", "flat", "delta", "ratio"}


def test_run_operation_dispatches_by_name():
    r = run_operation("flat", 2000)
    assert r.value == Decimal(2000)


def test_run_operation_unknown_kind_is_typed_error_naming_supported_kinds():
    """doc 07 §8: 'compute gets an unimplemented rule kind -> Typed error
    naming supported kinds.' Never an improvisation, never a silent no-op."""
    with pytest.raises(ComputeError, match="sum"):
        run_operation("multiply_and_pray")


# ── the salary what-if — doc 07 §5/§6's worked example, end to end ─────────


def test_salary_worked_example_matches_doc_07_exactly():
    """Base ₹2,000 + (14 haircuts × ₹20 = ₹280) + (50% × ₹6,400 facials =
    ₹3,200) = ₹5,480 — the exact figure doc 07 §5 shows the owner."""
    rules = [
        {"kind": "flat_base", "amount": 2000},
        {"kind": "per_item", "group": "haircut", "amount": 20},
        {"kind": "percent_of_value", "group": "facial", "percent": 50},
    ]
    result = compute_rules(ROWS, rules)
    assert result.total == Decimal(5480)
    assert len(result.steps) == 3
    assert result.steps[0].label == "Base"
    assert result.steps[1].result.value == Decimal(280)
    assert result.steps[2].result.value == Decimal(3200)


def test_salary_traces_which_rows_matched_a_group():
    """doc 07 §6: 'an owner asking which 14 haircuts? gets the list.' The
    what-if must expose the matched row indices, not just a total count."""
    rules = [{"kind": "per_item", "group": "haircut", "amount": 20}]
    result = compute_rules(ROWS, rules)
    assert result.steps[0].matched_row_indices == [0, 1]


def test_salary_what_if_matches_regardless_of_group_casing():
    """Regression: an owner/LLM describing a what-if naturally echoes the catalog's real
    display casing ("Haircut", "Facial") — every real-world what-if in the wild uses this
    shape, not the pre-lowercased fixtures test_team_salary.py used to rely on exclusively.
    Both the value AND matched_row_indices must come out identical to the lowercase case,
    and the step's own label must keep the ORIGINAL casing (nicer to show the owner)."""
    rules = [
        {"kind": "flat_base", "amount": 5000},
        {"kind": "per_item", "group": "Haircut", "amount": 10},
        {"kind": "percent_of_value", "group": "Facial", "percent": 30},
    ]
    result = compute_rules(ROWS, rules)
    assert result.total == Decimal(5000) + Decimal(140) + Decimal(1920)
    per_item_step, percent_step = result.steps[1], result.steps[2]
    assert per_item_step.label == "Haircut"
    assert per_item_step.result.value == Decimal(140)
    assert per_item_step.matched_row_indices == [0, 1]
    assert percent_step.result.value == Decimal(1920)
    assert percent_step.matched_row_indices == [2]


def test_salary_unknown_rule_kind_is_a_typed_error():
    rules = [{"kind": "double_dip", "group": "haircut", "amount": 20}]
    with pytest.raises(CommissionComputeError):
        compute_rules(ROWS, rules)


def test_salary_empty_rules_total_is_undefined_not_a_fabricated_zero():
    """No rules ran -> nothing was computed, so `total` is None (undefined),
    the same "nothing to report" state as avg/ratio on empty input — never a
    fabricated ₹0 that would misrepresent 'no rule matched' as 'zero pay'."""
    result = compute_rules(ROWS, [])
    assert result.steps == []
    assert result.total is None


# ── Decimal discipline is lintable across the module (doc 07 §9.5) ─────────


def test_no_float_literal_in_compute_source():
    """Static check mirroring doc 07 §9.5: 'no float anywhere in compute.
    Lintable.' A float literal in aggregate.py/commission_calc.py/money.py
    would be a silent precision leak nobody's runtime test happens to hit."""
    import ast

    root = Path(__file__).resolve().parents[1] / "app" / "services" / "compute"
    for path in root.glob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, float):
                pytest.fail(f"{path}: float literal {node.value!r} found — money must be Decimal-only")


if __name__ == "__main__":  # allow running without pytest installed
    import traceback

    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print(f"  [PASS] {name}")
            except Exception:  # noqa: BLE001
                failures += 1
                print(f"  [FAIL] {name}")
                traceback.print_exc()
    print(f"\n{'FAILED' if failures else 'OK'} — {failures} failure(s)")
    sys.exit(1 if failures else 0)
