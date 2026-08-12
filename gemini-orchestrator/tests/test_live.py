"""app/live.py — the voice tool bridge and its gates.

Reference: docs/architecture/00-principles.md I1; 05-master-agent.md §8;
salon-erp-base/docs/migrations/030_live_voice_sessions.sql.

This module is a security surface in a way the other tools are not: the browser holds a
credential to Gemini, and Gemini asks THIS service for numbers by name. The name arrives from
a model. So the tests that matter here are about what happens when that name (or its arguments)
is not what we expected.

No network, no LLM, no Gemini client — `mint_live_token` is only exercised as far as its
flags and ordering, because everything past that is an HTTP call to Google.

Run: python -m pytest gemini-orchestrator/tests/test_live.py -q
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.auth import AuthContext  # noqa: E402
from app.live import (  # noqa: E402
    LIVE_SYSTEM_INSTRUCTION,
    LIVE_TOOL_DECLARATIONS,
    LIVE_TOOLS,
    LiveError,
    live_enabled,
    mint_live_token,
    release_session,
    run_live_tool,
)
from app.supa import (  # noqa: E402
    USER_BRANCH_STATE_KEY,
    USER_ID_STATE_KEY,
    USER_ORG_STATE_KEY,
    USER_PLAN_STATE_KEY,
    USER_ROLE_STATE_KEY,
    USER_TOKEN_STATE_KEY,
)


def _auth(role="STAFF", plan="BILLING_ONLY", branch="branch-1"):
    return AuthContext(
        token="tok",
        user_id="staff-1",
        org_id="org-1",
        branch_id=branch,
        role=role,
        plan_code=plan,
    )


# ── The allowlist ───────────────────────────────────────────────────────────────────────────


def test_declarations_and_allowlist_are_the_same_set():
    """A tool declared but not allow-listed is a call the model makes and we reject; one
    allow-listed but not declared is unreachable. Either way it is a bug, so they must match."""
    assert set(LIVE_TOOLS) == {d["name"] for d in LIVE_TOOL_DECLARATIONS}


def test_no_write_tool_is_reachable_by_voice():
    """Voice has no reliable confirmation step. "Did you agree to that, or was that the radio?"
    is not a question to leave hanging over a write, so the bridge is read-only."""
    forbidden = {"remember_preference", "forget_preference", "generate_or_edit_image", "create_walkin_bill"}
    assert not (set(LIVE_TOOLS) & forbidden)


def test_unknown_tool_name_is_refused_not_dispatched():
    """The name comes from a model. Dispatch must be a dict lookup, never getattr on a module —
    otherwise a hallucinated string becomes an arbitrary call into this package."""
    with pytest.raises(LiveError) as exc:
        run_live_tool("os.system", {}, _auth())
    assert exc.value.reason == "unknown_tool"

    with pytest.raises(LiveError) as exc:
        run_live_tool("_developer_client", {}, _auth())
    assert exc.value.reason == "unknown_tool"


def test_non_dict_arguments_are_refused():
    with pytest.raises(LiveError) as exc:
        run_live_tool("get_my_salary", ["2026-08"], _auth())
    assert exc.value.reason == "bad_args"


# ── Argument handling ───────────────────────────────────────────────────────────────────────


def test_hallucinated_arguments_are_dropped_not_passed_through(monkeypatch):
    """A model inventing `user_id="ramesh"` must not become a TypeError — and much more
    importantly, must not become a parameter the tool honours."""
    seen = {}

    def fake_salary(month, tool_context):
        seen["month"] = month
        seen["state"] = tool_context.state
        return {"ok": True}

    monkeypatch.setitem(LIVE_TOOLS, "get_my_salary", fake_salary)

    out = run_live_tool(
        "get_my_salary",
        {"month": "2026-08", "user_id": "ramesh", "org_id": "someone-else", "limit": 999},
        _auth(),
    )

    assert out == {"ok": True}
    assert seen["month"] == "2026-08"


def test_identity_comes_from_the_verified_jwt_not_the_arguments(monkeypatch):
    """The whole tenant boundary. Nothing the model says may influence whose data is read."""
    captured = {}

    def fake_salary(month, tool_context):
        captured.update(tool_context.state)
        return {"ok": True}

    monkeypatch.setitem(LIVE_TOOLS, "get_my_salary", fake_salary)
    run_live_tool("get_my_salary", {"month": ""}, _auth(role="MANAGER", plan="FULL"))

    assert captured[USER_TOKEN_STATE_KEY] == "tok"
    assert captured[USER_ID_STATE_KEY] == "staff-1"
    assert captured[USER_ORG_STATE_KEY] == "org-1"
    assert captured[USER_BRANCH_STATE_KEY] == "branch-1"
    assert captured[USER_ROLE_STATE_KEY] == "MANAGER"
    assert captured[USER_PLAN_STATE_KEY] == "FULL"


def test_absent_plan_claim_becomes_full():
    """A token minted before migration 027 belongs to a salon that has always had everything."""
    captured = {}

    def fake(month, tool_context):
        captured.update(tool_context.state)
        return {}

    LIVE_TOOLS["_probe"] = fake
    LIVE_TOOL_DECLARATIONS.append({"name": "_probe", "parameters": {"properties": {"month": {}}}})
    try:
        run_live_tool("_probe", {"month": ""}, AuthContext(
            token="t", user_id="u", org_id="o", branch_id=None, role="STAFF", plan_code=None,
        ))
        assert captured[USER_PLAN_STATE_KEY] == "FULL"
        # branch_id None is a legitimate org-wide session, not a broken one — so the key is
        # simply absent rather than set to the string "None".
        assert USER_BRANCH_STATE_KEY not in captured
    finally:
        del LIVE_TOOLS["_probe"]
        LIVE_TOOL_DECLARATIONS[:] = [d for d in LIVE_TOOL_DECLARATIONS if d["name"] != "_probe"]


def test_a_refusing_tool_returns_its_refusal_rather_than_raising(monkeypatch):
    """A staff member asking for team pay gets a payload the model can relay. Raising would
    kill the voice session over a question that has a perfectly good answer."""
    monkeypatch.setitem(
        LIVE_TOOLS, "get_stylist_metrics",
        lambda period, tool_context: {"ok": False, "reason": "not_permitted", "message": "no"},
    )
    out = run_live_tool("get_stylist_metrics", {"period": "this_month"}, _auth())
    assert out["reason"] == "not_permitted"


def test_a_broken_tool_becomes_a_typed_error_not_a_traceback(monkeypatch):
    monkeypatch.setitem(
        LIVE_TOOLS, "get_financial_summary",
        lambda period, tool_context: (_ for _ in ()).throw(RuntimeError("postgres exploded")),
    )
    with pytest.raises(LiveError) as exc:
        run_live_tool("get_financial_summary", {"period": "today"}, _auth())
    assert exc.value.reason == "tool_failed"
    assert exc.value.status == 502


# ── Flags and ordering ──────────────────────────────────────────────────────────────────────


def test_voice_is_off_unless_explicitly_enabled(monkeypatch):
    """This repo auto-deploys on push to main and Live bills per second of audio. Default off."""
    monkeypatch.delenv("AI_LIVE_ENABLED", raising=False)
    assert live_enabled() is False
    monkeypatch.setenv("AI_LIVE_ENABLED", "true")
    assert live_enabled() is True
    monkeypatch.setenv("AI_LIVE_ENABLED", "no")
    assert live_enabled() is False


def test_minting_refuses_before_touching_the_cap_when_disabled(monkeypatch):
    """The flag is checked first, so a disabled deployment never records a session or calls out."""
    monkeypatch.delenv("AI_LIVE_ENABLED", raising=False)
    called = {"claim": False}
    monkeypatch.setattr("app.live.claim_session", lambda _a: called.__setitem__("claim", True))

    with pytest.raises(LiveError) as exc:
        mint_live_token(_auth())
    assert exc.value.reason == "disabled"
    assert called["claim"] is False


def test_a_user_over_the_daily_cap_never_receives_a_credential(monkeypatch):
    """Admission runs BEFORE minting. A refused user must not end up holding a usable token."""
    monkeypatch.setenv("AI_LIVE_ENABLED", "true")
    monkeypatch.setattr(
        "app.live.claim_session",
        lambda _a: (_ for _ in ()).throw(LiveError("limit", reason="daily_limit", status=429)),
    )
    minted = {"called": False}
    monkeypatch.setattr("app.live._developer_client", lambda: minted.__setitem__("called", True))

    # OWNER, because a STAFF caller is now refused by the role gate before the cap is consulted
    # — which is itself asserted separately below.
    with pytest.raises(LiveError) as exc:
        mint_live_token(_auth(role="OWNER"))
    assert exc.value.reason == "daily_limit"
    assert minted["called"] is False


# The shape migration 031's claim_ai_usage actually returns. Worth having as a constant, because
# the previous version of these tests invented `used`/`limit` — and mint_live_token read those same
# invented keys, so the test and the code agreed with each other and neither agreed with Postgres.
# Both `sessions_used_today` and `sessions_per_day` were therefore None on every real response, and
# the daily cap was invisible in the UI until the moment it refused somebody.
def _claim_ok(ledger_id="ledger-1"):
    return {
        "allowed": True,
        "reason": "ok",
        "user_used": 1,
        "user_limit": 6,
        "org_used": 4,
        "org_limit": 150,
        "ledger_id": ledger_id,
    }


def test_missing_developer_key_is_a_clear_message_not_a_crash(monkeypatch):
    """Ephemeral tokens need a Gemini Developer API key; Vertex cannot mint them. Until that
    key exists, voice has to degrade to text with a sentence a salon employee can act on."""
    monkeypatch.setenv("AI_LIVE_ENABLED", "true")
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.setattr("app.live.claim_session", lambda _a: _claim_ok())
    monkeypatch.setattr("app.live.release_session", lambda _a, _s: True)

    with pytest.raises(LiveError) as exc:
        mint_live_token(_auth(role="OWNER"))
    assert exc.value.reason == "not_configured"
    assert "type your question" in str(exc.value)


def test_a_session_that_was_never_minted_is_given_back(monkeypatch):
    """The claim happens before the mint, so a mint that fails has spent a slot for nothing.

    This is the deployment that made the reported bug so confusing: voice switched on, no
    GEMINI_API_KEY set, and every tap consuming one of six daily sessions to reach a "voice isn't
    set up" message. Google was never even contacted.
    """
    monkeypatch.setenv("AI_LIVE_ENABLED", "true")
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.setattr("app.live.claim_session", lambda _a: _claim_ok("ledger-42"))

    released = []
    monkeypatch.setattr(
        "app.live.release_session", lambda _a, s: released.append(s) or True
    )

    with pytest.raises(LiveError):
        mint_live_token(_auth(role="OWNER"))

    assert released == ["ledger-42"]


def test_the_response_reports_the_real_daily_count(monkeypatch):
    """sessions_used_today / sessions_per_day must come from the keys the RPC really returns.

    Guards the reason a hard cap of six was a surprise: the fields existed on the response and
    were always null, so nothing in the UI could warn anybody they were close.
    """
    monkeypatch.setenv("AI_LIVE_ENABLED", "true")
    monkeypatch.setattr("app.live.claim_session", lambda _a: _claim_ok("ledger-7"))

    class _Token:
        name = "auth_tokens/abc"

    class _Client:
        class auth_tokens:  # noqa: N801 — mirrors the SDK's attribute name
            @staticmethod
            def create(config):  # noqa: ARG004
                return _Token()

    monkeypatch.setattr("app.live._developer_client", lambda: _Client())

    out = mint_live_token(_auth(role="OWNER"))
    assert out["sessions_used_today"] == 1
    assert out["sessions_per_day"] == 6
    # Handed to the browser so it can return the slot if the session never starts.
    assert out["session_id"] == "ledger-7"


def test_release_never_raises_even_when_the_ledger_is_unreachable(monkeypatch):
    """Every caller of release_session is already reporting a failure.

    A release that raised would replace "Google refused the voice session: <reason>" with a 500
    about Postgres — hiding the fault the user actually needs to see behind the bookkeeping.
    """
    def _explode(*_a, **_k):
        raise RuntimeError("no database")

    monkeypatch.setattr("app.live.ratelimit.release", _explode)
    assert release_session(_auth(role="OWNER"), "ledger-1") is False


def test_a_voice_release_can_only_refund_voice(monkeypatch):
    """The kind is fixed here, not taken from anywhere a caller could influence.

    Migration 038 checks it too, but this is where it is decided: a voice teardown must never be
    able to hand back a chat turn or — at 343 paise — an image.
    """
    calls = []
    monkeypatch.setattr(
        "app.live.ratelimit.release", lambda a, kind, lid: calls.append((kind, lid)) or True
    )
    assert release_session(_auth(role="OWNER"), "ledger-9") is True
    assert calls == [("voice_session", "ledger-9")]


# ── The locked instruction ──────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("role", ["STAFF", "APPRENTICE"])
def test_voice_refuses_staff_before_spending_anything(role, monkeypatch):
    """Role is checked BEFORE the usage claim.

    Ordering matters for a reason that is easy to miss: if admission ran first, a stylist who is
    not allowed voice at all would still burn a slot from their salon's monthly allowance every
    time they tapped the mic.
    """
    monkeypatch.setenv("AI_LIVE_ENABLED", "true")
    spent = {"claimed": False}
    monkeypatch.setattr("app.live.claim_session", lambda _a: spent.__setitem__("claimed", True))

    with pytest.raises(LiveError) as exc:
        mint_live_token(_auth(role=role))

    assert exc.value.reason == "not_permitted"
    assert exc.value.status == 403
    assert spent["claimed"] is False
    # Points them at the thing that actually answers their question.
    assert "My pay" in str(exc.value)


def test_session_ceiling_reflects_the_measured_rates():
    """45s, not the 180s this started as.

    Live re-bills the whole session context every turn, so cost grows with the SQUARE of length —
    90s is ~4× 45s, not 2×. On gemini-3.1-flash-live-preview a 180s session is ~₹0.90 against a
    ₹199/month plan. If someone raises this, they should have new rate measurements in hand.
    """
    from app.live import MAX_SESSION_SECONDS
    assert MAX_SESSION_SECONDS <= 60


def test_live_model_has_published_pricing():
    """Guards against silently moving to an unvetted model.

    Allows gemini-3.1-flash-live-preview ($0.75/1M in, $4.50/1M out) or native-audio models.
    """
    from app.live import _LIVE_MODEL
    assert "native-audio" in _LIVE_MODEL or "gemini-3.1-flash-live-preview" in _LIVE_MODEL


def test_no_output_language_is_pinned_by_default():
    """Unset means "answer in whatever they asked in", which is the entire point of a trilingual
    counter and the only setting under which Hinglish/Marathi-English code-switching can work.

    GEMINI_LIVE_LANGUAGE exists as an escape hatch: the current model is half-cascade, so its reply
    language is decided by a TTS stage that may fall back to en-US rather than by the model hearing
    Marathi. But it pins ONE language for everybody — hi-IN fixes the Hindi speaker by breaking the
    Marathi one. So a value committed as the default is a regression, not a configuration change.
    """
    from app.live import _LIVE_LANGUAGE
    assert _LIVE_LANGUAGE == ""


def test_instruction_forbids_the_model_producing_numbers():
    """Frozen into the ephemeral token, so the browser cannot re-instruct the agent. These are
    the sentences that keep invariant I1 alive once the model is speaking freely."""
    text = LIVE_SYSTEM_INSTRUCTION
    assert "Every figure must come from a tool call" in text
    assert "spoken_text" in text
    # The ₹0 trap, spelled out where the model will actually read it.
    assert "do NOT say they earned zero" in text
    # Language, since staff access across en/hi/mr is the point of the feature.
    for lang in ("Hindi", "Marathi", "English"):
        assert lang in text


def test_instruction_routes_own_pay_to_the_self_scoped_tool():
    assert "get_my_salary" in LIVE_SYSTEM_INSTRUCTION
    assert "named colleague" in LIVE_SYSTEM_INSTRUCTION


def test_instruction_resolves_the_translate_versus_verbatim_conflict():
    """Two rules in this instruction pull opposite ways and the resolution must stay explicit.

    "Reply in the language they spoke to you in" and "say `spoken_text`, do not rephrase it"
    cannot both be obeyed literally, because `spoken_text` is composed in English in Python
    (tools/salary.py, tools/team_salary.py). A model left to resolve that on its own will
    sometimes resolve it as "restate the numbers in my own words", which is precisely what
    invariant I1 forbids — and for a Hindi or Marathi reply digitLint.ts cannot catch it, because
    it deliberately passes spoken number WORDS.

    So the instruction has to say which half gives way: translate the sentence, carry the figures
    across untouched. If this assertion fails, someone shortened that rule out.
    """
    text = LIVE_SYSTEM_INSTRUCTION
    assert "translate" in text.lower()
    # The figures are the part that must not move.
    assert "unrounded" in text
    assert "none dropped" in text


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))
