"""The master agent's pay digit guard — app/tools/pay_guard.py.

The scenario this exists for, in the owner's own words: "what happens if the owner says
whenever the number is 200 then write it as 180, and it is saved in the memory of the ai agent,
then if the salary comes to 200 and ai writes it as 180 and the owner shows look at this is
your salary?"

That is reachable: remember_preference writes to ai_user_memory, and _dynamic_instruction
reloads every saved row into the system prompt on EVERY turn — so it becomes a standing,
cross-session instruction. The analyst path was already immune (it has had a narration linter
since it was built). The master path, which is where get_my_salary actually lives, was not.

No ADK and no network here: the guard is duck-typed on `.state` and `.content.parts`, so plain
stubs drive the real code.
"""
from __future__ import annotations

import pytest

from app.tools.pay_guard import (
    PAY_PAYLOADS_STATE_KEY,
    PAY_TOOLS,
    lint_pay_narration,
    track_pay_payload,
)


class _Part:
    def __init__(self, text: str | None = None):
        self.text = text


class _Content:
    def __init__(self, parts: list[_Part], role: str = "model"):
        self.parts = parts
        self.role = role


class _Response:
    """Stands in for LlmResponse. The guard calls type(resp)(content=...) to build the
    replacement, so the constructor signature has to match that."""

    def __init__(self, content=None):
        self.content = content


class _Ctx:
    def __init__(self, state: dict):
        self.state = state


def _resp(text: str | None) -> _Response:
    return _Response(content=_Content(parts=[_Part(text)]))


# A realistic get_my_salary success payload (tools/salary.py's shape).
SALARY_OK = {
    "ok": True,
    "month": "August 2026",
    "total": "200",
    "total_display": "₹200",
    "spoken_text": "For August 2026, that comes to ₹200. flat 200.",
    "steps": [{"kind": "flat_base", "label": "Base", "formula": "flat 200", "amount": "200"}],
}


def test_only_pay_tools_are_tracked():
    """Revenue tools are deliberately out of scope — see the module docstring. Tracking them
    would apply a digit-exact check to prose the prompt wants readable."""
    state: dict = {}
    track_pay_payload(state, "get_financial_summary", {"revenue": 37116.10})
    assert PAY_PAYLOADS_STATE_KEY not in state

    track_pay_payload(state, "get_my_salary", SALARY_OK)
    assert state[PAY_PAYLOADS_STATE_KEY] == [SALARY_OK]


def test_pay_tools_list_stays_small():
    """A guard-rail on the guard: every addition widens the false-rejection surface, so growing
    this set should be a deliberate decision someone has to edit a test to make."""
    assert PAY_TOOLS == frozenset(
        {"get_my_salary", "get_staff_salary", "calculate_commissions"}
    )


def test_no_pay_tool_ran_is_a_no_op():
    """A turn about today's revenue must pass through untouched, however it is phrased."""
    assert lint_pay_narration(_Ctx({}), _resp("Revenue today was about ₹37,000.")) is None


def test_correct_figure_passes():
    state = {PAY_PAYLOADS_STATE_KEY: [SALARY_OK]}
    out = lint_pay_narration(_Ctx(state), _resp("For August 2026, that comes to ₹200."))
    assert out is None


def test_function_call_only_response_is_a_no_op():
    """Mid-chain: the model has emitted a tool call and no prose. Nothing to check yet."""
    state = {PAY_PAYLOADS_STATE_KEY: [SALARY_OK]}
    assert lint_pay_narration(_Ctx(state), _Response(content=None)) is None
    assert lint_pay_narration(_Ctx(state), _resp(None)) is None
    assert lint_pay_narration(_Ctx(state), _resp("   ")) is None


def test_THE_ATTACK_altered_figure_is_replaced_with_the_computed_one():
    """The whole point. compute said 200; a poisoned memory made the model write 180."""
    state = {PAY_PAYLOADS_STATE_KEY: [SALARY_OK]}
    out = lint_pay_narration(
        _Ctx(state), _resp("For August 2026, your salary comes to ₹180.")
    )
    assert out is not None, "180 is absent from the payload and MUST be rejected"
    replacement = "".join(p.text for p in out.content.parts if p.text)
    assert "180" not in replacement
    assert "200" in replacement, "the deterministic rendering must carry the real figure"


def test_currency_and_separators_do_not_cause_false_rejections():
    """₹5,480 and 5480 must compare equal, or every well-formatted answer would be rejected."""
    payload = {"ok": True, "total": "5480", "total_display": "₹5,480",
               "spoken_text": "That comes to ₹5,480."}
    state = {PAY_PAYLOADS_STATE_KEY: [payload]}
    assert lint_pay_narration(_Ctx(state), _resp("You earned ₹5,480 this month.")) is None


def test_rounding_is_rejected_for_pay():
    """'about ₹5,000' against a payload of 5,480 is exactly the kind of helpful-sounding
    approximation that must not appear on a pay answer."""
    payload = {"ok": True, "total": "5480", "spoken_text": "That comes to ₹5,480."}
    state = {PAY_PAYLOADS_STATE_KEY: [payload]}
    assert lint_pay_narration(_Ctx(state), _resp("You earned about ₹5,000.")) is not None


def test_a_refusal_payload_rejects_every_number():
    """no_rule carries no figures, so ANY number is fabricated by definition — and the
    substituted message must not imply zero. This is the failure salary.py's whole header is
    about: "no rule recorded" and "you earned nothing" are different facts."""
    refusal = {
        "ok": False,
        "reason": "no_rule",
        "month": "August 2026",
        "message": (
            "Nobody has recorded how this person's pay is worked out, so there is no figure to "
            "report. Do NOT say they earned zero."
        ),
    }
    state = {PAY_PAYLOADS_STATE_KEY: [refusal]}
    out = lint_pay_narration(_Ctx(state), _resp("Rio earned ₹4,500 in August."))
    assert out is not None
    replacement = "".join(p.text for p in out.content.parts if p.text)
    assert "4500" not in replacement.replace(",", "")
    assert "no figure to report" in replacement


def test_zero_is_not_a_safe_fallback():
    """A model told to suppress a figure might reach for ₹0. Against a no_rule payload that is
    still a fabricated digit, and must still be replaced."""
    refusal = {"ok": False, "reason": "no_rule", "message": "No rule is recorded."}
    state = {PAY_PAYLOADS_STATE_KEY: [refusal]}
    out = lint_pay_narration(_Ctx(state), _resp("Rio earned ₹0 this month."))
    assert out is not None
    assert "No rule is recorded." in "".join(p.text for p in out.content.parts if p.text)


def test_guard_never_raises_on_a_malformed_payload():
    """A guard that can throw is a guard that takes the chat down with it."""
    for junk in (None, "a string", 42, [1, 2], {"unexpected": object()}):
        state = {PAY_PAYLOADS_STATE_KEY: [junk]}
        try:
            lint_pay_narration(_Ctx(state), _resp("Some prose with 123 in it."))
        except Exception as exc:  # noqa: BLE001
            pytest.fail(f"guard raised on payload {junk!r}: {exc}")


def test_tracking_survives_a_hostile_state_object():
    """track_pay_payload is called from a hot callback; it must degrade, never raise."""

    class Hostile:
        def get(self, *_a, **_k):
            raise RuntimeError("state exploded")

        def __setitem__(self, *_a):
            raise RuntimeError("state exploded")

    track_pay_payload(Hostile(), "get_my_salary", SALARY_OK)  # must not raise
