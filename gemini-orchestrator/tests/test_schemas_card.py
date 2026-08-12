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


def test_staff_pay_card_round_trips_with_kind_footer_and_row_detail():
    """The pay cards (tools/salary.py, tools/team_salary.py) are title/rows cards
    tagged `staff_pay`, and every field they send has to arrive.

    This test previously asserted the SAME payload under kind='derivation', which
    was the bug: `derivation` names cards.py's answer/steps shape, the frontend
    dispatched on the tag, DerivationCard dereferenced an absent `answer`, and the
    React root unmounted — the app went blank on "what is Rio's salary" and stayed
    blank, because the card replays from session history on every load.

    `detail` is asserted because it was being dropped here, in this file: CardRow
    was a closed three-field model, so the per-row arithmetic never reached the
    client and a pay card showed a figure with no working. Nothing errored — a
    dropped extra field is not a validation failure — which is why it needs a test
    rather than a comment.
    """
    payload = {
        "type": "card",
        "kind": "staff_pay",
        "title": "Your pay · August 2026",
        "rows": [
            {"label": "Base", "value": "₹2,000", "detail": "flat base"},
            {"label": "Haircut", "value": "₹280", "detail": "₹20 × 14 haircuts"},
            {"label": "Total · August 2026", "value": "₹2,280", "emphasis": True},
        ],
        "footer": "Set by the owner on 2026-08-01.",
    }
    r = ChatResponse(session_id="s", parts=[payload])
    dumped = r.model_dump()["parts"][0]
    assert dumped["kind"] == "staff_pay"
    assert dumped["footer"] == "Set by the owner on 2026-08-01."
    assert dumped["rows"][1]["detail"] == "₹20 × 14 haircuts"
    assert dumped["rows"][2]["emphasis"] is True


def test_a_kind_that_names_a_shape_is_never_sent_with_a_different_shape():
    """The invariant the blank screen violated: `kind` and payload shape agree.

    `derivation` and `comparison` name specific field sets (services/narration/cards.py)
    that the frontend's card components destructure directly. A card carrying one of
    those kinds MUST carry that kind's fields; a title/rows card must use a kind that
    doesn't claim a layout it can't satisfy (`staff_pay`, `financial_summary`, …).

    Enforced against the real tool builders rather than hand-written payloads, so a
    future tool that reaches for `kind: "derivation"` because the word fits its
    subject matter fails here instead of in production.
    """
    from app.services.narration.cards import (  # noqa: PLC0415
        ComparisonPeriod,
        DerivationStep,
        build_comparison_card,
        build_derivation_card,
    )

    SHAPE_FIELDS = {
        "derivation": ("answer", "steps", "assumptions", "groups"),
        "comparison": ("metric_label", "periods", "delta"),
    }

    for card in (
        build_derivation_card(
            answer_label="Estimated payout", answer_value=5480,
            steps=[DerivationStep(label="Base", formula="flat", value=2000)],
            assumptions=["Completed bills only"],
        ),
        build_comparison_card(
            metric_label="Revenue",
            period_a=ComparisonPeriod(label="July", value="120000"),
            period_b=ComparisonPeriod(label="August", value="150000"),
            delta_value="30000", percent_change="25",
        ),
        {"kind": "staff_pay", "title": "Your pay", "rows": [{"label": "Base", "value": "₹2,000"}]},
        {"title": "Revenue today", "rows": [{"label": "Revenue", "value": "₹5,000"}]},
    ):
        dumped = ChatResponse(session_id="s", parts=[{"type": "card", **card}]).model_dump()["parts"][0]
        kind = dumped.get("kind")
        required = SHAPE_FIELDS.get(kind)
        if required:
            missing = [f for f in required if dumped.get(f) is None]
            assert not missing, f"kind={kind!r} promises {required} but is missing {missing}"
        else:
            # Not a shape-naming kind → must be renderable by the title/rows fallback.
            assert dumped.get("title") and dumped.get("rows") is not None, \
                f"kind={kind!r} names no shape, so it must carry title/rows"
            for f in SHAPE_FIELDS["derivation"] + SHAPE_FIELDS["comparison"]:
                assert dumped.get(f) is None, f"kind={kind!r} must not carry the {f!r} of another shape"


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
