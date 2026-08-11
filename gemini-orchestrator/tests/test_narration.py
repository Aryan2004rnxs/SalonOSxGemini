"""A4 — the narration linter + deterministic fallback.

Reference: docs/architecture/07-analyst-agent.md §5 "The narration linter", §9.4.

doc 07 §9.4: "a payload of {total: 5480} with narration claiming ₹5,490 is
rejected." That exact fixture is below, verbatim.

Run: python -m pytest gemini-orchestrator/tests/test_narration.py -q
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services.narration.fallback import render_fallback  # noqa: E402
from app.services.narration.linter import lint_narration  # noqa: E402


# ── the doc 07 §9.4 fixture, verbatim ───────────────────────────────────────


def test_fabricated_digit_is_rejected():
    """{total: 5480} with narration claiming ₹5,490 is rejected."""
    verdict = lint_narration("Your total payout is ₹5,490.", [{"total": 5480}])
    assert not verdict.ok
    assert "5490" in verdict.reason


def test_correct_digit_passes():
    verdict = lint_narration("Your total payout is ₹5,480.", [{"total": 5480}])
    assert verdict.ok


# ── real payload shapes from agents/analyst/agent.py's tools ───────────────


def test_passes_against_compute_rules_payload():
    payload = {
        "ok": True,
        "total": "5480",
        "steps": [
            {"kind": "flat_base", "label": "Base", "value": "2000", "formula": "flat 2000"},
            {"kind": "per_item", "label": "haircut", "value": "280", "formula": "20 × 14 (haircut)"},
            {"kind": "percent_of_value", "label": "facial", "value": "3200", "formula": "50% × 6400 (facial)"},
        ],
    }
    narration = "Base ₹2,000 + haircuts ₹280 + facials ₹3,200 = ₹5,480."
    verdict = lint_narration(narration, [payload])
    assert verdict.ok


def test_rejects_digit_not_in_any_step():
    payload = {
        "ok": True,
        "total": "5480",
        "steps": [{"kind": "flat_base", "label": "Base", "value": "2000", "formula": "flat 2000"}],
    }
    # 9999 never appeared anywhere.
    verdict = lint_narration("The total comes to ₹9,999.", [payload])
    assert not verdict.ok


def test_passes_against_query_data_row_payload():
    payload = {"ok": True, "rows": [{"group_service": "Haircut", "revenue": 8400}], "truncated": False}
    verdict = lint_narration("Haircut brought in ₹8,400 this period.", [payload])
    assert verdict.ok


def test_percent_sign_and_thousands_separator_normalised():
    """'50%' against a payload holding percent: '50' must not be falsely
    rejected just because of the literal '%' character; '5,480' must match
    a payload holding the bare digits '5480'."""
    payload = {"ok": True, "value": "50", "formula": "50% × 6400"}
    verdict = lint_narration("That's 50% of the facial revenue.", [payload])
    assert verdict.ok

    payload2 = {"total": "5480"}
    verdict2 = lint_narration("Total: ₹5,480 for the period.", [payload2])
    assert verdict2.ok


def test_empty_narration_has_nothing_to_reject():
    verdict = lint_narration("", [{"total": 100}])
    assert verdict.ok


def test_no_payload_at_all_rejects_any_number():
    """If nothing was computed this turn, ANY number in the narration is
    fabricated by definition — there is no ground truth to check against."""
    verdict = lint_narration("Revenue was ₹5,000.", [])
    assert not verdict.ok


def test_narration_with_no_numbers_always_passes():
    """Prose with zero digits can never fail the linter, regardless of payload."""
    verdict = lint_narration("Revenue looks healthy this period.", [{"total": 5480}])
    assert verdict.ok


def test_nested_payload_digits_are_found():
    """Digits nested inside a list of dicts (e.g. query_data rows) must be
    reachable by the flattening walk, not just top-level payload keys."""
    payload = {
        "rows": [
            {"group_staff": "abc", "revenue": 1200},
            {"group_staff": "def", "revenue": 3400},
        ]
    }
    verdict = lint_narration("Combined that's ₹1,200 and ₹3,400.", [payload])
    assert verdict.ok


# ── the deterministic fallback ──────────────────────────────────────────────


def test_fallback_renders_compute_rules_steps():
    payload = {
        "total": "5480",
        "steps": [
            {"kind": "flat_base", "label": "Base", "value": "2000", "formula": "flat 2000"},
            {"kind": "per_item", "label": "haircut", "value": "280", "formula": "20 × 14"},
        ],
    }
    text = render_fallback([payload])
    assert "2000" in text
    assert "280" in text
    assert "5480" in text


def test_fallback_renders_query_data_rows():
    payload = {"rows": [{"group_service": "Haircut", "revenue": 8400}], "truncated": False}
    text = render_fallback([payload])
    assert "Haircut" in text
    assert "8400" in text


def test_fallback_on_no_payloads_is_honest_not_a_crash():
    text = render_fallback([])
    assert "couldn't verify" in text.lower() or "try again" in text.lower() or "try asking" in text.lower()


def test_fallback_never_raises_on_malformed_payload():
    # Must degrade gracefully — a second crash right after the linter caught
    # a problem would be worse than the original bug.
    text = render_fallback([None, "not a dict", {"unexpected_shape": True}])
    assert isinstance(text, str)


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
