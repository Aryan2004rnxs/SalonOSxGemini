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
    gemini-3.1-flash-live-preview     $0.75 /1M in   ·  $4.50 /1M out
                                      25 audio tokens per second
                                      ^ replaced the 2.5 native-audio preview ($3.00/$12.00),
                                        which is where every voice figure below used to come from.
                                        Roughly a third the price, so the voice estimate moved 37
                                        paise -> 13 and the worst cases below came down with it.
                                        CAVEAT worth knowing before trusting 13 paise: these are
                                        the blended rates as published, and some Live models bill
                                        AUDIO input above text input. If audio in turns out to be
                                        priced separately, this one figure needs re-deriving — it
                                        only feeds the ledger, so a stale value skews a report and
                                        gates nothing (see below).
    gemini-2.5-flash-image            ~$0.039 per image

THE LIVE BILLING TRAP, WHICH IS WHY VOICE CAPS ARE SO TIGHT
--------------------------------------------------------------------------------------------
Google, verbatim: "You are charged per turn for all tokens present in the Session Context
Window. The Session Context Window includes new tokens (current turn) + all accumulated tokens
from previous turns."

Every turn re-bills the whole conversation, so cost grows with roughly the SQUARE of session
length. A 3× longer chat is not 3× the price. That is why MAX_SESSION_SECONDS matters far more
than the per-second rate, and why it is 45 rather than the 180 this started as:

    a 20s "what's my salary?" exchange   ≈ ₹0.13
    a 45s three-turn follow-up           ≈ ₹0.44
    180 seconds                          ≈ ₹0.90

At the original 12 sessions/user/day that would be up to ~₹320 per user per month against a ₹199
plan, which is why the daily cap moved even though the model got cheaper. The numbers below were
set from published rates, not from intuition.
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
#                     40 voice × ₹0.13 = ₹5
#                      0 images        = ₹0     →  ~₹53   (27% of revenue)
#
#   Full (₹800):    2000 chat × ₹0.12  = ₹240
#                    150 voice × ₹0.13 = ₹20
#                     30 images × ₹3.40 = ₹102  →  ~₹362  (45% of revenue)
#
# Those use the TYPICAL voice session. Every voice session running the full 45s instead puts
# Counter at ~₹66 (33%) and Full at ~₹409 (51%) — still inside the 60% assertion in
# test_ratelimit.py, which was not true of the ₹1.20-per-45s the old model charged.
#
# The ORG MONTHLY number is the one doing the real work. A per-user daily cap multiplies by
# headcount, so it bounds nothing on its own — and with AI restricted to OWNER/MANAGER that
# multiplier is 1–2 rather than 6, which is what makes these numbers survivable at all.
_LIMITS: dict[str, dict[str, tuple[int, int]]] = {
    "BILLING_ONLY": {
        "chat":          (_int_env("AI_LIMIT_COUNTER_CHAT_DAY", 30),
                          _int_env("AI_LIMIT_COUNTER_CHAT_MONTH", 400)),
        "voice_session": (_int_env("AI_LIMIT_COUNTER_VOICE_DAY", 3),
                          _int_env("AI_LIMIT_COUNTER_VOICE_MONTH", 40)),
        # Marketing images need campaigns and WhatsApp to send them through. A Counter salon has
        # neither, so this is 0 on capability grounds, not cost.
        "image":         (0, 0),
    },
    "FULL": {
        "chat":          (_int_env("AI_LIMIT_FULL_CHAT_DAY", 100),
                          _int_env("AI_LIMIT_FULL_CHAT_MONTH", 2000)),
        "voice_session": (_int_env("AI_LIMIT_FULL_VOICE_DAY", 6),
                          _int_env("AI_LIMIT_FULL_VOICE_MONTH", 150)),
        "image":         (_int_env("AI_LIMIT_FULL_IMAGE_DAY", 10),
                          _int_env("AI_LIMIT_FULL_IMAGE_MONTH", 30)),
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
#   voice: a typical short exchange, ~8s in + ~12s out at 25 tok/s
#          200 × $0.75/1M + 300 × $4.50/1M = $0.0015 ≈ ₹0.13 ≈ 13 paise
#   image: $0.039 ≈ ₹3.43 ≈ 343 paise
_EST_COST_PAISE: dict[str, int] = {
    "chat": 12,
    "voice_session": 13,
    "image": 343,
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
      False (voice)        — refuse. A voice session runs to ~₹0.90 with no ceiling on how many,
            so an unaccountable session is worse than an unavailable one. Note the reason is the
            MISSING CEILING, not the unit price: the cheaper model narrowed the gap with chat but
            did not change the fact that nothing else bounds a session once the ledger is blind.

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
    return _interpret(payload, "assistant" if kind == "chat" else "voice")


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
