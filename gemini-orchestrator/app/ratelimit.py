"""AI usage limits — the meter on the pipe.

Reference: salon-erp-base/docs/migrations/031_ai_usage_limits.sql.

WHY THIS EXISTS SEPARATELY FROM THE PLAN AND ROLE GATES
--------------------------------------------------------------------------------------------
Three different questions, three different mechanisms, and conflating them is how one of them
ends up missing:

    role gate    →  MAY this person use the assistant at all?      (OWNER/MANAGER only)
    plan gate    →  MAY they ask about customers?                  (Full only)
    THIS FILE    →  HOW MANY times, and what has it cost us?

Turning off a tool does not bound spend. A prompt with zero tools still bills its full input
context, and a voice session bills per second of audio whether it calls anything or not. The
expensive thing is the model turn, not the tool.

WHY THE NUMBERS LIVE HERE AND NOT IN SQL
--------------------------------------------------------------------------------------------
Model prices move, sometimes monthly. A limit that needs a database migration to change is a
limit that stays wrong. So Postgres owns the counting (atomic, shared across Cloud Run
instances, unreachable from a client) and this module owns the policy.

Every number is overridable by env var, so a salon melting your bill can be throttled with a
Cloud Run variable rather than a deploy.

PRICES BELOW WERE CHECKED 2026-08-11 (ai.google.dev/pricing, cloud.google.com/vertex-ai pricing)
--------------------------------------------------------------------------------------------
They are used ONLY to write est_cost_paise into the ledger, so you can ask which salons are
unprofitable before the Google bill arrives. Nothing gates on them, and they being slightly
stale degrades a report rather than breaking a limit.

    gemini-3.5-flash-lite (chat)      $0.30 /1M in   ·  $2.50 /1M out  ·  $0.03 /1M cached in
                                      ^ identical to the gemini-2.5-flash this replaced, which
                                        is why the swap needed no change to any figure below.
                                        gemini-3.6-flash ($1.50/$7.50) would be ~53 paise a
                                        turn — ~Rs.1,060/month against an Rs.800 plan at the
                                        FULL ceiling — and would break the 60%-of-revenue
                                        assertion in test_ratelimit.py. Do not swap it in
                                        without re-deriving every limit here.
    gemini-live-2.5-flash (voice)      $3.00 /1M audio in  ·  $12.00 /1M audio out
                                      25 audio tokens per second
                                      ^ AND THIS WENT BACKWARDS. It briefly ran on
                                        gemini-3.1-flash-live-preview at $0.75/$4.50, which was
                                        roughly a third the price and moved the voice estimate from
                                        37 paise to 13. That model is NOT usable on Vertex — it is
                                        allowlist-only there — and voice had to move to Vertex
                                        because the Gemini Developer API account it was billing to
                                        had no credit on it, so every session was refused outright.
                                        A working feature at 37 paise beats a refused one at 13.
                                        See app/live.py's model note for the verbatim refusal.
                                        These are the AUDIO rates specifically, not blended text
                                        rates — which removes the caveat that sat here before:
                                        Live bills audio in above text in, and this is that number.
    gemini-2.5-flash-image            ~$0.039 per image

THE LIVE BILLING TRAP, WHICH IS WHY VOICE CAPS ARE SO TIGHT
--------------------------------------------------------------------------------------------
Google, verbatim: "You are charged per turn for all tokens present in the Session Context
Window. The Session Context Window includes new tokens (current turn) + all accumulated tokens
from previous turns."

Every turn re-bills the whole conversation, so cost grows with roughly the SQUARE of session
length. A 3× longer chat is not 3× the price. That is why MAX_SESSION_SECONDS matters far more
than the per-second rate, and why it is 45 rather than the 180 this started as.

The arithmetic, at 25 audio tokens/second and $3.00/$12.00 per 1M, with 15-second turns
(~6s of question = 150 tokens, ~9s of answer = 225 tokens). Note what the INPUT column does —
each turn pays for every token spoken so far, by either side:

                        in (billed)   out    cumulative $
    turn 1                      150   225         0.00315
    turn 2      150+225+150 =   525   225         0.00743
    turn 3      525+225+150 =   900   225         0.01283   <- 45s ends here
    ...
    turn 6                    2,025   225         0.03578   <- 90s
    turn 12                   4,275   225         0.11205   <- 180s

    a 20s single exchange   ≈ ₹0.37   (this is the ledger's estimate, _EST_COST_PAISE below)
    45s, three turns        ≈ ₹1.13   rounded UP to ₹1.20 everywhere below, because rounding a
                                      cost ceiling downwards is the wrong direction to be wrong in
    90s, six turns          ≈ ₹3.15   — 2.8× the cost for 2× the time
    180s, twelve turns      ≈ ₹9.86   — nearly 9× the cost for 4× the time

At the original 12 sessions/user/day and the original 180s cap that is ~₹3,600 per user per month
against a ₹199 plan — eighteen times the revenue. Both of those numbers moved for this reason, and
the square law is why the DURATION cap did most of the work: 45s is not a quarter of 180s' cost,
it is a ninth. (This block used to say ₹2.52 for 180 seconds, which was a linear extrapolation of
the 20s figure — i.e. it assumed away the exact effect the paragraph above it describes. It read
as measured, which is worse than reading as a guess.)

These figures are back to what they were before the brief spell on the 3.1 preview, because the
price is. The numbers below were set from published rates, not from intuition.
"""
from __future__ import annotations

import logging
import os
from typing import Any, Optional

from .auth import AuthContext
from .supa import client_from_state, plan_from_state, tenant_client

logger = logging.getLogger("hivance.orchestrator.ratelimit")

# ── Rupee conversion, for the cost estimate only ─────────────────────────────────────────────
# Deliberately a constant and deliberately approximate: this feeds a "which salon is expensive"
# report, not an invoice. Bump it when it drifts enough to matter.
USD_TO_INR = 88.0


def _int_env(name: str, default: int) -> int:
    """Env int that can never break import. See the same reasoning in app/live.py."""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        logger.warning("%s=%r is not an integer; using %d.", name, raw, default)
        return default


# ── The policy table ────────────────────────────────────────────────────────────────────────
#
# (user_daily, org_monthly). -1 means unlimited; 0 means not available on this plan.
#
# Worst-case monthly spend if a salon saturates every ceiling, at the prices above:
#
#   Counter (₹199):  400 chat × ₹0.12  = ₹48
#                     40 voice × ₹0.37 = ₹15
#                      0 images        = ₹0
#                      0 rebooks       = ₹0     →  ~₹63   (32% of revenue)
#
#   Full (₹800):    2000 chat × ₹0.12  = ₹240
#                    150 voice × ₹0.37 = ₹56
#                     30 images × ₹3.43 = ₹103
#                    400 rebooks × ₹0.12 = ₹48  →  ~₹446  (56% of revenue)
#
# Those use the TYPICAL voice session, and that is what test_ratelimit.py's 60%-of-revenue
# assertion checks. THE 45-SECOND WORST CASE NO LONGER FITS INSIDE IT, and that is a real change
# rather than a rounding one: if every session ran the full 45s at ₹1.20, Counter would be ~₹96
# (48%) and Full ~₹523 (65%). On the 3.1 preview those were 33% and 51%.
#
# So the headroom that made the FULL voice ceiling of 150 comfortable is gone. It is still
# profitable — 65% of revenue on a scenario where an owner maxes out every session at full
# duration every month — but it is no longer obviously safe, and lowering AI_LIMIT_FULL_VOICE_MONTH
# to 100 would put it back at ~58%. That is a pricing decision, not a code one, so it is written
# down here rather than made here.
#
# The ORG MONTHLY number is the one doing the real work. A per-user daily cap multiplies by
# headcount, so it bounds nothing on its own — and with AI restricted to OWNER/MANAGER that
# multiplier is 1–2 rather than 6, which is what makes these numbers survivable at all.
#
# 'rebook_suggest' IS THE EXCEPTION TO THAT LAST SENTENCE, and it is the reason its ceilings look
# conservative next to chat's. It is the one AI action a STYLIST can take (app/rebook.py explains
# why: the feature happens at the chair, and the person at the chair is usually STAFF), so its
# per-user daily cap really does multiply by headcount — 6 people × 30 = 180 possible presses a
# day against an org month of 400. The ORG number is therefore the only one bounding this kind,
# by design, and 400 is not a round number: it is the largest value that keeps
# test_org_monthly_ceilings_stay_inside_plan_revenue under its 60% bar (680 would hit exactly
# 60.0% and fail). Raising it is a pricing decision and that test is where it should be argued.
_LIMITS: dict[str, dict[str, tuple[int, int]]] = {
    "BILLING_ONLY": {
        "chat":          (_int_env("AI_LIMIT_COUNTER_CHAT_DAY", 30),
                          _int_env("AI_LIMIT_COUNTER_CHAT_MONTH", 400)),
        "voice_session": (_int_env("AI_LIMIT_COUNTER_VOICE_DAY", 3),
                          _int_env("AI_LIMIT_COUNTER_VOICE_MONTH", 40)),
        # Marketing images need campaigns and WhatsApp to send them through. A Counter salon has
        # neither, so this is 0 on capability grounds, not cost.
        "image":         (0, 0),
        # Rebooking suggestions need appointments and customer history, and migration 027's
        # RESTRICTIVE policy gives a Counter session zero rows from both. So this is 0 on
        # capability grounds too — and it doubles as the plan gate: claim() turns a 0 into
        # "That isn't included in your plan" before app/rebook.py reaches the model.
        "rebook_suggest": (0, 0),
    },
    "FULL": {
        "chat":          (_int_env("AI_LIMIT_FULL_CHAT_DAY", 100),
                          _int_env("AI_LIMIT_FULL_CHAT_MONTH", 2000)),
        "voice_session": (_int_env("AI_LIMIT_FULL_VOICE_DAY", 6),
                          _int_env("AI_LIMIT_FULL_VOICE_MONTH", 150)),
        "image":         (_int_env("AI_LIMIT_FULL_IMAGE_DAY", 10),
                          _int_env("AI_LIMIT_FULL_IMAGE_MONTH", 30)),
        "rebook_suggest": (_int_env("AI_LIMIT_FULL_REBOOK_DAY", 30),
                           _int_env("AI_LIMIT_FULL_REBOOK_MONTH", 400)),
    },
}

# ── Cost estimates, in paise, per action ────────────────────────────────────────────────────
#
# Coarse on purpose. A real per-turn figure needs the token counts, which only exist after the
# turn has run — and a limit that could only be checked afterwards would be no limit. These are
# typical-case, written before the action, and are for attribution rather than billing.
#
#   chat:  ~3,000 input tokens (7k-char prompt + tool declarations + history) + ~200 output
#          3000 × $0.30/1M + 200 × $2.50/1M = $0.0014 ≈ ₹0.12 ≈ 12 paise
#   voice: a typical short exchange, ~8s in + ~12s out at 25 audio tok/s
#          200 × $3.00/1M + 300 × $12.00/1M = $0.0042 ≈ ₹0.37 ≈ 37 paise
#   image: $0.039 ≈ ₹3.43 ≈ 343 paise
#   rebook_suggest: ~2,800 input tokens (history + service menu + open slots for 3 dates, and no
#          tool declarations or conversation to carry) + ~120 output under a response_schema
#          2800 × $0.30/1M + 120 × $2.50/1M = $0.0011 ≈ ₹0.10 — recorded as 12, the same as
#          chat, because rounding a cost estimate DOWN is the wrong direction to be wrong in and
#          the two run on the same model. If app/rebook.py ever stops sharing GEMINI_MODEL's
#          price, this needs its own arithmetic rather than chat's number.
#
# The voice figure is DERIVED FROM _LIVE_MODEL's rates in app/live.py. Changing the model without
# re-deriving this is how the ledger starts lying about which salons are expensive — the constant
# there says the same thing pointing back here.
_EST_COST_PAISE: dict[str, int] = {
    "chat": 12,
    "voice_session": 37,
    "image": 343,
    "rebook_suggest": 12,
}

# What a voice session costs if it runs the FULL app/live.py deadline instead of the typical 20s.
#
# Not used for the ledger — nothing knows the duration before the session, which is why the entry
# above is the typical case. It exists because this number is the one that decides whether the
# ceilings are safe, and it was prose in three files before it was a constant. The worst-case block
# above is derived from it, and so is test_ratelimit.py's profitability guard; live.py cites it in
# claim_session's fail-closed reasoning.
#
# ₹1.13 from the turn-by-turn table in this module's header, rounded UP. Re-derive it if
# MAX_SESSION_SECONDS or the audio rates move — it does not scale linearly with either.
_EST_MAX_SESSION_PAISE = 120

# What to call each kind when telling an owner they have run out of it.
#
# This used to be inline in claim() as `"assistant" if kind == "chat" else "voice"`, which was
# correct while there were exactly two metered routes and silently wrong the moment there were
# three: a stylist over the rebooking cap would have been told they had reached "today's voice
# limit", on a feature that never opens a microphone. A dict makes the omission visible — a kind
# missing from here falls back to a generic noun rather than borrowing another feature's.
_KIND_NOUNS: dict[str, str] = {
    "chat": "assistant",
    "voice_session": "voice",
    "image": "image",
    "rebook_suggest": "booking suggestion",
}


class RateLimitError(Exception):
    """Over a ceiling. The message is written for a salon owner, not an operator."""

    def __init__(self, message: str, *, reason: str, retry_scope: str):
        super().__init__(message)
        self.reason = reason
        # 'day' | 'month' — the app can say "try tomorrow" vs "try next month".
        self.retry_scope = retry_scope
        self.status = 429


def limits_for(plan_code: Optional[str], kind: str) -> tuple[int, int]:
    """(user_daily, org_monthly) for a plan and kind.

    An unrecognised plan falls back to FULL's limits rather than to zero: a plan value this
    module does not know about belongs to a salon that is paying for something, and throttling
    them to nothing because of a naming mismatch is the worse error.
    """
    plan = (plan_code or "FULL").strip().upper()
    table = _LIMITS.get(plan) or _LIMITS["FULL"]
    return table.get(kind, (0, 0))


def claim(auth: AuthContext, kind: str, *, fail_open: bool = True) -> dict:
    """Record one AI action against both ceilings, or raise RateLimitError.

    Counting happens in Postgres (migration 031) because Cloud Run runs many instances with
    min-instances 0 — an in-process counter would reset on every cold start and be per-instance
    besides, which is not a limit, it is the appearance of one.

    `fail_open` decides what happens when the LEDGER ITSELF is unreachable, and it is a
    parameter rather than a comment because getting it wrong is silent:

      True  (chat, images) — allow. An unmetered chat turn costs ~₹0.12, so a counting outage
            costing rupees beats taking the assistant away from every salon at once.
      False (voice)        — refuse. A voice session runs to ~₹1.20 with no ceiling on how many,
            so an unaccountable session is worse than an unavailable one. Note the reason is the
            MISSING CEILING, not the unit price: this was still the right call during the spell on
            a model a third the price, because nothing else bounds a session once the ledger is
            blind.

    This was originally a docstring claim in live.claim_session while the code did the opposite,
    because the exception never escaped this function. A test caught it; the fix was to make the
    policy an argument the caller has to state.
    """
    user_daily, org_monthly = limits_for(auth.plan_code, kind)

    if user_daily == 0 or org_monthly == 0:
        raise RateLimitError(
            "That isn't included in your plan.",
            reason="not_in_plan",
            retry_scope="month",
        )

    client = tenant_client(auth.token)
    try:
        res = client.rpc(
            "claim_ai_usage",
            {
                "p_kind": kind,
                "p_user_daily_limit": user_daily,
                "p_org_monthly_limit": org_monthly,
                "p_est_cost_paise": _EST_COST_PAISE.get(kind, 0),
            },
        ).execute()
    except Exception as exc:
        if not fail_open:
            logger.warning("claim_ai_usage unavailable for kind=%s; REFUSING: %s", kind, exc)
            raise
        logger.warning("claim_ai_usage unavailable for kind=%s; allowing: %s", kind, exc)
        return {"allowed": True, "reason": "ledger_unavailable"}

    payload = res.data if isinstance(res.data, dict) else (res.data or [{}])[0]
    return _interpret(payload, _KIND_NOUNS.get(kind, "AI"))


def _interpret(payload: dict, kind: str) -> dict:
    """Shared refusal wording, so a route and a tool never phrase the same limit differently."""
    if payload.get("allowed"):
        return payload
    if payload.get("reason") == "org_monthly":
        raise RateLimitError(
            f"Your salon has used up this month's {kind} allowance. It resets on the 1st.",
            reason="org_monthly",
            retry_scope="month",
        )
    raise RateLimitError(
        f"You've reached today's {kind} limit. It resets tomorrow morning.",
        reason="user_daily",
        retry_scope="day",
    )


def release(auth: AuthContext, kind: str, ledger_id: Optional[str]) -> bool:
    """Give back one claimed action that then never happened.

    WHY THIS IS NEEDED AT ALL, GIVEN claim() IS DELIBERATELY UP-FRONT
    ----------------------------------------------------------------------------------------
    A voice session has to be metered BEFORE the token is minted — a refused user must never
    end up holding a working Live credential. But minting a token is not starting a session.
    Between the two sits the microphone permission prompt, a WebSocket handshake, and Gemini's
    own validation of the locked constraints, and any of them can fail.

    Without this, every one of those failures costs a slot. Voice is 6/day on FULL and 3 on
    Counter, so a voice feature that is broken for ANY reason reads to the owner as "you have
    reached your limit" within five taps — on a feature they have never heard speak. That was
    reported as the limit message appearing out of nowhere, and it was the more visible half of
    the bug.

    The rule this restores: a session that never reached `setupComplete` billed Google nothing,
    so it must not cost the salon anything either.

    WHY IT RETURNS A BOOL AND NEVER RAISES
    ----------------------------------------------------------------------------------------
    Every caller is already on a failure path. A release that raises would replace "voice could
    not start, here is why" with a 500 about the ledger, which hides the fault the user actually
    needs to see. False means "nothing was given back" — including the legitimate case of a
    second release for the same session, which migration 038 answers with released=false rather
    than an error.

    Deploy order tolerance: the RPC is missing until 038 is applied by hand, which raises
    PGRST202 here. That is caught with everything else and logged, so a deploy that lands
    before the migration merely keeps the old (wrong) accounting instead of breaking voice.
    """
    if not ledger_id:
        return False

    try:
        # Client construction is inside the try as well: this runs on paths that are already
        # failing, and a missing SUPABASE_URL must not turn "voice could not start" into a
        # traceback about the ledger.
        res = tenant_client(auth.token).rpc(
            "release_ai_usage",
            {"p_kind": kind, "p_ledger_id": ledger_id},
        ).execute()
    except Exception as exc:
        logger.warning("release_ai_usage failed for kind=%s: %s", kind, exc)
        return False

    payload = res.data if isinstance(res.data, dict) else (res.data or [{}])[0]
    released = bool(payload.get("released"))
    if not released:
        # Not an error, but worth a line: a release that finds nothing is either a duplicate or
        # an id that has aged past the window, and a run of them means a client bug.
        logger.info("release_ai_usage matched no row for kind=%s id=%s", kind, ledger_id)
    return released


def claim_image_for_state(state: Any) -> dict:
    """Meter one image generation from inside a tool.

    A separate entry point because image generation is reached through the agent loop rather than
    a dedicated route, so what is available is ADK's `temp:` state, not an AuthContext. Same
    ledger, same ceilings, same wording — only the identity source differs.
    """
    user_daily, org_monthly = limits_for(plan_from_state(state), "image")

    if user_daily == 0 or org_monthly == 0:
        raise RateLimitError(
            "Marketing images come with the Full plan.",
            reason="not_in_plan",
            retry_scope="month",
        )

    client = client_from_state(state)
    res = client.rpc(
        "claim_ai_usage",
        {
            "p_kind": "image",
            "p_user_daily_limit": user_daily,
            "p_org_monthly_limit": org_monthly,
            "p_est_cost_paise": _EST_COST_PAISE["image"],
        },
    ).execute()

    payload = res.data if isinstance(res.data, dict) else (res.data or [{}])[0]
    return _interpret(payload, "image")
