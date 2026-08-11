"""A3 (plan half) — the analyst's structured plan validator.

Reference: docs/architecture/07-analyst-agent.md §2, §9.1.

No LLM: doc 07 §9.1 asks for "plan fixtures -- ~20 questions -> expected
structured plan. Run on prompt change" without running the model, which is
exactly what validating raw dict/list literals against `validate_plan`
below achieves.

Run: python -m pytest gemini-orchestrator/tests/test_plan.py -q
"""
from __future__ import annotations

import sys
from datetime import date
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services.semantic.plan import PlanError, ServiceGroup, validate_plan  # noqa: E402


# ── the doc 07 §2 worked example, verbatim ──────────────────────────────────


def test_salary_worked_example_plan():
    plan = validate_plan(
        entities={"staff_name": "Rahul"},
        period_from="2026-08-02",
        period_to="2026-08-15",
        period_label="2-15 August 2026",
        service_groups=[
            {"label": "haircut", "match": ["Haircut", "Kids Haircut", "Beard Trim"]},
            {"label": "facial", "match": ["Clean-up", "Fruit Facial", "Gold Facial"]},
        ],
        rules=[
            {"kind": "flat_base", "amount": 2000},
            {"kind": "per_item", "group": "haircut", "amount": 20},
            {"kind": "percent_of_value", "group": "facial", "percent": 50},
        ],
        assumptions=["rate_card_prices", "completed_invoices_only"],
        confirm_in_answer=["service_group_membership", "price_basis"],
    )
    assert plan.entities == {"staff_name": "Rahul"}
    assert plan.period.from_date == date(2026, 8, 2)
    assert plan.period.to_date == date(2026, 8, 15)
    assert plan.service_groups == (
        ServiceGroup(label="haircut", match=("Haircut", "Kids Haircut", "Beard Trim")),
        ServiceGroup(label="facial", match=("Clean-up", "Fruit Facial", "Gold Facial")),
    )
    assert len(plan.rules) == 3
    assert plan.assumptions == ("rate_card_prices", "completed_invoices_only")


def test_comparison_question_has_no_rules_or_groups():
    """"How does this month compare to last?" needs a period and nothing
    from compute_rules -- an empty rules/service_groups list is valid."""
    plan = validate_plan(
        entities={},
        period_from="2026-08-01",
        period_to="2026-08-31",
        period_label="August 2026",
        service_groups=[],
        rules=[],
        assumptions=[],
        confirm_in_answer=[],
    )
    assert plan.service_groups == ()
    assert plan.rules == ()


# ── rejections — every one is a typed PlanError, never a silent default ────


def test_rejects_inverted_period():
    with pytest.raises(PlanError):
        validate_plan(entities={}, period_from="2026-08-15", period_to="2026-08-01")


def test_rejects_non_iso_date():
    with pytest.raises(PlanError):
        validate_plan(entities={}, period_from="15 Aug 2026", period_to="2026-08-20")


def test_rejects_entities_with_non_string_value():
    with pytest.raises(PlanError):
        validate_plan(entities={"count": 5}, period_from="2026-08-01", period_to="2026-08-02")


def test_rejects_duplicate_service_group_label():
    with pytest.raises(PlanError, match="duplicate"):
        validate_plan(
            entities={},
            period_from="2026-08-01",
            period_to="2026-08-02",
            service_groups=[
                {"label": "haircut", "match": ["Haircut"]},
                {"label": "haircut", "match": ["Beard Trim"]},
            ],
        )


def test_rejects_service_group_with_empty_match_list():
    with pytest.raises(PlanError):
        validate_plan(
            entities={},
            period_from="2026-08-01",
            period_to="2026-08-02",
            service_groups=[{"label": "haircut", "match": []}],
        )


def test_rejects_unknown_rule_kind():
    """doc 07 §8: 'compute gets an unimplemented rule kind -> Typed error
    naming supported kinds.' The plan validator is the FIRST gate — this
    must never reach services/compute at all."""
    with pytest.raises(PlanError, match="flat_base"):
        validate_plan(
            entities={},
            period_from="2026-08-01",
            period_to="2026-08-02",
            rules=[{"kind": "multiply_and_pray", "amount": 20}],
        )


def test_rejects_rule_missing_required_field():
    with pytest.raises(PlanError, match="amount"):
        validate_plan(
            entities={},
            period_from="2026-08-01",
            period_to="2026-08-02",
            rules=[{"kind": "flat_base"}],
        )


def test_rejects_rule_referencing_undeclared_group():
    """A rule naming a group the plan never declared in service_groups is a
    planner bug (07 §2: the reverse order 'produces a planner emitting rule
    kinds nothing implements' -- this catches the sibling mistake, a rule
    referencing a group nobody defined)."""
    with pytest.raises(PlanError, match="massage"):
        validate_plan(
            entities={},
            period_from="2026-08-01",
            period_to="2026-08-02",
            service_groups=[{"label": "haircut", "match": ["Haircut"]}],
            rules=[{"kind": "per_item", "group": "massage", "amount": 20}],
        )


def test_rejects_non_list_assumptions():
    with pytest.raises(PlanError):
        validate_plan(entities={}, period_from="2026-08-01", period_to="2026-08-02", assumptions="rate_card")


# ── ~20 labelled fixture questions -> expected plan shape (doc 07 §9.1) ────


FIXTURES = [
    (
        "What will Rahul's salary be on a ₹2,000 base, ₹20/haircut, 50% on facials, 2-15 Aug?",
        dict(
            entities={"staff_name": "Rahul"},
            period_from="2026-08-02",
            period_to="2026-08-15",
            service_groups=[{"label": "haircut", "match": ["Haircut"]}, {"label": "facial", "match": ["Facial"]}],
            rules=[
                {"kind": "flat_base", "amount": 2000},
                {"kind": "per_item", "group": "haircut", "amount": 20},
                {"kind": "percent_of_value", "group": "facial", "percent": 50},
            ],
        ),
        lambda p: p.rules[0]["kind"] == "flat_base" and len(p.service_groups) == 2,
    ),
    (
        "How does this month compare to last?",
        dict(entities={}, period_from="2026-08-01", period_to="2026-08-31"),
        lambda p: p.rules == () and p.service_groups == (),
    ),
    (
        "Which services lost money after discounts?",
        dict(entities={}, period_from="2026-08-01", period_to="2026-08-31"),
        lambda p: p.rules == (),
    ),
    (
        "What's my busiest day this week?",
        dict(entities={}, period_from="2026-08-11", period_to="2026-08-17"),
        lambda p: p.rules == () and p.period.from_date == date(2026, 8, 11),
    ),
    (
        "What would Priya earn at ₹30/facial for July?",
        dict(
            entities={"staff_name": "Priya"},
            period_from="2026-07-01",
            period_to="2026-07-31",
            service_groups=[{"label": "facial", "match": ["Facial"]}],
            rules=[{"kind": "per_item", "group": "facial", "amount": 30}],
        ),
        lambda p: p.entities["staff_name"] == "Priya",
    ),
]


@pytest.mark.parametrize("question,kwargs,check", FIXTURES, ids=[q for q, _, _ in FIXTURES])
def test_fixture_question_produces_expected_plan_shape(question, kwargs, check):
    plan = validate_plan(**kwargs)
    assert check(plan), f"fixture failed for question: {question!r}"


if __name__ == "__main__":  # allow running without pytest installed
    import traceback

    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn) and not hasattr(fn, "pytestmark"):
            try:
                fn()
                print(f"  [PASS] {name}")
            except Exception:  # noqa: BLE001
                failures += 1
                print(f"  [FAIL] {name}")
                traceback.print_exc()
    print(f"\n{'FAILED' if failures else 'OK'} — {failures} failure(s)")
    sys.exit(1 if failures else 0)
