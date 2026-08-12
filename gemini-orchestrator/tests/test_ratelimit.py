"""app/ratelimit.py — the per-plan ceilings and the fail-open/fail-closed split.

Reference: salon-erp-base/docs/migrations/031_ai_usage_limits.sql.

The counting itself is Postgres's job and is verified by migration 031's own verification block
(it needs two real sessions and a clock). What is tested here is the POLICY: which limits apply
to which plan, what happens when the ledger is unreachable, and that a refusal never records
usage it did not grant.

Run: python -m pytest gemini-orchestrator/tests/test_ratelimit.py -q
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import ratelimit  # noqa: E402
from app.auth import AuthContext  # noqa: E402


def _auth(plan="BILLING_ONLY", role="OWNER"):
    return AuthContext(
        token="tok", user_id="u1", org_id="o1", branch_id="b1", role=role, plan_code=plan
    )


class _Rpc:
    def __init__(self, payload):
        self._payload = payload

    def execute(self):
        return type("Res", (), {"data": self._payload})()


class _Client:
    def __init__(self, payload=None, raises=False):
        self._payload = payload or {"allowed": True, "reason": "ok"}
        self._raises = raises
        self.calls = []

    def rpc(self, name, params):
        if self._raises:
            raise RuntimeError("ledger unreachable")
        self.calls.append((name, params))
        return _Rpc(self._payload)


# ── The policy table ────────────────────────────────────────────────────────────────────────


def test_counter_is_tighter_than_full_on_every_kind():
    for kind in ("chat", "voice_session"):
        c_day, c_month = ratelimit.limits_for("BILLING_ONLY", kind)
        f_day, f_month = ratelimit.limits_for("FULL", kind)
        assert c_day <= f_day, kind
        assert c_month <= f_month, kind


def test_images_are_zero_on_counter():
    """Not a cost decision — Counter has no campaigns and no WhatsApp to send an image through."""
    assert ratelimit.limits_for("BILLING_ONLY", "image") == (0, 0)


def test_unknown_plan_falls_back_to_full_not_to_zero():
    """A plan string this module doesn't recognise belongs to a salon that IS paying for
    something. Throttling them to nothing over a naming mismatch is the worse error."""
    assert ratelimit.limits_for("SOMETHING_NEW", "chat") == ratelimit.limits_for("FULL", "chat")
    assert ratelimit.limits_for(None, "chat") == ratelimit.limits_for("FULL", "chat")


def test_unknown_kind_is_refused_rather_than_unlimited():
    """A typo'd kind must not become an uncapped one."""
    assert ratelimit.limits_for("FULL", "video_generation") == (0, 0)


def test_org_monthly_ceilings_stay_inside_plan_revenue():
    """The guard rail on this file's own numbers.

    Worst-case saturation must stay meaningfully below what the plan charges — otherwise a heavy
    salon is sold at a loss. If a future edit raises a ceiling past this, that is a pricing
    decision and should fail here first.

    This is the TYPICAL-case bar. The full-duration case is graded separately below, against a
    looser threshold, because it no longer fits inside 60% — see that test.

    Prices are READ FROM the module rather than restated here. They used to be a hardcoded copy,
    and that copy went stale the moment the Live model changed: it still charged 37 paise a voice
    session while ratelimit.py had been re-derived to 13 for gemini-3.1-flash-live-preview. A test
    grading the ceilings against prices the product no longer pays is worse than no test, because
    it still passes. Deriving them means a future price change can only make this more accurate.
    (The model has since moved again, back to 37 — the 3.1 preview is allowlist-only on Vertex. The
    point stands in both directions, which is why nothing here is written down twice.)
    """
    prices = {kind: paise / 100 for kind, paise in ratelimit._EST_COST_PAISE.items()}
    revenue = {"BILLING_ONLY": 199.0, "FULL": 800.0}

    # Without this the test above is vacuous at zero: a price accidentally set to 0 would make
    # every ceiling look free and this assertion would pass for the wrong reason.
    assert prices and all(p > 0 for p in prices.values()), prices

    for plan, monthly_revenue in revenue.items():
        worst = sum(
            ratelimit.limits_for(plan, kind)[1] * rupees for kind, rupees in prices.items()
        )
        assert worst < monthly_revenue * 0.6, f"{plan}: ₹{worst:.0f} of ₹{monthly_revenue:.0f}"


def test_the_full_duration_worst_case_is_still_profitable():
    """The scenario the 60% bar above does NOT cover, and which stopped being comfortable.

    Voice had to move from the Gemini Developer API to Vertex — the Developer account had no
    prepayment credit, so every session was refused outright and the feature had never worked. The
    only Live model GA on Vertex costs four times the allowlist-only preview it replaced, so a
    session went from 13 paise to 37 and a FULL-duration one from ~₹0.42 to ~₹1.20.

    At the typical figure the ceilings still clear 60% with room. At the full 45 seconds every time
    they do not: Counter lands near 48% and FULL near 65%, where the same scenario used to be 33%
    and 51%. That is a real loss of headroom, not a rounding change.

    So this test grades the harsh scenario against a harsher-but-honest bar: it must stay
    PROFITABLE. 65% of revenue for a salon that maxes out every session at full length every month
    is a thin margin somebody chose; 100% is selling at a loss, and no future edit should be able to
    reach it without failing here first. Dropping AI_LIMIT_FULL_VOICE_MONTH to 100 returns FULL to
    ~58% and is the lever if the bill bites — a pricing decision, deliberately not made in code.
    """
    voice_worst = ratelimit._EST_MAX_SESSION_PAISE / 100
    others = {
        kind: paise / 100
        for kind, paise in ratelimit._EST_COST_PAISE.items()
        if kind != "voice_session"
    }
    assert voice_worst > ratelimit._EST_COST_PAISE["voice_session"] / 100, (
        "the full-duration estimate must exceed the typical one, or this test is vacuous"
    )

    for plan, monthly_revenue in {"BILLING_ONLY": 199.0, "FULL": 800.0}.items():
        worst = ratelimit.limits_for(plan, "voice_session")[1] * voice_worst
        worst += sum(ratelimit.limits_for(plan, k)[1] * r for k, r in others.items())
        share = worst / monthly_revenue
        assert share < 1.0, f"{plan}: ₹{worst:.0f} of ₹{monthly_revenue:.0f} ({share:.0%})"


# ── Claiming ────────────────────────────────────────────────────────────────────────────────


def test_allowed_claim_passes_the_right_limits_through(monkeypatch):
    client = _Client()
    monkeypatch.setattr(ratelimit, "tenant_client", lambda _t: client)

    ratelimit.claim(_auth(plan="FULL"), "chat")

    name, params = client.calls[0]
    assert name == "claim_ai_usage"
    assert params["p_kind"] == "chat"
    assert (params["p_user_daily_limit"], params["p_org_monthly_limit"]) == \
        ratelimit.limits_for("FULL", "chat")
    # A cost estimate is always written, so "which salons are expensive" is answerable before
    # the Google bill rather than after.
    assert params["p_est_cost_paise"] > 0


def test_zero_limit_refuses_without_even_asking_postgres(monkeypatch):
    """Counter + image. No point spending a round trip on a question with one answer."""
    client = _Client()
    monkeypatch.setattr(ratelimit, "tenant_client", lambda _t: client)

    with pytest.raises(ratelimit.RateLimitError) as exc:
        ratelimit.claim(_auth(plan="BILLING_ONLY"), "image")

    assert exc.value.reason == "not_in_plan"
    assert client.calls == []


def test_daily_and_monthly_refusals_are_distinguishable(monkeypatch):
    """The app needs to say "try tomorrow" or "resets on the 1st" — not just "no"."""
    monkeypatch.setattr(
        ratelimit, "tenant_client",
        lambda _t: _Client({"allowed": False, "reason": "user_daily"}),
    )
    with pytest.raises(ratelimit.RateLimitError) as exc:
        ratelimit.claim(_auth(), "chat")
    assert exc.value.retry_scope == "day"
    assert exc.value.status == 429

    monkeypatch.setattr(
        ratelimit, "tenant_client",
        lambda _t: _Client({"allowed": False, "reason": "org_monthly"}),
    )
    with pytest.raises(ratelimit.RateLimitError) as exc:
        ratelimit.claim(_auth(), "chat")
    assert exc.value.retry_scope == "month"


def test_refusal_messages_are_written_for_a_salon_owner(monkeypatch):
    """No status codes, no jargon, and it always says when they can try again."""
    monkeypatch.setattr(
        ratelimit, "tenant_client",
        lambda _t: _Client({"allowed": False, "reason": "org_monthly"}),
    )
    with pytest.raises(ratelimit.RateLimitError) as exc:
        ratelimit.claim(_auth(), "chat")

    msg = str(exc.value)
    assert "1st" in msg
    for jargon in ("429", "rate limit", "quota", "RateLimitError"):
        assert jargon not in msg


def test_chat_fails_OPEN_when_the_ledger_is_unreachable(monkeypatch):
    """A counting outage must not take the assistant away from every salon.

    Deliberately the opposite of voice (below): an unmetered chat turn costs ~₹0.12, so a few
    unmetered minutes costs rupees. Different blast radius, different default.
    """
    monkeypatch.setattr(ratelimit, "tenant_client", lambda _t: _Client(raises=True))

    out = ratelimit.claim(_auth(), "chat")
    assert out["allowed"] is True
    assert out["reason"] == "ledger_unavailable"


def test_voice_fails_CLOSED_when_the_ledger_is_unreachable(monkeypatch):
    """A voice session runs to ~₹1.20 with no ceiling on how many, so an unaccountable session is
    worse than an unavailable one. The missing ceiling is the reason, not the unit price — this
    stayed right through the spell on a model a third the price, and must keep failing closed
    however cheap Live gets."""
    from app import live

    monkeypatch.setattr(
        ratelimit, "tenant_client",
        lambda _t: _Client(raises=True),
    )
    with pytest.raises(live.LiveError) as exc:
        live.claim_session(_auth(role="OWNER"))
    assert exc.value.reason == "cap_unavailable"
    assert exc.value.status == 503


# ── Releasing ───────────────────────────────────────────────────────────────────────────────
#
# The other half of an up-front claim. Voice is metered before Google is contacted — a user over
# their limit must not be able to open a session at all — so everything that fails afterwards
# (Gemini refusing the setup, a depleted billing account, a handshake that times out) spends a
# session Google was never asked to bill. At three a day on Counter, that turns any voice fault into
# a "you've reached your limit" message, which is what was reported.
#
# app/live.py's run_live_session is now the only caller that matters, and it keys the refund on
# whether connect() returned — something this process observes directly and a browser could only
# assert. Migration 038's four guarding predicates stay anyway; the endpoint is still reachable by
# a service-worker-cached bundle mid-rollout.


def test_release_asks_for_exactly_one_row_of_one_kind(monkeypatch):
    client = _Client({"released": True})
    monkeypatch.setattr(ratelimit, "tenant_client", lambda _t: client)

    assert ratelimit.release(_auth(), "voice_session", "ledger-3") is True

    name, params = client.calls[0]
    assert name == "release_ai_usage"
    # Both parameters matter: keyed by id it can only ever undo the one claim it names, and keyed by
    # kind a voice teardown cannot quietly refund an image at 343 paise.
    assert params == {"p_kind": "voice_session", "p_ledger_id": "ledger-3"}


def test_release_without_an_id_never_touches_postgres(monkeypatch):
    """Null until migration 038 is applied by hand — a normal state for a while in this project,
    where migrations are run separately from the deploy that needs them."""
    client = _Client({"released": True})
    monkeypatch.setattr(ratelimit, "tenant_client", lambda _t: client)

    assert ratelimit.release(_auth(), "voice_session", None) is False
    assert client.calls == []


def test_release_reports_failure_instead_of_raising(monkeypatch):
    """Callers are already handling a failure. An exception here would replace "Google refused the
    voice session: <reason>" with a traceback about the ledger, hiding the fault that matters.

    Covers the pre-038 deploy too: the RPC does not exist yet, PostgREST answers PGRST202, and
    voice must keep working with the old (over-strict) accounting rather than erroring."""
    monkeypatch.setattr(ratelimit, "tenant_client", lambda _t: _Client(raises=True))
    assert ratelimit.release(_auth(), "voice_session", "ledger-3") is False


def test_a_release_that_matched_nothing_is_false_not_an_error(monkeypatch):
    """Migration 038 answers a duplicate or expired release with released=false. A second call is
    a normal thing to happen — a refused session produces an error event, a close event and
    sometimes a timeout, and more than one of those legitimately tries to give the slot back."""
    monkeypatch.setattr(ratelimit, "tenant_client", lambda _t: _Client({"released": False}))
    assert ratelimit.release(_auth(), "voice_session", "ledger-3") is False


# ── Env overrides ───────────────────────────────────────────────────────────────────────────


def test_a_bad_env_override_cannot_break_import():
    """Same hazard as app/live.py: main.py imports this module, so a ValueError at module scope
    would 500 every endpoint including ones with nothing to do with limits."""
    assert ratelimit._int_env("NOT_SET_ANYWHERE", 7) == 7

    import os
    os.environ["_RL_TEST_BAD"] = "thirty"
    try:
        assert ratelimit._int_env("_RL_TEST_BAD", 30) == 30
    finally:
        del os.environ["_RL_TEST_BAD"]


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))
