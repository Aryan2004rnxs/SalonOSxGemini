"""Gemini Live voice — ephemeral tokens, the tool bridge, and the digit linter's payload side.

Reference: docs/architecture/00-principles.md I1, I7; 05-master-agent.md §8; 07-analyst-agent.md §6.

WHAT THIS IS FOR
--------------------------------------------------------------------------------------------
A salon owner or manager taps a mic and asks, in Marathi, what the shop took today or what
they are owed. They hear the answer and see it on screen at the same time.

Owner/manager only — see _ALLOWED_ROLES. Staff read their own pay on a deterministic screen
(More -> My pay) rather than through a model, which is both cheaper and more trustworthy for a
number somebody is going to be paid.

THE SHAPE, AND WHY IT IS THIS SHAPE
--------------------------------------------------------------------------------------------
    browser  ──audio──▶  Gemini Live      (direct WebSocket, ephemeral token)
    browser  ◀─audio──   Gemini Live
    browser  ──tool ──▶  THIS SERVICE     (normal authenticated REST, under RLS)

The audio never touches Cloud Run. That is deliberate: deploy.sh runs min-instances 0, so a
proxied WebSocket would pay a cold start before the first word and would hold one of only 20
concurrency slots for the length of a conversation.

But every NUMBER comes from here. The model orchestrates the conversation and does not source
a single digit: it calls a tool, that tool runs against Postgres under the caller's own JWT,
and the deterministic figure comes back. Invariant I1 ("the model never produces a number")
survives voice because of that split.

THREE THINGS THAT KEEP A SPOKEN RUPEE FIGURE HONEST
--------------------------------------------------------------------------------------------
1. Tool payloads carry a pre-composed `spoken_text`, and the locked system instruction below
   tells the model to speak it verbatim rather than restating figures in its own words.
2. The on-screen card is rendered from the tool payload, never from speech. It is the
   authoritative artefact; the audio is a convenience.
3. `output_audio_transcription` is forced ON, so the client can compare the digits the model
   ACTUALLY SPOKE against the digits in the payload and surface a correction when they differ.
   This is the piece that makes Live defensible for a pay screen at all — see
   salon-erp-base/src/lib/digitLint.ts.

WHY A DEVELOPER-API KEY AND NOT VERTEX
--------------------------------------------------------------------------------------------
Ephemeral tokens are Gemini Developer API only. `client.auth_tokens.create()` raises
`ValueError('This method is only supported in the Gemini Developer client.')` when the client
was built with vertexai=True — and this service runs GOOGLE_GENAI_USE_VERTEXAI=TRUE everywhere
else (deploy.sh:31).

So the ONE client in this module is built explicitly non-Vertex from GEMINI_API_KEY. The
alternative was proxying the WebSocket through Cloud Run with Vertex service-account creds,
which reintroduces the cold-start and concurrency problems above. The key stays server-side;
the browser only ever receives a single-use token that expires in minutes.

Live traffic therefore bills against the Developer API rather than Vertex. Worth knowing when
reading the bill.
"""
from __future__ import annotations

import logging
import os
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional

from . import ratelimit
from .auth import AuthContext
from .supa import (
    USER_BRANCH_STATE_KEY,
    USER_ID_STATE_KEY,
    USER_ORG_STATE_KEY,
    USER_PLAN_STATE_KEY,
    USER_ROLE_STATE_KEY,
    USER_TOKEN_STATE_KEY,
)
from .tools.catalog import get_catalog_pricing
from .tools.commission import calculate_commissions
from .tools.financial import get_financial_summary
from .tools.salary import get_my_salary
from .tools.services import get_service_analytics, get_staff_service_breakdown
from .tools.stylist import get_stylist_metrics
from .tools.team_salary import get_staff_salary

logger = logging.getLogger("hivance.orchestrator.live")


# ── Feature flags and budget ceilings ───────────────────────────────────────────────────────
#
# Defaults are the safe ones. This repo auto-deploys to hub.hivance.app on push to main
# (EXECUTION_GUIDE.md), so anything that spends money per second must be off until somebody
# deliberately turns it on after measuring.
def live_enabled() -> bool:
    return os.environ.get("AI_LIVE_ENABLED", "").strip().lower() in ("1", "true", "yes")


# Default Live model configured to gemini-3.1-flash-live-preview ($0.75/1M in, $4.50/1M out).
# Those rates are where app/ratelimit.py's voice cost estimate is derived from — change one and
# re-derive the other. Still a PREVIEW model, which Google retires on short notice, so it is worth
# checking against ai.google.dev/gemini-api/docs/models before a deploy that turns voice on.
_LIVE_MODEL = os.environ.get("GEMINI_LIVE_MODEL", "gemini-3.1-flash-live-preview")

# Output speech language. UNSET by default and that default is load-bearing — see the long note
# above LIVE_SYSTEM_INSTRUCTION before setting it, because pinning one language breaks the users
# who speak the other two.
_LIVE_LANGUAGE = os.environ.get("GEMINI_LIVE_LANGUAGE", "").strip()

# Voice, like the rest of the assistant, is OWNER/MANAGER only. Gated here as well as at the
# route, because this module also mints the credential — a role check that only guarded the UI
# would hand a staff member a working token.
_ALLOWED_ROLES = {"OWNER", "MANAGER"}


def _int_env(name: str, default: int) -> int:
    """Read an int from the environment without ever being able to break import.

    A bare int(os.environ[...]) at module scope is a production hazard out of proportion to what
    it configures: app/main.py imports this module, so one mistyped Cloud Run env var
    ("180s", "12 ") would raise ValueError during import and every endpoint — including
    /api/ai/chat, which has nothing to do with voice — would return 500 until someone noticed.
    A bad value falls back to the default and logs instead.
    """
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        logger.warning("%s=%r is not an integer; using %d.", name, raw, default)
        return default
    if value <= 0:
        logger.warning("%s=%d is not positive; using %d.", name, value, default)
        return default
    return value


# Hard ceiling on one conversation.
#
# 45 seconds, down from the 180 this started as. That was a guess made before I had the rates;
# these are the rates. Live re-bills the entire session context on EVERY turn, so cost grows with
# roughly the square of length. On the current model that puts a 180s session near ₹0.90, and at
# the old cap of 12/day up to ~₹320 per user per month against a ₹199 plan — still upside down.
#
# Those figures are ~a third of what they were on the native-audio model, so 45s is now more
# headroom than it was rather than a tight squeeze. Raising it is a deliberate pricing decision,
# not a consequence of the model getting cheaper: the square-law is unchanged, so 90s costs
# roughly four times 45s, not twice.
#
# 45s is enough for "what did I earn this month, and how?" plus a follow-up, which is the
# question this feature exists to answer.
MAX_SESSION_SECONDS = _int_env("AI_LIVE_MAX_SESSION_SECONDS", 45)

# NOTE: there is deliberately no MAX_SESSIONS_PER_DAY here any more. Session counting moved to
# app/ratelimit.py and migration 031's shared ledger, which also enforces a per-ORG MONTHLY
# ceiling — the daily-only cap this module used to own bounded nothing on its own, because it
# multiplied by headcount. Keeping a second copy of the number here is how the two drift apart.

# Ephemeral token lifetime. Minutes, not hours: it only has to survive the gap between the
# button tap and the WebSocket handshake.
_TOKEN_TTL_MINUTES = 2
# How long after minting a session may still be STARTED with this token.
#
# Was 1 minute, which quietly assumed the handshake follows the tap immediately. It does not on a
# first run: getUserMedia() opens the browser's microphone permission prompt BETWEEN the mint and
# the connect, and that prompt waits on a human. Someone reading it, or hunting for the mic in a
# site-settings panel, spends the whole window and then connects with a token that is no longer
# valid for starting a session — a failure that only ever hits new users, only on their first
# attempt, and looks identical to voice being broken.
#
# 2 minutes matches the token TTL, so the constraint is now "the token is alive", one rule instead
# of two. It does not widen the blast radius: `uses=1` still means one session, and 45 seconds
# still caps its length.
_SESSION_START_WINDOW_MINUTES = 2


class LiveError(Exception):
    """Voice could not be set up. Always carries a sentence safe to show a salon employee."""

    def __init__(self, message: str, *, reason: str = "unavailable", status: int = 400):
        super().__init__(message)
        self.reason = reason
        self.status = status


# ── The locked instruction ──────────────────────────────────────────────────────────────────
#
# Baked into the ephemeral token's LiveConnectConstraints, so the browser holds a credential it
# cannot re-point or re-instruct. A client-supplied system instruction would make every rule
# below a suggestion.
#
# NO language_code is pinned by default, and that default is deliberate — but READ THIS before
# changing the model, because the reasoning shifted when the model did.
#
# `gemini-3.1-flash-live-preview` is a half-cascade stack: audio in → text → TTS out. The
# native-audio model this file was first written against detected the input language and answered
# in kind, so leaving language unset was unambiguously right. On a cascade the reply language is
# decided by the TTS stage instead, and if that stage falls back to en-US then a Marathi question
# gets an English-voiced answer — this feature failing at precisely the thing it exists for,
# quietly, and only in production.
#
# That cannot be settled from here: it needs a real session, and there is no GEMINI_API_KEY in this
# project yet. So it is a lever rather than a guess. GEMINI_LIVE_LANGUAGE stays UNSET, because unset
# is the only setting under which Hinglish and Marathi-English code-switching — how people actually
# talk at a counter — can work at all, and it is the only one compatible with the "reply in the
# language they spoke to you in" rule below. If a live session comes back in the wrong language,
# set it to hi-IN or mr-IN as a Cloud Run variable instead of shipping a deploy. Note that it pins
# ONE language for everybody, which is exactly why it is not the default: hi-IN fixes the Hindi
# speaker by breaking the Marathi one. FIRST VOICE SESSION ON A NEW MODEL SHOULD BE A MARATHI
# QUESTION — it is the cheapest test that catches this.
#
# The one real tension in this instruction, stated so nobody has to rediscover it: `spoken_text`
# is composed in ENGLISH by construction (tools/salary.py:285, tools/team_salary.py:650), because
# it is built from ComputeResult values in Python and Python is not doing Marathi. "Say it
# verbatim" and "reply in their language" therefore cannot both be obeyed literally, so the rule
# below resolves it explicitly — translate the sentence, carry the figures across untouched. Left
# as a bare contradiction, the model picks a resolution per turn and one of the resolutions is
# "restate the numbers in my own words", which is the exact failure this whole file guards.
#
# Note what does and does not survive that translation. digitLint.ts checks DIGITS, and it
# deliberately passes number WORDS (its own header explains why: matching spoken numerals across
# three languages would flag every correct Marathi answer). So for a translated reply the
# structural guarantee is not the linter — it is the card, which is rendered from the tool payload
# and never from speech. Keep the card on screen for every voice answer.
LIVE_SYSTEM_INSTRUCTION = """You are the Hivance voice assistant for an Indian salon. You are
speaking with someone who works there — an owner, a manager, or a stylist.

HOW TO SPEAK
- Reply in the language they spoke to you in. Hindi, Marathi, English and mixed
  Hinglish/Marathi-English are all normal. Never switch language unless they do.
- Be brief. One or two sentences. This is a conversation at a busy counter, not a report.
- Never spell out a rupee figure digit by digit. Say "five thousand four hundred and eighty
  rupees", the way a person would.

NUMBERS ARE NOT YOURS TO PRODUCE
- Every figure must come from a tool call. You may not estimate, round, add, or infer any
  amount, count, or percentage — not even one the user just said to you.
- When a tool returns `spoken_text`, SAY THAT. It is written in English. If they spoke Hindi or
  Marathi, translate the words around the figures — but carry every figure across exactly:
  unrounded, none dropped, none added, in the same order, and no arithmetic of your own on the
  way. Nothing else about it is yours to restate or summarise. The numbers on their screen come
  from that same tool result, and if you reword them the two can disagree about what somebody
  earned.
- If you do not have a tool result, say you need to look it up and call the tool. Never fill
  the gap with a plausible number.

WHOSE MONEY IS WHOSE
- "My pay", "my salary", "how much have I made", "how was that calculated" → get_my_salary.
  It always means the person you are talking to.
- If they ask about a named colleague, or about the whole team, use get_stylist_metrics or
  calculate_commissions. Those refuse for stylists. When a tool refuses, say so plainly and
  move on — do not work around it, do not estimate, and do not offer to.
- If a tool says nobody has set up how their pay is calculated, tell them exactly that and to
  ask the owner. Do NOT give a figure, and do NOT say they earned zero — those are different
  things and only one of them is true.

WHAT YOU CANNOT DO HERE
- You cannot raise a bill, change a price, send a message, or alter anything. You answer
  questions. If asked to do something, say it has to be done on the screen.
"""


# ── The tool bridge ─────────────────────────────────────────────────────────────────────────
#
# Read-only by construction. No memory writes, no image generation, nothing that changes state:
# a voice interface has no reliable confirmation step, and "did you just agree to that or was
# that the radio?" is not a question to leave hanging over a write. Everything here is a
# question with an answer.
def _staff_salary_by_voice(
    staff_name: str, period_from: str, period_to: str, tool_context: Any
) -> dict:
    """get_staff_salary with rule-drafting withheld.

    The tool's `rules_override` turns it into a what-if that ends in "save this as their rule".
    That is fine on screen, where the owner reads the derivation and taps a button. It is not fine
    by ear: there is no way to review a proposed pay rule in audio, and the declaration this
    function backs deliberately does not offer the parameter — so it is pinned to [] here rather
    than left to whatever the model might send.
    """
    return get_staff_salary(staff_name, period_from, period_to, [], tool_context=tool_context)


LIVE_TOOLS: dict[str, Callable[..., dict]] = {
    "get_my_salary": get_my_salary,
    "get_financial_summary": get_financial_summary,
    "get_service_analytics": get_service_analytics,
    "get_staff_service_breakdown": get_staff_service_breakdown,
    "get_catalog_pricing": get_catalog_pricing,
    "get_stylist_metrics": get_stylist_metrics,
    "calculate_commissions": calculate_commissions,
    # Read-only and owner/manager-gated in its own body, so it belongs here: "what do I owe Rio"
    # is a question people ask out loud at a counter, and it is the one tool that answers it.
    "get_staff_salary": _staff_salary_by_voice,
}

# Hand-written rather than reflected off the Python signatures. The declarations the model sees
# are part of the security surface — they are what is frozen into the ephemeral token — so they
# should be reviewable in one place rather than derived from docstrings that can drift.
LIVE_TOOL_DECLARATIONS: list[dict] = [
    {
        "name": "get_my_salary",
        "description": (
            "The signed-in person's OWN pay for a month, with the full derivation and which "
            "services were counted. Works for every role. Always about the caller; can never "
            "report on anyone else."
        ),
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "month": {
                    "type": "STRING",
                    "description": 'Target month "YYYY-MM". Empty string means the current month.',
                }
            },
            "required": ["month"],
        },
    },
    {
        "name": "get_financial_summary",
        "description": "Salon revenue, bill count, average bill and payment-method mix for a period.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "period": {
                    "type": "STRING",
                    "description": 'One of "today", "yesterday", "this_week", "this_month", "last_7_days", "last_30_days".',
                }
            },
            "required": ["period"],
        },
    },
    {
        "name": "get_service_analytics",
        "description": "Most-performed services by volume and revenue for a period.",
        "parameters": {
            "type": "OBJECT",
            "properties": {"period": {"type": "STRING"}},
            "required": ["period"],
        },
    },
    {
        "name": "get_staff_service_breakdown",
        "description": 'What each stylist did and how many, e.g. "Rahul did 4 haircuts". Pass staff_name to focus on one person.',
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "period": {"type": "STRING"},
                "staff_name": {"type": "STRING", "description": "Empty string for everyone."},
            },
            "required": ["period", "staff_name"],
        },
    },
    {
        "name": "get_catalog_pricing",
        "description": "The salon's service/product menu with prices and durations. Factual menu, not what sold.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "kind": {"type": "STRING", "description": '"SERVICE" or "PRODUCT".'},
                "query": {"type": "STRING", "description": "Name filter, or empty for all."},
            },
            "required": ["kind", "query"],
        },
    },
    {
        "name": "get_stylist_metrics",
        "description": "Per-stylist revenue and commission for the whole team, ranked. Owner/Manager only — refuses for stylists.",
        "parameters": {
            "type": "OBJECT",
            "properties": {"period": {"type": "STRING"}},
            "required": ["period"],
        },
    },
    {
        "name": "calculate_commissions",
        "description": (
            "Monthly commission payout for every stylist, from a FLAT rate the caller states. "
            "Owner/Manager only. There is no recorded catalog percentage to fall back on, so it "
            "refuses unless flat_amount_per_service is greater than zero — ask for the rate."
        ),
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "month": {"type": "STRING", "description": '"YYYY-MM", or empty for the current month.'},
                # Was "0 to use the recorded catalog percentage", which is no longer true:
                # migration 032 deprecated commission_earned and the tool now refuses on 0 rather
                # than returning a table of zeros. A declaration that promises a fallback the
                # tool does not have makes the model call it wrongly and relay a refusal it
                # cannot explain.
                "flat_amount_per_service": {
                    "type": "NUMBER",
                    "description": "Rupees per matching service unit. Must be greater than 0.",
                },
                "service_keyword": {"type": "STRING", "description": "Service-name filter for a flat rule; empty for all."},
            },
            "required": ["month", "flat_amount_per_service", "service_keyword"],
        },
    },
    {
        "name": "get_staff_salary",
        "description": (
            "What a NAMED colleague, or the whole team, is owed over a date range — with the "
            "derivation, the discounts that affected it, and any work no pay rule covers. "
            "Owner/Manager only. For the caller's own pay use get_my_salary."
        ),
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "staff_name": {
                    "type": "STRING",
                    "description": "Who to report on; partial names are fine. Empty for everyone.",
                },
                "period_from": {"type": "STRING", "description": 'ISO "YYYY-MM-DD", or empty for the 1st of this month.'},
                "period_to": {"type": "STRING", "description": 'ISO "YYYY-MM-DD" inclusive, or empty for today.'},
            },
            "required": ["staff_name", "period_from", "period_to"],
        },
    },
]


class _LiveToolContext:
    """The minimal surface the tools actually use: `.state`.

    Tools are written against ADK's ToolContext but only ever read state keys, so a plain
    object with a dict is enough for the REST bridge. Building it here rather than spinning up
    an agent run means a voice tool call is one Postgres round trip, not an LLM turn.
    """

    def __init__(self, state: dict):
        self.state = state


def _state_for(auth: AuthContext) -> dict:
    """Identity for one tool call, from the verified JWT. Same keys the agent seeds."""
    state = {
        USER_TOKEN_STATE_KEY: auth.token,
        USER_ID_STATE_KEY: auth.user_id,
        USER_PLAN_STATE_KEY: (auth.plan_code or "FULL"),
    }
    if auth.org_id:
        state[USER_ORG_STATE_KEY] = auth.org_id
    if auth.branch_id:
        state[USER_BRANCH_STATE_KEY] = auth.branch_id
    if auth.role:
        state[USER_ROLE_STATE_KEY] = auth.role
    return state


def run_live_tool(name: str, args: dict, auth: AuthContext) -> dict:
    """Execute one allow-listed tool on the caller's behalf.

    The allowlist is checked by exact name against LIVE_TOOLS — never by getattr on a module,
    which would turn a model-supplied string into an arbitrary call into this package.
    """
    fn = LIVE_TOOLS.get((name or "").strip())
    if fn is None:
        raise LiveError(f"Unknown tool: {name}", reason="unknown_tool", status=400)

    if not isinstance(args, dict):
        raise LiveError("Tool arguments must be an object.", reason="bad_args", status=400)

    ctx = _LiveToolContext(_state_for(auth))
    try:
        # Tools take keyword args plus tool_context; unexpected keys from the model are dropped
        # rather than passed through, so a hallucinated parameter is a no-op, not a TypeError.
        allowed = {d["name"]: set(d["parameters"]["properties"]) for d in LIVE_TOOL_DECLARATIONS}
        clean = {k: v for k, v in args.items() if k in allowed.get(name, set())}
        return fn(**clean, tool_context=ctx)
    except PermissionError as exc:
        raise LiveError(str(exc), reason="not_authenticated", status=401) from exc
    except TypeError as exc:
        raise LiveError(f"Bad arguments for {name}: {exc}", reason="bad_args", status=400) from exc
    except Exception as exc:
        logger.exception("Live tool %s failed", name)
        raise LiveError(f"{name} failed: {exc}", reason="tool_failed", status=502) from exc


# ── Session admission ───────────────────────────────────────────────────────────────────────


def claim_session(auth: AuthContext) -> dict:
    """Ask Postgres whether this user may start another session, and record it.

    Goes through the shared ledger (migration 031) so voice counts against the same per-org
    monthly budget as chat and images — one number bounding what a salon can cost, rather than
    three independent counters that each look reassuring alone.

    Fails CLOSED, unlike ratelimit.claim() which fails open for chat. Deliberate: an unmetered
    chat turn costs ~₹0.12, an unmetered voice session ~₹0.90, and there is no ceiling on how many.
    A voice session nobody can account for is worse than a voice session nobody gets.
    """
    try:
        return ratelimit.claim(auth, "voice_session", fail_open=False)
    except ratelimit.RateLimitError as exc:
        raise LiveError(str(exc), reason=exc.reason, status=429) from exc
    except Exception as exc:
        logger.warning("voice usage claim failed: %s", exc)
        raise LiveError(
            "Voice isn't available right now. You can still type your question.",
            reason="cap_unavailable",
            status=503,
        ) from exc


def release_session(auth: AuthContext, session_id: Optional[str]) -> bool:
    """Hand back a session that was admitted but never actually started.

    claim_session() runs before the token is minted, on purpose — see its docstring. The cost of
    that ordering is that everything which can go wrong AFTER admission still spends a slot:
    Gemini refusing the setup, the microphone prompt being declined, the start window lapsing, the
    browser going offline mid-handshake. None of those bill Google a paisa.

    Left unreleased, that turns any voice fault into a quota complaint. Six taps is the whole day
    on FULL and three on Counter, so a broken connection announces itself as "you've reached
    today's voice limit" — which sends the owner looking for a billing problem instead of the
    actual one, and is what was reported.

    Only the browser knows whether the session started, so only the browser can ask for this. What
    stops that being a quota reset is that a release is keyed to one specific ledger row: see
    migration 038 for the four other predicates guarding it. Never raises — every caller is already
    handling a failure.
    """
    try:
        return ratelimit.release(auth, "voice_session", session_id)
    except Exception as exc:  # pragma: no cover — ratelimit.release swallows its own
        logger.warning("voice usage release failed: %s", exc)
        return False


# ── Ephemeral token ─────────────────────────────────────────────────────────────────────────


def _developer_client():
    """A NON-Vertex genai client, purely for minting ephemeral tokens.

    Explicitly `vertexai=False` rather than relying on env: GOOGLE_GENAI_USE_VERTEXAI=TRUE is
    set service-wide, and auth_tokens.create() raises under Vertex. Being explicit means this
    keeps working if that env var ever changes.
    """
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise LiveError(
            "Voice isn't set up on this salon yet. You can still type your question.",
            reason="not_configured",
            status=503,
        )
    from google.genai import Client

    return Client(api_key=api_key, vertexai=False)


def mint_live_token(auth: AuthContext) -> dict:
    """Create a single-use, minutes-long token the browser can open a Live session with.

    Everything that matters is frozen into the token's constraints — model, system instruction,
    tool declarations, and both transcription streams. The browser chooses nothing.
    """
    if not live_enabled():
        raise LiveError(
            "Voice isn't switched on yet. You can still type your question.",
            reason="disabled",
            status=503,
        )

    # Role BEFORE cost: a staff member who is not allowed voice at all should not consume a
    # slot from their salon's monthly allowance to find that out.
    role = (auth.role or "").strip().upper()
    if role not in _ALLOWED_ROLES:
        raise LiveError(
            "The assistant is available to salon owners and managers. You can see your own pay "
            "under More → My pay.",
            reason="not_permitted",
            status=403,
        )

    # Then admission, BEFORE minting, so a refused user never ends up holding a usable credential.
    quota = claim_session(auth)
    # None until migration 038 is applied, which release_session tolerates.
    session_id = quota.get("ledger_id")

    from google.genai import types as gt

    now = datetime.now(timezone.utc)

    # _developer_client() is INSIDE the try on purpose. It raises LiveError when GEMINI_API_KEY is
    # absent, and it used to raise it after the claim had already been recorded — so on a service
    # where voice was switched on but never given a key, every tap burned a session against a
    # ceiling to reach a "voice isn't set up" message. Nothing was minted, so nothing was spent.
    try:
        client = _developer_client()
        token = client.auth_tokens.create(
            config=gt.CreateAuthTokenConfig(
                uses=1,
                expire_time=now + timedelta(minutes=_TOKEN_TTL_MINUTES),
                new_session_expire_time=now + timedelta(minutes=_SESSION_START_WINDOW_MINUTES),
                # LOCKED CONFIG. With this set, the browser's LiveConnect config is validated
                # against it — a client that tries to swap the model, drop the system
                # instruction, or turn output transcription off is refused rather than obeyed.
                # Output transcription in particular is load-bearing: without it the digit
                # linter has nothing to inspect and a spoken figure becomes unverifiable.
                live_connect_constraints=gt.LiveConnectConstraints(
                    model=_LIVE_MODEL,
                    config=gt.LiveConnectConfig(
                        response_modalities=["AUDIO"],
                        system_instruction=LIVE_SYSTEM_INSTRUCTION,
                        input_audio_transcription=gt.AudioTranscriptionConfig(),
                        output_audio_transcription=gt.AudioTranscriptionConfig(),
                        tools=[gt.Tool(function_declarations=LIVE_TOOL_DECLARATIONS)],
                        # None unless GEMINI_LIVE_LANGUAGE is set, which leaves the model to pick.
                        # Safe to send either way: the browser only supplies responseModalities
                        # (liveVoiceService.ts) and inherits the rest from these constraints, the
                        # same way it already inherits the tools and both transcriptions.
                        speech_config=(
                            gt.SpeechConfig(language_code=_LIVE_LANGUAGE)
                            if _LIVE_LANGUAGE
                            else None
                        ),
                    ),
                ),
                http_options=gt.HttpOptions(api_version="v1alpha"),
            )
        )
    except LiveError:
        release_session(auth, session_id)
        raise
    except Exception as exc:
        logger.exception("Ephemeral token mint failed")
        release_session(auth, session_id)
        raise LiveError(
            "Voice couldn't start. You can still type your question.",
            reason="mint_failed",
            status=502,
        ) from exc

    return {
        "token": token.name,
        "model": _LIVE_MODEL,
        "expires_at": (now + timedelta(minutes=_TOKEN_TTL_MINUTES)).isoformat(),
        "max_session_seconds": MAX_SESSION_SECONDS,
        # The ledger row this session was admitted against. The browser sends it back to
        # /api/ai/live-session/release if the session never reaches setupComplete — which is the
        # only place that fact is known. Null before migration 038; the release is best-effort.
        "session_id": session_id,
        # These read `user_used`/`user_limit`, which is what migration 031's claim_ai_usage
        # actually returns. They were `used`/`limit`, so both fields were silently None on every
        # response since voice shipped — the daily cap was invisible in the UI right up to the
        # moment it refused someone, which is most of why running out felt like it came from
        # nowhere.
        "sessions_used_today": quota.get("user_used"),
        "sessions_per_day": quota.get("user_limit"),
    }
