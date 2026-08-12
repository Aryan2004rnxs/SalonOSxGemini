"""Gemini Live voice — the Vertex session, the tool bridge, and the digit linter's payload side.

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
    browser  ──audio──▶  THIS SERVICE  ──audio──▶  Gemini Live   (Vertex AI, this service's own
    browser  ◀─audio──   THIS SERVICE  ◀─audio──   Gemini Live    service-account credentials)
                              │
                              └── tools run IN-PROCESS, under the caller's own JWT and RLS

Cloud Run sits in the audio path, and that is a reversal of how this module was first built. It
used to hand the browser a short-lived credential and let it talk to Google directly, which was
cheaper in cold starts and concurrency slots and worse at everything else. What changed the
answer was not the cost model, it was discovering what "the browser holds the credential" costs:

  - The config was only as locked as the credential. Ephemeral tokens can freeze the model,
    instruction and tool list into the token, which is genuinely good — but it is a mechanism
    that exists ONLY on the Gemini Developer API. Vertex has no equivalent, so the moment voice
    had to bill against GCP the choice was "proxy the socket" or "put a project-scoped OAuth
    token in a phone and let the browser compose the setup message". Here, the browser never
    sees the instruction, the tool list or the model name at all.
  - MAX_SESSION_SECONDS was a setTimeout in the client. Now it is a deadline in this process.
  - The refund for a session that never started had to be requested BY the client, because the
    client was the only party that knew (migration 038's "THE ONE RISK"). Now this process knows.
  - When Google refused a session it said why exactly once, in a close frame, to a phone. That
    is how a depleted-credits billing fault stayed invisible through a week of clean-looking
    Cloud Run logs: every `POST /api/ai/live-token 200` was honest, and the refusal was one hop
    further on than anything we could see. Now the refusal lands in an `except` block here.

Every NUMBER still comes from here, which was always the point. The model orchestrates the
conversation and does not source a single digit: it calls a tool, that tool runs against Postgres
under the caller's own JWT, and the deterministic figure comes back. Invariant I1 ("the model
never produces a number") survives voice because of that split.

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

WHY VERTEX AND NOT A DEVELOPER-API KEY, WHICH IS THE OPPOSITE OF WHAT THIS FILE ONCE SAID
--------------------------------------------------------------------------------------------
Chat has always run on Vertex (GOOGLE_GENAI_USE_VERTEXAI=TRUE, billed to the GCP project). Voice
ran on the Developer API because ephemeral tokens only exist there. Two Google products, two
separate bills, and only one of them was funded — so chat worked perfectly while every single
voice session was refused with

    close 1011 "Your prepayment credits are depleted. Please go to AI Studio at
                https://ai.studio/projects to manage your project and billing"

Nothing about that was diagnosable from this service, because this service was not in the audio
path. Moving voice onto Vertex puts it on the same credential, the same project and the same bill
as chat, which is the thing that demonstrably works.

MODEL AVAILABILITY IS NOT THE SAME ON THE TWO SURFACES — CHECK BEFORE CHANGING IT
--------------------------------------------------------------------------------------------
`gemini-3.1-flash-live-preview` exists on the Developer API and is NOT usable on Vertex: the
publisher registry lists it as launchStage EXPERIMENTAL (i.e. allowlist-only) and a real connect
is refused in every location with

    1008 "Publisher model `projects/.../locations/.../gemini-3.1-flash-live-preview` was not
          found or your project does not have access to it"

`gemini-live-2.5-flash` is GA and works. Note that "was not found or your project does not have
access to it" is Vertex's message for BOTH causes, so it cannot be read as "this model does not
exist" — it is equally what an ungranted allowlist looks like.

LOCATION: Live is served from `global` for this project and NOT from any regional endpoint —
us-central1, us-east4 and asia-south1 all refuse the same model that `global` accepts, even
though the regional registries happily return 200 for it. `global` is already what deploy.sh
sets for chat, so there is one location for the whole service. If you are tempted to pin a
region for latency, verify with a real connect first; the registry will lie to you.
"""
from __future__ import annotations

import asyncio
import logging
import os
from contextlib import AsyncExitStack
from typing import Any, Callable, Optional, Tuple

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


# Default Live model. GA on Vertex, unlike the 3.1 preview this replaced — see the model note in
# the module docstring, which has the verbatim refusal and why the registry cannot be trusted to
# tell you which is which.
#
# $3.00/1M audio in, $12.00/1M audio out. That is FOUR TIMES the 3.1 preview's blended rate, and
# app/ratelimit.py's voice cost estimate is derived from these numbers — change one and re-derive
# the other. It is the same price point the original native-audio model had, so the voice estimate
# goes back to where it was before that swap: 13 paise -> 37.
_LIVE_MODEL = os.environ.get("GEMINI_LIVE_MODEL", "gemini-live-2.5-flash")

# Where Vertex serves Live from. `global`, matching deploy.sh's VERTEX_LOCATION for chat — and
# unlike chat, this one is not a free choice: regional endpoints refuse the model outright. Kept as
# its own variable rather than reusing GOOGLE_CLOUD_LOCATION so that a future region pin for chat
# cannot silently take voice down with it.
#
# Deliberately does NOT fall back to GOOGLE_CLOUD_LOCATION. That fallback is what would make the
# "cannot silently take voice down" sentence above false.
_LIVE_LOCATION = os.environ.get("GEMINI_LIVE_LOCATION", "").strip() or "global"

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
# roughly the square of length. At $3.00/$12.00 per 1M audio tokens, and counting turn by turn
# (the arithmetic is written out in app/ratelimit.py's header):
#
#     45s  ≈ ₹1.13        90s  ≈ ₹3.15  (2.8× the cost for 2× the time)
#    180s  ≈ ₹9.86  — nearly 9× the cost of 45s for 4× the time
#
# At the old 180s cap and the old 12-sessions-a-day cap that is ~₹3,600 per user per month against
# a ₹199 plan. Eighteen times the revenue, from one setting.
#
# DO NOT RAISE THIS. There was briefly a case for it — the 3.1 preview cost a third as much and
# turned 45s into headroom rather than a squeeze — and that model is not usable on Vertex, so the
# headroom went with it. app/ratelimit.py now records that the all-45s worst case sits at 65% of
# FULL's revenue rather than 51%.
#
# 45s is enough for "what did I earn this month, and how?" plus a follow-up, which is the
# question this feature exists to answer.
MAX_SESSION_SECONDS = _int_env("AI_LIVE_MAX_SESSION_SECONDS", 45)

# NOTE: there is deliberately no MAX_SESSIONS_PER_DAY here any more. Session counting moved to
# app/ratelimit.py and migration 031's shared ledger, which also enforces a per-ORG MONTHLY
# ceiling — the daily-only cap this module used to own bounded nothing on its own, because it
# multiplied by headcount. Keeping a second copy of the number here is how the two drift apart.

# How long to wait for Gemini to accept the setup before giving up on a session.
#
# There used to be a pair of constants here for the ephemeral token's lifetime and start window,
# both of which existed to survive the gap between the button tap and the handshake — the
# microphone permission prompt sits in that gap and waits on a human. Proxying removes the gap
# entirely: this process connects to Google after the browser is already talking to it, so there is
# no credential ageing in a phone and nothing to expire.
#
# What remains is the plain question of how long Google may take to answer. Ten seconds is far more
# than a handshake needs and far less than a user will tolerate staring at a dead mic.
_SETUP_TIMEOUT_SECONDS = _int_env("AI_LIVE_SETUP_TIMEOUT_SECONDS", 10)

# The audio wire contract, in one place because it is now shared by three parties: the browser's
# capture AudioContext, this proxy, and Gemini. Both are 16-bit signed little-endian mono PCM.
#
# These are Gemini Live's rates, not ours to choose — 16 kHz up, 24 kHz down. The asymmetry is the
# usual cause of chipmunk or slowed-down playback, so the browser pins its output context to 24 kHz
# explicitly rather than accepting the device default.
INPUT_SAMPLE_RATE = 16_000
OUTPUT_SAMPLE_RATE = 24_000

# Biggest single audio frame we will forward. The browser sends 1024-sample chunks (2 KiB), so 64
# KiB is 32x headroom for a slow phone batching up — and still small enough that a client cannot
# make this process allocate meaningfully by lying about frame size.
_MAX_AUDIO_FRAME_BYTES = 64 * 1024


class LiveError(Exception):
    """Voice could not be set up. Always carries a sentence safe to show a salon employee."""

    def __init__(self, message: str, *, reason: str = "unavailable", status: int = 400):
        super().__init__(message)
        self.reason = reason
        self.status = status


# ── The locked instruction ──────────────────────────────────────────────────────────────────
#
# Sent by THIS PROCESS in live_connect_config(), so it never enters the browser at all — which is
# a stronger guarantee than the one it replaced. It used to be baked into an ephemeral token's
# LiveConnectConstraints, which the browser held and could not alter; now the browser has no Google
# credential and no session config to alter. A client-supplied system instruction would make every
# rule below a suggestion, and there is no longer a wire on which one could arrive.
#
# NO language_code is pinned by default, and that default is deliberate — but READ THIS before
# changing the model, because the reasoning depends on which kind of model it is.
#
# `gemini-live-2.5-flash` is a half-cascade stack: audio in → text → TTS out. The native-audio model
# this file was first written against detected the input language and answered in kind, so leaving
# language unset was unambiguously right. On a cascade the reply language is decided by the TTS stage
# instead, and if that stage falls back to en-US then a Marathi question gets an English-voiced
# answer — this feature failing at precisely the thing it exists for, quietly, and only in
# production.
#
# STILL UNVERIFIED, and now for a duller reason than before: a real session on this model has been
# opened and it does speak and transcribe correctly, but the probe asked in English, so it tested
# nothing about language selection. deploy.sh's preflight does not test it either — it opens a
# session and closes it. So it is a lever rather than a guess. GEMINI_LIVE_LANGUAGE stays UNSET, because unset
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

    EVERY LiveError RAISED HERE IS SPOKEN ALOUD. That is new and it is easy to miss: this used to
    be reached over HTTP from the browser, so a failure surfaced as a 502 body in devtools. Now
    _dispatch_tool_call hands the message back to Gemini as the tool's answer, and Gemini reads its
    answers out. So a raw exception string in one of these messages is a database error being read
    to a salon owner in their own language — `relation "transactions" does not exist` is not a
    sentence anybody should hear at a counter, and it describes our schema to whoever is listening.
    The detail goes to the log; the message stays a sentence.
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
    except LiveError:
        # A tool that raises LiveError has already written a sentence for the salon — that is the
        # type's whole contract. It must pass through untouched, or the generic arm below replaces
        # "only the owner can see that" with "that didn't work", which is both less useful and
        # actively misleading: it reports a permission decision as a fault.
        raise
    except PermissionError as exc:
        raise LiveError(str(exc), reason="not_authenticated", status=401) from exc
    except TypeError as exc:
        # Reachable despite the filtering above when a REQUIRED parameter is missing — the model
        # asking for a salary without naming a month. The reason code carries the diagnosis.
        logger.warning("Live tool %s got bad arguments: %s", name, exc)
        raise LiveError(
            f"I couldn't run {name} — something was missing from the request.",
            reason="bad_args",
            status=400,
        ) from exc
    except Exception as exc:
        logger.exception("Live tool %s failed", name)
        raise LiveError(
            "That didn't work. Please try again.", reason="tool_failed", status=502
        ) from exc


# ── Session admission ───────────────────────────────────────────────────────────────────────


def claim_session(auth: AuthContext) -> dict:
    """Ask Postgres whether this user may start another session, and record it.

    Goes through the shared ledger (migration 031) so voice counts against the same per-org
    monthly budget as chat and images — one number bounding what a salon can cost, rather than
    three independent counters that each look reassuring alone.

    Fails CLOSED, unlike ratelimit.claim() which fails open for chat. Deliberate: an unmetered
    chat turn costs ~₹0.12, an unmetered voice session ₹0.37 to ₹1.20, and nothing caps how many.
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

    claim_session() runs before Google is contacted, on purpose — see its docstring. The cost of
    that ordering is that everything which can go wrong AFTER admission still spends a slot: Gemini
    refusing the setup, a depleted billing account, the handshake timing out, the browser going away
    mid-connect. None of those bill Google a paisa.

    Left unreleased, that turns any voice fault into a quota complaint. Six taps is the whole day
    on FULL and three on Counter, so a broken connection announces itself as "you've reached
    today's voice limit" — which sends the owner looking for a billing problem instead of the
    actual one, and is what was reported.

    THIS PROCESS now knows whether the session started, which it did not when the browser held the
    credential and talked to Google directly. That is the whole of migration 038's "THE ONE RISK"
    ("nothing here can verify that a session really failed") closed: the caller is no longer a
    client that could be lying, it is run_live_session's own error path. The id-keyed release and
    its four guarding predicates stay exactly as they are — defence in depth costs nothing here,
    and an older client can still call the endpoint during a rollout.

    Never raises — every caller is already handling a failure.
    """
    try:
        return ratelimit.release(auth, "voice_session", session_id)
    except Exception as exc:  # pragma: no cover — ratelimit.release swallows its own
        logger.warning("voice usage release failed: %s", exc)
        return False


# ── The Vertex Live session ─────────────────────────────────────────────────────────────────


def _live_client():
    """A Vertex genai client for Live, on this service's own credentials.

    No API key. On Cloud Run this resolves through ADC to the gemini-orchestrator-run service
    account, which already holds roles/aiplatform.user because chat needs it — so voice moving here
    added no IAM surface whatsoever. (Verified: that account's only project roles are
    aiplatform.user and secretmanager.secretAccessor.)

    `vertexai=True` is explicit rather than inherited from GOOGLE_GENAI_USE_VERTEXAI, and that is
    load-bearing in a way it was not before: the other surface is the Developer API, and the
    Developer API is the one with no credit on it. If that env var were ever unset, inheriting it
    would silently move voice back onto the billing account that caused this bug.
    """
    from google.genai import Client

    return Client(vertexai=True, project=_require_configured(), location=_LIVE_LOCATION)


def _require_configured() -> str:
    """The GCP project Live will bill to, or a refusal.

    Split out of _live_client so admit_session can check it BEFORE spending a slot. The old code
    checked configuration after the claim and then released, and the comment there explained the
    consequence: on a service where voice was switched on but never given a credential, every tap
    burned a ledger row to reach a "voice isn't set up" message. Releasing it back afterwards works,
    but not claiming it in the first place is strictly better — a release can fail, an unmade claim
    cannot.
    """
    project = os.environ.get("GOOGLE_CLOUD_PROJECT", "").strip()
    if not project:
        raise LiveError(
            "Voice isn't set up on this salon yet. You can still type your question.",
            reason="not_configured",
            status=503,
        )
    return project


def live_connect_config():
    """The locked config — and it is now locked by construction rather than by a credential.

    This used to be the `live_connect_constraints` baked into an ephemeral token, which was a good
    mechanism: the browser held a credential it could not re-point or re-instruct. But it was a
    Developer-API-only mechanism, and it still required the browser to send a setup message that
    Google then validated against the constraints.

    Here the browser sends no setup message at all. It never learns the model name, never sees the
    system instruction, and never sees the tool declarations — they are not in the bundle and not on
    the wire. There is nothing to validate because there is nothing a client could contradict.

    Both transcriptions stay forced on. Output transcription in particular is load-bearing rather
    than a nicety: it is the only record of what the model ACTUALLY SPOKE, and digitLint.ts compares
    those digits against the tool payloads. Without it a spoken rupee figure is unverifiable.
    """
    from google.genai import types as gt

    return gt.LiveConnectConfig(
        response_modalities=["AUDIO"],
        # Content rather than a bare string because that is the form verified against Vertex Live;
        # the SDK accepts both, but only one of them has been through a real session.
        system_instruction=gt.Content(role="user", parts=[gt.Part(text=LIVE_SYSTEM_INSTRUCTION)]),
        input_audio_transcription=gt.AudioTranscriptionConfig(),
        output_audio_transcription=gt.AudioTranscriptionConfig(),
        tools=[gt.Tool(function_declarations=LIVE_TOOL_DECLARATIONS)],
        # None unless GEMINI_LIVE_LANGUAGE is set, which leaves the model to pick. See the long
        # note above LIVE_SYSTEM_INSTRUCTION for why unset is the only safe default for a
        # trilingual counter.
        speech_config=(
            gt.SpeechConfig(language_code=_LIVE_LANGUAGE) if _LIVE_LANGUAGE else None
        ),
    )


def admit_session(auth: AuthContext) -> dict:
    """Decide whether this tap may happen at all, and spend the slot if it may.

    The ORDER of the four checks is the whole content of this function:

    1. Feature flag  — free, and a service with voice off should not touch Postgres to say so.
    2. Role          — free, and a staff member who is never allowed voice must not spend their
                       salon's monthly allowance to discover that.
    3. Configuration — free, and this is the check that moved. It used to run after the claim and
                       release afterwards; see _require_configured.
    4. Admission     — the only one that writes anything, so it goes last.

    Returns the numbers the browser is told in its `ready` frame. The ledger id is NOT among them:
    it stays server-side now, because this process is the one that knows whether the session
    started, so there is nothing for a client to send back.
    """
    if not live_enabled():
        raise LiveError(
            "Voice isn't switched on yet. You can still type your question.",
            reason="disabled",
            status=503,
        )

    role = (auth.role or "").strip().upper()
    if role not in _ALLOWED_ROLES:
        raise LiveError(
            "The assistant is available to salon owners and managers. You can see your own pay "
            "under More → My pay.",
            reason="not_permitted",
            status=403,
        )

    _require_configured()

    quota = claim_session(auth)
    return {
        # None until migration 038 is applied, which release_session tolerates.
        "session_id": quota.get("ledger_id"),
        # These read `user_used`/`user_limit`, which is what migration 031's claim_ai_usage
        # actually returns. They were `used`/`limit` when this shipped, so both were silently None
        # on every response — the daily cap was invisible in the UI right up to the moment it
        # refused someone, which is most of why running out felt like it came from nowhere.
        "sessions_used_today": quota.get("user_used"),
        "sessions_per_day": quota.get("user_limit"),
    }


# ── The browser side of the socket ──────────────────────────────────────────────────────────
#
# run_live_session talks to the browser through this three-method surface rather than a Starlette
# WebSocket, for one reason: it makes the session logic testable without a server. A test transport
# is a list of frames in and a list of frames out, so the deadline, the release-on-failure path and
# the tool dispatch can all be exercised in-process. app/main.py supplies the real adapter.
#
# THE WIRE FORMAT
#   binary frame  →  raw 16-bit LE mono PCM. Audio only, in both directions, never base64. Base64
#                    would cost a third more bytes and a decode pass per 64 ms chunk on a phone,
#                    which is exactly the budget a voice UI does not have. Up at 16 kHz, down at
#                    24 kHz (INPUT_SAMPLE_RATE / OUTPUT_SAMPLE_RATE).
#   text frame    →  one JSON object with a "type". Control and transcripts only.
#
# Server → client types: ready, in_tx, out_tx, tool, tool_result, tool_error, interrupted,
#                        turn_end, error, ended.
# Client → server types: end, audio_end. NOTHING ELSE IS ACTED ON — see _pump_up.


class LiveTransport:
    """Documentation of the contract, not a base class to inherit.

    Implementations need these three methods and nothing else:

        async def send_json(payload: dict) -> None
        async def send_audio(pcm: bytes) -> None
        async def receive() -> Optional[Tuple[str, Any]]

    `receive` returns ("audio", bytes) for a binary frame, ("control", dict) for a text frame, and
    None when the client has gone away — a return, not an exception, because the client hanging up
    is the normal way a voice session ends and should not read as a failure anywhere.
    """


async def _try_send_json(transport: Any, payload: dict) -> None:
    """Best-effort final word to a socket that may already be gone.

    Used for the terminal `error`/`ended` frames. By the time those are sent the client has often
    already closed — a phone locking its screen mid-answer is the common case — and raising there
    would replace a clean teardown with a spurious traceback in the logs.
    """
    try:
        await transport.send_json(payload)
    except Exception:
        logger.debug("could not deliver terminal frame %s", payload.get("type"))


def _close_detail(exc: BaseException) -> str:
    """Everything we know about why Google hung up, for OUR logs only.

    This is the text that was invisible for a week. The SDK turns a WebSocket close into an
    APIError carrying the code and Google's own reason string, and that string is the difference
    between "the model is not allowlisted to this project" and "this account has no money on it" —
    two faults with identical symptoms at the microphone.

    It must never reach the browser. Google writes for the developer holding the billing account,
    so its reasons say things like "go to AI Studio to manage your project and billing", which on a
    salon owner's phone reads as though their Hivance subscription has lapsed.
    """
    code = getattr(exc, "code", None)
    message = getattr(exc, "message", None) or str(exc)
    return f"{type(exc).__name__} code={code} {message}"[:1200]


def _user_message_for(exc: BaseException) -> Tuple[str, str]:
    """A sentence for the salon, and a reason code for us. Never Google's own words."""
    code = getattr(exc, "code", None)
    if code == 1008 or "was not found or your project does not have access" in str(exc):
        # The model is gone or was never granted. Nothing the user did, nothing they can fix.
        return (
            "Voice is temporarily unavailable. You can still type your question.",
            "model_unavailable",
        )
    return ("Voice couldn't start. You can still type your question.", "connect_failed")


# ── The session ─────────────────────────────────────────────────────────────────────────────


async def run_live_session(auth: AuthContext, transport: Any) -> None:
    """Run one voice conversation end to end. Never raises.

    Every outcome — refused, failed, timed out, hung up — leaves as a frame on the transport, so
    the caller in app/main.py is a handful of lines and the browser always learns why it stopped
    instead of inferring it from a close code.

    THE RELEASE RULE, which is the reason `started` exists: a session that never reached
    setupComplete cost Google nothing, so it must not cost the salon a slot. Once setup HAS
    completed, Google is billing and the slot is spent — including if the user says nothing at all,
    because the session is open either way. So the refund is keyed strictly on whether
    `connect()` returned, which this process observes directly.
    """
    try:
        admitted = admit_session(auth)
    except LiveError as exc:
        await _try_send_json(
            transport, {"type": "error", "reason": exc.reason, "message": str(exc)}
        )
        return

    session_id = admitted.get("session_id")
    started = False

    try:
        client = _live_client()
        async with AsyncExitStack() as stack:
            # wait_for wraps ONLY the handshake. connect() sends the setup message and waits for
            # setupComplete before it yields, so this timeout covers exactly the part where Google
            # can leave us hanging, and not the conversation.
            session = await asyncio.wait_for(
                stack.enter_async_context(
                    client.aio.live.connect(model=_LIVE_MODEL, config=live_connect_config())
                ),
                timeout=_SETUP_TIMEOUT_SECONDS,
            )
            started = True

            await transport.send_json(
                {
                    "type": "ready",
                    "max_session_seconds": MAX_SESSION_SECONDS,
                    "input_sample_rate": INPUT_SAMPLE_RATE,
                    "output_sample_rate": OUTPUT_SAMPLE_RATE,
                    "sessions_used_today": admitted.get("sessions_used_today"),
                    "sessions_per_day": admitted.get("sessions_per_day"),
                }
            )

            # THE session cap, and it is a real one now. It used to be a setTimeout in
            # liveVoiceService.ts, which bounded a well-behaved client and nothing else. Live
            # re-bills the whole conversation context on every turn, so length costs roughly its
            # square — this is the single most important number in the file for the bill.
            try:
                await asyncio.wait_for(
                    _pump_both(session, transport, auth), timeout=MAX_SESSION_SECONDS
                )
            except asyncio.TimeoutError:
                await _try_send_json(transport, {"type": "ended", "reason": "time_limit"})
                return

        await _try_send_json(transport, {"type": "ended", "reason": "complete"})

    except asyncio.CancelledError:
        # The server is shutting down or the request was aborted. Not our failure to report, and
        # re-raising is required — swallowing CancelledError breaks task teardown.
        if not started:
            release_session(auth, session_id)
        raise
    except asyncio.TimeoutError as exc:
        # Only reachable from the handshake wait_for; the conversation's own timeout is caught
        # above. Nothing was billed, so the slot goes back.
        logger.error("Live setup timed out after %ds", _SETUP_TIMEOUT_SECONDS)
        release_session(auth, session_id)
        await _try_send_json(
            transport,
            {
                "type": "error",
                "reason": "setup_timeout",
                "message": "Voice didn't answer in time. You can still type your question.",
            },
        )
        _ = exc
    except LiveError as exc:
        if not started:
            release_session(auth, session_id)
        await _try_send_json(
            transport, {"type": "error", "reason": exc.reason, "message": str(exc)}
        )
    except Exception as exc:
        # The one place a refusal from Google is now legible. started=False here is the depleted
        # credits / ungranted model / wrong project class of fault, and it is the class that spent
        # a week looking like a working endpoint.
        logger.error("Live session failed (started=%s): %s", started, _close_detail(exc))
        message, reason = _user_message_for(exc)
        if not started:
            release_session(auth, session_id)
            await _try_send_json(
                transport, {"type": "error", "reason": reason, "message": message}
            )
        else:
            # Mid-conversation drop. The slot stays spent because Google was billing, and the
            # browser has already had audio, so this is an interruption rather than a failure to
            # start — say so differently.
            await _try_send_json(transport, {"type": "ended", "reason": "interrupted"})


async def _pump_both(session: Any, transport: Any, auth: AuthContext) -> None:
    """Run both directions until either one finishes, then tear the other down.

    Two tasks rather than one loop because the directions are genuinely independent: the model
    starts speaking while the user is still talking, and barge-in only works if the upstream pump
    is never blocked waiting on a downstream write.

    FIRST_COMPLETED is the correct wait: the user hanging up (upstream returns) and Google closing
    the conversation (downstream returns) are both complete endings, and neither should wait on the
    other to notice.
    """
    up = asyncio.ensure_future(_pump_up(session, transport))
    down = asyncio.ensure_future(_pump_down(session, transport, auth))
    try:
        done, _pending = await asyncio.wait(
            {up, down}, return_when=asyncio.FIRST_COMPLETED
        )
    finally:
        for task in (up, down):
            if not task.done():
                task.cancel()
        # gather with return_exceptions so a cancelled sibling cannot mask the real failure that
        # ended the session.
        await asyncio.gather(up, down, return_exceptions=True)

    for task in done:
        exc = task.exception()
        if exc is not None:
            raise exc


async def _pump_up(session: Any, transport: Any) -> None:
    """Browser → Gemini.

    The allowlist here is the security property that replaces the ephemeral token's locked config.
    Audio frames are forwarded. Of the text frames, exactly two verbs are acted on, and neither
    carries content. In particular there is NO path by which a client can put text into the model's
    context — no `text=`, no client content, no setup. The browser cannot rename the model, edit the
    system instruction, add a tool, or say anything the microphone did not.
    """
    from google.genai import types as gt

    mime = f"audio/pcm;rate={INPUT_SAMPLE_RATE}"
    while True:
        frame = await transport.receive()
        if frame is None:
            return

        kind, payload = frame
        if kind == "audio":
            if not payload:
                continue
            if len(payload) > _MAX_AUDIO_FRAME_BYTES:
                raise LiveError(
                    "Voice stopped unexpectedly. You can still type your question.",
                    reason="frame_too_large",
                    status=413,
                )
            await session.send_realtime_input(audio=gt.Blob(data=payload, mime_type=mime))
            continue

        verb = (payload or {}).get("type")
        if verb == "end":
            # The user tapped stop. Return rather than close, so the model's last audio can still
            # drain through the downstream pump.
            return
        if verb == "audio_end":
            # Microphone released but the turn continues; tells VAD not to wait for more speech.
            await session.send_realtime_input(audio_stream_end=True)
        # Anything else is ignored on purpose. Silently, because a client sending an unknown verb
        # is either an old bundle mid-rollout or someone poking at the socket, and neither should
        # get a reply that tells them what the other verbs are.


async def _pump_down(session: Any, transport: Any, auth: AuthContext) -> None:
    """Gemini → browser, plus tool dispatch.

    The outer loop is not decoration: the SDK's receive() deliberately STOPS at turn_complete, so
    without re-entering it a session would answer exactly one question and then go quiet — which is
    indistinguishable at the microphone from the model refusing to reply.
    """
    while True:
        async for message in session.receive():
            content = getattr(message, "server_content", None)
            if content is not None:
                await _relay_server_content(content, transport)

            tool_call = getattr(message, "tool_call", None)
            if tool_call is not None:
                await _dispatch_tool_call(session, transport, auth, tool_call)


async def _relay_server_content(content: Any, transport: Any) -> None:
    """One server_content message, unpacked in the order the browser needs it."""
    # Interruption first. It means the user started talking over the answer, and the browser has to
    # drop its queued audio BEFORE any further chunk arrives or it will play a sentence the user
    # already talked over.
    if getattr(content, "interrupted", None):
        await transport.send_json({"type": "interrupted"})

    transcription = getattr(content, "input_transcription", None)
    if transcription is not None and getattr(transcription, "text", None):
        await transport.send_json({"type": "in_tx", "text": transcription.text})

    transcription = getattr(content, "output_transcription", None)
    if transcription is not None and getattr(transcription, "text", None):
        # What the model ACTUALLY SPOKE. digitLint.ts compares these digits against the tool
        # payloads relayed below, which is the only reason a spoken rupee figure is checkable at
        # all. Forced on in live_connect_config() so it cannot be turned off by accident.
        await transport.send_json({"type": "out_tx", "text": transcription.text})

    turn = getattr(content, "model_turn", None)
    if turn is not None:
        # Parts are walked here rather than using message.data, which concatenates them and logs a
        # module-level warning the first time a turn mixes audio with anything else.
        for part in getattr(turn, "parts", None) or []:
            blob = getattr(part, "inline_data", None)
            data = getattr(blob, "data", None) if blob is not None else None
            if isinstance(data, bytes) and data:
                await transport.send_audio(data)

    if getattr(content, "turn_complete", None):
        await transport.send_json({"type": "turn_end"})


async def _dispatch_tool_call(
    session: Any, transport: Any, auth: AuthContext, tool_call: Any
) -> None:
    """Run the tools the model asked for and answer it, without stalling the audio.

    asyncio.to_thread is mandatory, not tidiness: run_live_tool does blocking HTTP to Supabase, and
    on this event loop a synchronous call would freeze the audio in both directions for the whole
    query. The user would hear the answer stop mid-word.

    The payload is also relayed to the browser. That is what makes the on-screen card and the digit
    linter possible now that the tool runs here instead of in the client — and it discloses nothing,
    because the tool ran under the caller's own JWT against their own RLS policies. The browser is
    that same user and could call the same RPC itself.
    """
    from google.genai import types as gt

    responses = []
    for call in getattr(tool_call, "function_calls", None) or []:
        name = (getattr(call, "name", None) or "").strip()
        args = dict(getattr(call, "args", None) or {})

        await transport.send_json({"type": "tool", "name": name})

        try:
            result = await asyncio.to_thread(run_live_tool, name, args, auth)
        except LiveError as exc:
            # A refusal the model can relay — "that's owner-only", "I need the commission rate".
            # It goes back as the tool's answer rather than killing the session, because the useful
            # thing for the user is to hear why.
            logger.info("Live tool %s refused: %s", name, exc.reason)
            result = {"error": str(exc)}
            await transport.send_json(
                {"type": "tool_error", "name": name, "message": str(exc)}
            )
        except Exception:
            logger.exception("Live tool %s failed", name)
            result = {"error": "That didn't work. Please try again."}
            await transport.send_json(
                {
                    "type": "tool_error",
                    "name": name,
                    "message": "That didn't work. Please try again.",
                }
            )
        else:
            await transport.send_json({"type": "tool_result", "name": name, "result": result})

        responses.append(
            gt.FunctionResponse(
                # Vertex Live does not always send an id; None is correct there and the SDK omits
                # it rather than sending a null.
                id=getattr(call, "id", None),
                name=name,
                response=result if isinstance(result, dict) else {"result": result},
            )
        )

    if responses:
        await session.send_tool_response(function_responses=responses)
