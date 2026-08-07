"""F9 — structured logging. Doc 04 §7 (the eight events) + cost tracking.

No ADK, no HTTP: these tests call the log_* helpers directly and assert the
JSON shape and fields, per doc 00's "if you can't unit-test it without an LLM
and without HTTP, it's in the wrong layer."

Run: python -m pytest gemini-orchestrator/tests/test_observability.py -q
"""
from __future__ import annotations

import json
import logging
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import observability  # noqa: E402


class _CaptureHandler(logging.Handler):
    def __init__(self):
        super().__init__()
        self.records: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record.getMessage())


def _capture():
    handler = _CaptureHandler()
    observability.logger.addHandler(handler)
    observability.logger.setLevel(logging.INFO)
    return handler


def _teardown(handler):
    observability.logger.removeHandler(handler)


def test_every_line_is_valid_json_with_the_required_fields():
    handler = _capture()
    try:
        observability.request_id.set("req-1")
        observability.request_org_id.set("org-1")
        observability.request_branch_id.set("branch-1")
        observability.request_user_id.set("user-1")

        observability.log_tool_call(name="get_financial_summary", ms=42.0, ok=True, error_code=None)

        assert len(handler.records) == 1
        payload = json.loads(handler.records[0])
        for field in ("ts", "level", "request_id", "org_id", "branch_id", "user_id", "mode", "component", "event"):
            assert field in payload, f"missing required field: {field}"
        assert payload["request_id"] == "req-1"
        assert payload["org_id"] == "org-1"
        assert payload["event"] == "tool_call"
        assert payload["name"] == "get_financial_summary"
        assert payload["ok"] is True
    finally:
        _teardown(handler)


def test_route_decision_carries_intent_tool_and_confidence():
    handler = _capture()
    try:
        observability.log_route_decision(intent="what's today's revenue?", chosen_tool="get_financial_summary", confidence=0.9)
        payload = json.loads(handler.records[0])
        assert payload["event"] == "route_decision"
        assert payload["intent"] == "what's today's revenue?"
        assert payload["chosen_tool"] == "get_financial_summary"
        assert payload["confidence"] == 0.9
    finally:
        _teardown(handler)


def test_llm_call_carries_cached_tokens_for_cost_tracking():
    handler = _capture()
    try:
        observability.log_llm_call(
            model="gemini-2.5-flash", input_tokens=500, output_tokens=40, cached_tokens=420, ms=310.4
        )
        payload = json.loads(handler.records[0])
        assert payload["event"] == "llm_call"
        assert payload["cached_tokens"] == 420
        assert payload["input_tokens"] == 500
    finally:
        _teardown(handler)


def test_no_action_carries_a_reason_code():
    """Doc 04 §6: a silent empty result is a bug. Every NO_ACTION must carry a
    machine-readable reason code, never an empty log line."""
    handler = _capture()
    try:
        observability.log_no_action(reason_code="INSUFFICIENT_HISTORY")
        payload = json.loads(handler.records[0])
        assert payload["event"] == "no_action"
        assert payload["reason_code"] == "INSUFFICIENT_HISTORY"
    finally:
        _teardown(handler)


def test_validation_reject_carries_filter_and_candidate():
    handler = _capture()
    try:
        observability.log_validation_reject(filter_name="contact_budget", candidate_id="cust-42", reason="CONTACT_BUDGET")
        payload = json.loads(handler.records[0])
        assert payload["event"] == "validation_reject"
        assert payload["filter"] == "contact_budget"
        assert payload["candidate_id"] == "cust-42"
    finally:
        _teardown(handler)


def test_proposal_created_and_owner_decision_shapes():
    handler = _capture()
    try:
        observability.log_proposal_created(proposal_id="prop-1", play_count=3, target_count=40)
        observability.log_owner_decision(proposal_id="prop-1", verdict="REJECTED", reason="TOO_DISCOUNTED")
        first, second = (json.loads(r) for r in handler.records)
        assert first["event"] == "proposal_created" and first["play_count"] == 3
        assert second["event"] == "owner_decision" and second["reason"] == "TOO_DISCOUNTED"
    finally:
        _teardown(handler)


def test_finder_complete_shape():
    handler = _capture()
    try:
        observability.log_finder_complete(finder="birthday", candidates=6, ms=180.0)
        payload = json.loads(handler.records[0])
        assert payload["event"] == "finder_complete"
        assert payload["finder"] == "birthday"
        assert payload["candidates"] == 6
    finally:
        _teardown(handler)


def test_new_request_id_is_unique():
    a, b = observability.new_request_id(), observability.new_request_id()
    assert a != b
    assert a and b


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
