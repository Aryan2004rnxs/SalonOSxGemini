"""Regression guard: CardPart must accept the full doc 09 §3 card contract.

Reference: docs/architecture/09-data-contracts.md §3.

Before A6, `CardPart` required `title: str` and `rows: list[CardRow]` with no
`kind` field at all — a `derivation`/`comparison` card (which has NEITHER
title nor rows) would 500 the /api/ai/chat endpoint outright, and even a
card that DID happen to carry `title`/`rows` had its `kind` silently
stripped by Pydantic before ever reaching the client. Both failures are
exactly the kind doc 09 §3 warns about ("an unknown kind must render as a
graceful fallback, never crash") — except worse, because the failure was in
the API layer, before the frontend ever got a chance to fall back.

Run: python -m pytest gemini-orchestrator/tests/test_schemas_card.py -q
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.schemas import ChatResponse  # noqa: E402


def test_derivation_card_round_trips_without_title_or_rows():
    """The doc 09 §3 shape has no title/rows at all -- must not require them."""
    payload = {
        "type": "card",
        "kind": "derivation",
        "answer": {"label": "Estimated payout", "value": 5480, "currency": "INR"},
        "steps": [{"label": "Base", "formula": "flat", "value": 2000}],
        "assumptions": ["Completed bills only"],
        "groups": [{"label": "facial", "included": ["Clean-up"], "excluded": ["Bleach"]}],
        "disclaimer": "Estimate for planning, not a payroll document.",
    }
    r = ChatResponse(session_id="s", parts=[payload])
    dumped = r.model_dump()["parts"][0]
    assert dumped["kind"] == "derivation"
    assert dumped["answer"]["value"] == 5480
    assert dumped["groups"][0]["excluded"] == ["Bleach"]
    assert dumped["disclaimer"] == "Estimate for planning, not a payroll document."


def test_comparison_card_round_trips():
    payload = {
        "type": "card",
        "kind": "comparison",
        "metric_label": "Revenue",
        "periods": [{"label": "July", "value": "120000"}, {"label": "August", "value": "150000"}],
        "delta": {"value": "30000", "percent_change": "25"},
    }
    r = ChatResponse(session_id="s", parts=[payload])
    dumped = r.model_dump()["parts"][0]
    assert dumped["kind"] == "comparison"
    assert dumped["delta"]["percent_change"] == "25"


def test_legacy_title_rows_card_still_works():
    """Backward compatibility: every existing tool's card (financial_summary
    etc.) still round-trips exactly as before this change."""
    payload = {"type": "card", "title": "Revenue today", "rows": [{"label": "Revenue", "value": "5000", "emphasis": True}]}
    r = ChatResponse(session_id="s", parts=[payload])
    dumped = r.model_dump()["parts"][0]
    assert dumped["title"] == "Revenue today"
    assert dumped["rows"][0]["value"] == "5000"
    assert dumped["kind"] is None


def test_salary_derivation_card_kind_survives():
    """app/tools/salary.py's existing card sets kind='derivation' with the
    title/rows shape (not doc 09 §3's answer/steps shape) — it must still
    round-trip with `kind` intact, which it did NOT before this fix."""
    payload = {
        "type": "card",
        "kind": "derivation",
        "title": "Your pay · August 2026",
        "rows": [{"label": "Base", "value": "2000"}],
        "footer": "Set by the owner.",
    }
    r = ChatResponse(session_id="s", parts=[payload])
    dumped = r.model_dump()["parts"][0]
    assert dumped["kind"] == "derivation"
    assert dumped["footer"] == "Set by the owner."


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
