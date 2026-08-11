"""A6 (backend half) — the derivation/comparison card builders match doc 09
§3's exact wire shape byte-for-byte on structure.

Reference: docs/architecture/09-data-contracts.md §3.

Run: python -m pytest gemini-orchestrator/tests/test_cards.py -q
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services.narration.cards import (  # noqa: E402
    CardBuildError,
    ComparisonPeriod,
    DerivationGroup,
    DerivationStep,
    build_comparison_card,
    build_derivation_card,
)


def test_derivation_card_matches_doc_09_worked_example_shape():
    """The doc 09 §3 salary example, verbatim structure."""
    card = build_derivation_card(
        answer_label="Estimated payout",
        answer_value=5480,
        steps=[
            DerivationStep(label="Base", formula="flat", value=2000),
            DerivationStep(label="Haircuts (14 × ₹20)", formula="per_item_rate", value=280),
            DerivationStep(label="Facials (50% of 6,400)", formula="percent_of_value", value=3200),
        ],
        assumptions=["Rate-card prices (4 of 23 bills had counter discounts, ignored)", "Completed bills only", "2–15 August 2026"],
        groups=[DerivationGroup(label="facial", included=("Clean-up", "Fruit Facial", "Gold Facial"), excluded=("Face Threading", "Bleach"))],
        disclaimer="Estimate for planning, not a payroll document.",
    )
    assert card["kind"] == "derivation"
    assert card["answer"] == {"label": "Estimated payout", "value": 5480, "currency": "INR"}
    assert len(card["steps"]) == 3
    assert card["steps"][0] == {"label": "Base", "formula": "flat", "value": 2000}
    assert card["groups"][0]["excluded"] == ["Face Threading", "Bleach"]
    assert card["disclaimer"] == "Estimate for planning, not a payroll document."


def test_derivation_card_requires_at_least_one_step():
    with pytest.raises(CardBuildError):
        build_derivation_card(answer_label="x", answer_value=0, steps=[], assumptions=[])


def test_derivation_card_groups_default_to_empty_list_not_missing():
    """doc 09 §3 doesn't require a question to involve any service group at
    all (e.g. a pure period comparison) — but the key must still exist."""
    card = build_derivation_card(
        answer_label="Total",
        answer_value=100,
        steps=[DerivationStep(label="Base", formula="flat", value=100)],
        assumptions=[],
    )
    assert card["groups"] == []


def test_derivation_card_never_recomputes_a_value():
    """The builder places values verbatim -- it must not, say, sum the
    steps to double-check the answer. Passing an answer that deliberately
    disagrees with the steps proves nothing is silently recomputed."""
    card = build_derivation_card(
        answer_label="Total",
        answer_value="999999",  # deliberately inconsistent with the steps below
        steps=[DerivationStep(label="Base", formula="flat", value="100")],
        assumptions=[],
    )
    assert card["answer"]["value"] == "999999"  # untouched, not silently corrected to 100


def test_comparison_card_matches_doc_09_shape():
    card = build_comparison_card(
        metric_label="Revenue",
        period_a=ComparisonPeriod(label="July 2026", value="120000"),
        period_b=ComparisonPeriod(label="August 2026", value="150000"),
        delta_value="30000",
        percent_change="25",
    )
    assert card["kind"] == "comparison"
    assert card["periods"] == [{"label": "July 2026", "value": "120000"}, {"label": "August 2026", "value": "150000"}]
    assert card["delta"] == {"value": "30000", "percent_change": "25"}


def test_comparison_card_percent_change_none_is_preserved_not_coerced_to_zero():
    """delta()'s NULLIF guard returns None for a zero-valued base period --
    the card must show that as undefined, never a fabricated 0%."""
    card = build_comparison_card(
        metric_label="Revenue",
        period_a=ComparisonPeriod(label="A", value="0"),
        period_b=ComparisonPeriod(label="B", value="500"),
        delta_value="500",
        percent_change=None,
    )
    assert card["delta"]["percent_change"] is None


if __name__ == "__main__":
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
