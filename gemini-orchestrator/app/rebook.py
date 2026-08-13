"""«Suggest their next visit» — one model turn, no agent.

    browser ──POST /api/ai/rebook/suggest──▶ THIS MODULE ──▶ Vertex (one generate_content)
                                                  │
                                                  ├─▶ get_rebook_ai_context()      (migration 040)
                                                  └─▶ get_branch_availability()    (migration 003)

WHY THIS IS NOT A TOOL ON THE COPILOT
--------------------------------------------------------------------------------------------
Everything else this service does goes through app/agent.py: an ADK runner, a session, a tool
loop, a conversation. That machinery is right for "why were my Tuesdays quiet last month" and
wrong for this, for four reasons:

  1. ONE SHAPE OF ANSWER. The output is a date, a time and a list of service ids. There is
     nothing to converse about, so a loop that could take three turns to get there is a
     liability — the client is standing at the till.
  2. NO HISTORY MEANS NO DRIFT. A chat turn carries the thread. Here, turn N+1 must not be
     influenced by what the model said about a different customer ten minutes ago.
  3. THE MODEL MUST NOT WRITE. A tool call cannot be reviewed before it fires. This endpoint
     returns a PROPOSAL; the booking is written by create_staff_booking() from the browser,
     after a human accepted it. Same reasoning as main.py's /api/ai/salary-rule/accept, which
     exists so a pay rule is saved from a card an owner looked at rather than from a tool call.
  4. COST. A chat turn ships ~3k tokens of system prompt and tool declarations before anybody
     says anything. This ships the history, the service menu and the open slots, and nothing else.

So: no imports from app.agent or app.agents, verified by a test rather than by intention
(tests/test_rebook.py::test_rebook_imports_no_agent_module). What IS shared is the request
boundary — auth, the usage ledger, the RLS-bound Supabase client, structured logging — because
duplicating any of those is how one of them ends up missing a check the other has.

WHO MAY ASK, AND WHY IT IS NOT main.py's _AI_ALLOWED_ROLES
--------------------------------------------------------------------------------------------
Every other AI surface is OWNER/MANAGER only, argued on cost in lib/capabilities.ts: a voice
session runs to ₹1.20 and opening that to a six-person salon multiplies the ceiling by six.

This one admits STAFF, deliberately, and the reason is where the feature happens. It is on the
checkout success screen, with the client still in the chair, and the person standing there is
usually the stylist who just did the work. Gate it like chat and the button is invisible to
everybody it was built for — the owner is in the back room.

The role list is not invented here either. It is exactly the set create_staff_booking() accepts
(OWNER, MANAGER, STAFF — migration 019), which is the only list that matters: anyone who cannot
book cannot use a suggestion. APPRENTICE is refused on that basis, not on trust, and they never
reach this anyway — NewWalkInPage's `canSetRecall` withholds the rebooking screen from them.

The cost of admitting STAFF is real and is paid in the ceilings rather than here: ratelimit.py's
'rebook_suggest' is 30/user/day against 400/org/month, so the org number binds first in a salon
of more than two. See the note above _LIMITS.

WHAT THE MODEL IS ACTUALLY FOR
--------------------------------------------------------------------------------------------
Not the date. Migration 020 computes the interval from the median gap between a customer's own
visits, and its header explains why that beats a model: it is measured rather than assumed,
instant, offline-safe and explainable. This endpoint does not replace it.

The model earns its keep on one judgement, named in that same header:

    "global colour today → root touch-up in 3 weeks is a DIFFERENT, cheaper service than what
     was just billed, and no interval math will ever infer that"

That is a claim about what was DONE, not a measurement of when. Which is why the prompt gets
today's bill, the visit history and the salon's own service menu, and why `reason` is a required
output field: a suggestion nobody can check gets either blind acceptance or blanket distrust.

WHAT THE MODEL IS NOT TRUSTED WITH
--------------------------------------------------------------------------------------------
Everything it returns is validated before the browser sees it, because a response_schema
guarantees the SHAPE of an answer and nothing about its TRUTH:

  service ids   → must appear in the catalog this branch can actually sell. Unknown ids are
                  dropped; an empty result falls back to the last visit's services.
  interval      → clamped to 1..horizon. An unclamped one suggests a date the booking RPC
                  refuses, which surfaces as "that time was just taken" for a day the salon is
                  wide open on (the exact bug migration 019 was written to fix).
  time          → must be a slot get_branch_availability() actually returned, for the real total
                  duration of the services proposed. The model chooses from a menu; it cannot
                  invent 19:45 at a salon that shuts at seven.

FAILING SOFT IS A REQUIREMENT, NOT A COURTESY
--------------------------------------------------------------------------------------------
The sheet already has an answer on screen — migration 020's arithmetic prefill, computed before
this endpoint was called. So every failure path here returns 200 with that same answer and
source='HISTORY', rather than an error: a stylist mid-checkout gets a slightly less clever date
instead of a red toast, and the ledger claim is released because Google billed us nothing.
That is the invariant migration 038 established for voice, applied to the same shape of problem.
"""
from __future__ import annotations

import json
import logging
import os
import time
from datetime import date, datetime, timedelta
from typing import Any, Optional

from pydantic import BaseModel, Field

from . import ratelimit
from .auth import AuthContext
from .observability import log_llm_call
from .supa import tenant_client

logger = logging.getLogger("hivance.orchestrator.rebook")

# Same model chat runs on, same price. Its own variable so a future pin does not need a code
# change, following the GEMINI_LIVE_MODEL precedent in app/live.py — but note that changing it
# away from GEMINI_MODEL's price invalidates ratelimit._EST_COST_PAISE['rebook_suggest'], which
# is derived from it.
_MODEL = os.environ.get("GEMINI_REBOOK_MODEL", os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite"))

# Hard ceiling on the model call.
#
# Six seconds because of what is on the other end: a stylist who has tapped a button with a
# client watching. Past about that point the honest thing is to stop waiting and show the
# arithmetic answer, which was already on screen before they tapped. Cloud Run runs
# --min-instances 0, so a cold start can eat several of these seconds before the model is even
# reached; that is the case this timeout exists for.
_MODEL_TIMEOUT_S = float(os.environ.get("REBOOK_MODEL_TIMEOUT_S", "6"))

# Fallback interval when a customer has no measurable rhythm. Mirrors DEFAULT_RECALL_DAYS in
# src/services/customerService.ts — four weeks is the most common salon cadence.
_DEFAULT_INTERVAL_DAYS = 28

# How many visits of history to show the model. Six is what the booking sheet already reads for
# its own prefill, and beyond about that the older visits stop describing the client they are now.
_VISIT_LIMIT = 6

# Candidate dates probed for real availability, as offsets from the suggested interval.
#
# Three, not one: the interval lands on whatever weekday it lands on, and that may be the salon's
# closed day or a Saturday that is already full. Offering the model a couple of neighbours means
# a suggestion survives a full day instead of collapsing to "no slots". Kept small because each
# entry is a round trip to Postgres on the critical path.
_DATE_OFFSETS = (-3, 0, 3)

# Slots are half-hour-thinned before being shown to the model, but the customer's own usual hour
# is always kept whatever it lands on — see _slot_menu.
_MENU_MAX_PER_DATE = 14


class RebookError(Exception):
    """A refusal with a sentence written for whoever is standing at the till."""

    def __init__(self, message: str, *, reason: str, status: int = 400):
        super().__init__(message)
        self.reason = reason
        self.status = status


# ── The role gate ───────────────────────────────────────────────────────────────────────────
#
# Mirrors create_staff_booking()'s require_branch_role(...ARRAY['OWNER','MANAGER','STAFF']).
# Migration 040's get_rebook_ai_context() refuses the same three, so this is the fast, friendly
# copy of a check that also holds in Postgres — not the check itself.
_ALLOWED_ROLES = frozenset({"OWNER", "MANAGER", "STAFF"})


def _require_role(auth: AuthContext) -> None:
    role = (auth.role or "").strip().upper()
    if role in _ALLOWED_ROLES:
        return
    # APPRENTICE gets the reason rather than a generic refusal: they cannot create a booking at
    # all (migration 019), so pointing them at an upgrade or a retry would both be lies.
    raise RebookError(
        "Booking suggestions are for staff who can take bookings. Ask an owner or manager to "
        "book the next visit.",
        reason="not_permitted",
        status=403,
    )


# ── What the model must return ──────────────────────────────────────────────────────────────


class _Suggestion(BaseModel):
    """The model's answer, before validation. Every field is re-checked in _resolve()."""

    interval_days: int = Field(description="Days from today until the next visit.")
    preferred_time: Optional[str] = Field(
        default=None, description="One of the offered slots, exactly as given, HH:MM."
    )
    service_ids: list[str] = Field(
        default_factory=list, description="Catalog ids from the offered menu only."
    )
    reason: str = Field(description="One short sentence naming the evidence.")


# response_schema, hand-written rather than derived from the Pydantic model, because Vertex
# rejects the extra keys pydantic emits (`title`, `$defs`, `anyOf` with null). Keep the two in
# step; the model above is what actually parses the reply.
_RESPONSE_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "interval_days": {"type": "INTEGER"},
        "preferred_time": {"type": "STRING"},
        "service_ids": {"type": "ARRAY", "items": {"type": "STRING"}},
        "reason": {"type": "STRING"},
    },
    "required": ["interval_days", "service_ids", "reason"],
}


_SYSTEM_PROMPT = """\
You plan the next salon visit for a client who is standing at the counter right now, having just
paid. A stylist will read your answer, glance at it, and either tap accept or fix it. Write for
that glance.

You are given: this client's recent visits (newest first, the first one may be today's), the
services this branch can sell, and the open slots on three candidate dates.

HOW TO CHOOSE THE SERVICES
- Start from what they had on their most recent visit. "Same again" is right more often than
  anything clever, and most of your answers should be exactly that.
- Change it only when the service they just had implies a DIFFERENT follow-up. The clearest
  cases: a full/global colour is followed by a root touch-up, not another full colour; a first
  keratin or smoothing treatment is followed by a maintenance wash, not a repeat; a very short
  cut needs a shape-up sooner than a long one. Never invent a service that is not in the menu.
- Drop add-ons they clearly buy occasionally rather than every time.

HOW TO CHOOSE THE INTERVAL
- Their own rhythm, visible in the gaps between the dates you were given, beats any general rule
  about how often a service is repeated. Use it unless the service you are proposing has its own
  obvious cadence (roots show at about three weeks whatever their habit).
- Answer in days from today.

HOW TO CHOOSE THE TIME
- Prefer the time of day they actually come in. `booked_time` is the time they agreed to arrive
  and is the better signal; `billed_time` is when they paid, so it is the END of a visit — a
  client billed at 19:00 probably arrived around 18:00.
- You MUST return one of the offered slots for one of the offered dates, copied exactly. If no
  slot near their usual time is open, pick the closest one that is.

THE REASON
- One sentence, under 110 characters, in plain English a stylist would say out loud.
- Name the evidence: what they had, or how often they come. "Colour done today, so roots need
  evening out in about three weeks." "She's been in every 5 weeks for a cut."
- Never mention history you were not given, and never pad it with pleasantries.
"""


# ── The read ────────────────────────────────────────────────────────────────────────────────


def _context(auth: AuthContext, customer_id: str) -> dict:
    """This customer's history + the branch's service menu (migration 040)."""
    client = tenant_client(auth.token)
    res = client.rpc(
        "get_rebook_ai_context",
        {"p_customer_id": customer_id, "p_visit_limit": _VISIT_LIMIT},
    ).execute()
    data = res.data
    if isinstance(data, list):
        data = data[0] if data else None
    if not isinstance(data, dict):
        raise RebookError(
            "Could not read this client's visit history.", reason="no_context", status=502
        )
    return data


def _availability(auth: AuthContext, branch_id: str, day: str, duration: int) -> list[str]:
    """Open slot times for one date, as 'HH:MM'. Empty on a closed/full day or any failure.

    p_ignore_horizon mirrors what the booking sheet passes (bookingService.ts fetchAvailability):
    max_advance_days is a policy about strangers booking online unattended, and it was never
    meant to stop a stylist writing down an appointment the client just agreed to in the chair.
    Everything that describes whether the salon is actually open — closures, holidays, pauses,
    operating hours, capacity — still applies.
    """
    try:
        res = tenant_client(auth.token).rpc(
            "get_branch_availability",
            {
                "p_branch_id": branch_id,
                "p_date": day,
                "p_duration_minutes": duration,
                "p_ignore_horizon": True,
            },
        ).execute()
    except Exception as exc:
        # A closed day and an unreachable database both produce "no slots" here, and the
        # difference does not change what this endpoint can do: _resolve() falls back to a
        # date-only suggestion, which the sheet then fills a time for from its own grid.
        logger.warning("availability read failed for %s on %s: %s", branch_id, day, exc)
        return []
    rows = res.data or []
    return [
        str(r["slot_time"])[:5]
        for r in rows
        if isinstance(r, dict) and r.get("is_available") and r.get("slot_time")
    ]


# ── Arithmetic, which is also the fallback ──────────────────────────────────────────────────


def _median_interval(visits: list[dict]) -> tuple[Optional[int], str]:
    """Median gap between consecutive visit dates, and where it came from.

    The same computation migration 020 does in SQL, repeated here because this module is handed
    the visit list rather than 020's summary — and because it is the answer every failure path
    returns. Median, not mean, for 020's stated reason: one forgotten five-month gap would drag
    a mean out to nonsense while a median shrugs it off.
    """
    days = sorted(
        {v["date"] for v in visits if v.get("date")},
        reverse=True,
    )
    gaps = []
    for newer, older in zip(days, days[1:]):
        try:
            gap = (date.fromisoformat(newer) - date.fromisoformat(older)).days
        except (TypeError, ValueError):
            continue
        if gap > 0:
            gaps.append(gap)

    if not gaps:
        return None, "FIRST_VISIT" if days else "NO_HISTORY"

    gaps.sort()
    mid = len(gaps) // 2
    median = gaps[mid] if len(gaps) % 2 else round((gaps[mid - 1] + gaps[mid]) / 2)
    return median, "CUSTOMER_MEDIAN" if len(gaps) >= 2 else "SINGLE_GAP"


def _last_visit_services(visits: list[dict], catalog_ids: set[str]) -> list[str]:
    """Bookable service ids from the most recent visit — the "same again" answer."""
    if not visits:
        return []
    return [
        str(item["catalog_item_id"])
        for item in visits[0].get("items") or []
        if item.get("bookable") and str(item.get("catalog_item_id") or "") in catalog_ids
    ]


def _usual_hour(visits: list[dict]) -> Optional[str]:
    """The time of day this client tends to come in, preferring agreed arrivals over checkouts."""
    for v in visits:
        if v.get("booked_time"):
            return str(v["booked_time"])[:5]
    for v in visits:
        if v.get("billed_time"):
            return str(v["billed_time"])[:5]
    return None


def _minutes(hhmm: str) -> Optional[int]:
    try:
        h, m = hhmm.split(":")[:2]
        return int(h) * 60 + int(m)
    except (AttributeError, ValueError):
        return None


def _nearest(slots: list[str], target: Optional[str]) -> Optional[str]:
    """The offered slot closest to `target`, or the first one if there is no target.

    Exact ties break LATER, not earlier. A client who usually comes at 16:00 and is offered
    15:30 or 16:30 is more likely to still be at work at half three than to be busy at half
    four — so the second term of the sort key is negative minutes.
    """
    if not slots:
        return None
    want = _minutes(target) if target else None
    if want is None:
        return slots[0]
    return min(slots, key=lambda s: (abs((_minutes(s) or 0) - want), -(_minutes(s) or 0)))


def _slot_menu(slots: list[str], usual: Optional[str]) -> list[str]:
    """Thin a day's slot grid to something worth spending tokens on.

    A ten-hour day at fifteen-minute granularity is forty slots; three of those is most of the
    prompt. Half-hour slots read the way a person says a time anyway ("half four"), so they are
    kept and the rest dropped — EXCEPT the slot nearest this client's usual hour, which is added
    back whatever it lands on. Dropping 16:45 from a 16:45 client's menu would force the model
    to move them, which is the one thing the menu exists to prevent.
    """
    if not slots:
        return []
    half_hours = [s for s in slots if s.endswith((":00", ":30"))] or list(slots)
    keep = dict.fromkeys(half_hours[:_MENU_MAX_PER_DATE])
    near = _nearest(slots, usual)
    if near and near not in keep:
        keep[near] = None
    return sorted(keep)


# ── The model turn ──────────────────────────────────────────────────────────────────────────


def _client():
    """A Vertex genai client on this service's own credentials — no API key.

    `vertexai=True` explicitly, for the reason spelled out in live._live_client(): the other
    surface is the Gemini Developer API, and that is the account with no credit on it. Inheriting
    GOOGLE_GENAI_USE_VERTEXAI would let an unset env var move this onto a billing account where
    every call is refused.
    """
    from google.genai import Client

    project = os.environ.get("GOOGLE_CLOUD_PROJECT", "").strip()
    if not project:
        raise RebookError(
            "Suggestions aren't set up on this salon yet.", reason="not_configured", status=503
        )
    location = os.environ.get("GOOGLE_CLOUD_LOCATION", "global").strip() or "global"
    return Client(vertexai=True, project=project, location=location)


def _ask_model(payload: dict) -> Optional[_Suggestion]:
    """One generate_content call. Returns None on anything at all going wrong.

    Every failure is None rather than an exception because the caller's answer to all of them is
    identical — return the arithmetic suggestion — and distinguishing a timeout from a safety
    block from a malformed reply would only produce four branches that do the same thing.
    """
    from google.genai import types

    started = time.monotonic()
    try:
        response = _client().models.generate_content(
            model=_MODEL,
            contents=json.dumps(payload, separators=(",", ":"), default=str),
            config=types.GenerateContentConfig(
                system_instruction=_SYSTEM_PROMPT,
                response_mime_type="application/json",
                response_schema=_RESPONSE_SCHEMA,
                # Low but not zero. Zero makes every salon's suggestion for a similar-looking
                # client identical, which reads as canned once an owner has seen it twice; high
                # makes the same client get a different plan on two taps a minute apart, which
                # reads as broken. This is a judgement about wording far more than about dates —
                # the dates are constrained by the offered slots either way.
                temperature=0.2,
                max_output_tokens=400,
                http_options=types.HttpOptions(timeout=int(_MODEL_TIMEOUT_S * 1000)),
            ),
        )
    except Exception:
        logger.warning("rebook model call failed", exc_info=True)
        return None

    ms = (time.monotonic() - started) * 1000
    usage = getattr(response, "usage_metadata", None)
    log_llm_call(
        model=_MODEL,
        input_tokens=getattr(usage, "prompt_token_count", None),
        output_tokens=getattr(usage, "candidates_token_count", None),
        cached_tokens=getattr(usage, "cached_content_token_count", None),
        ms=ms,
    )

    try:
        return _Suggestion.model_validate_json(response.text or "")
    except Exception:
        # A response_schema makes this rare, not impossible: a safety block or a truncated reply
        # both arrive as text that will not parse.
        logger.warning("rebook model returned unusable JSON: %r", (response.text or "")[:200])
        return None


# ── Validation and resolution ───────────────────────────────────────────────────────────────


def _resolve(
    auth: AuthContext,
    branch_id: str,
    suggestion: Optional[_Suggestion],
    *,
    ctx: dict,
    fallback_days: int,
    fallback_services: list[str],
    catalog: dict[str, dict],
    today: date,
    horizon: int,
    usual: Optional[str],
) -> dict:
    """Turn a model answer (or None) into a proposal the booking RPC will accept.

    This is where the model stops being trusted. Order matters: services first, because they
    determine the total duration, and duration determines which slots are actually open.
    """
    ai = suggestion is not None

    # ── Services ────────────────────────────────────────────────────────────────────────────
    # Unknown, retired and cross-branch ids are dropped rather than rejected wholesale: a reply
    # that got three of four ids right is still useful, and the fourth would have been a chip
    # the sheet could not render.
    picked: list[str] = []
    if suggestion:
        for raw in suggestion.service_ids:
            sid = str(raw or "").strip()
            if sid in catalog and sid not in picked:
                picked.append(sid)
        dropped = len(suggestion.service_ids) - len(picked)
        if dropped:
            logger.info("rebook: dropped %d service id(s) not in this branch's menu", dropped)
    if not picked:
        # No usable services means the model's service judgement contributed nothing, so the
        # answer reverts to "same again" — which is what migration 020 would have said.
        picked = list(fallback_services)
        if suggestion and suggestion.service_ids:
            ai = False

    duration = sum(catalog[sid].get("duration_minutes") or 30 for sid in picked) or 30

    # ── Interval ────────────────────────────────────────────────────────────────────────────
    days = suggestion.interval_days if suggestion else fallback_days
    try:
        days = int(days)
    except (TypeError, ValueError):
        days = fallback_days
    if days < 1 or days > horizon:
        logger.info("rebook: clamped interval %s into 1..%d", days, horizon)
        days = max(1, min(days, horizon))

    # ── Date and time, against real availability ────────────────────────────────────────────
    # Re-probed with the duration of the services actually chosen. The menu the model saw was
    # built from the fallback duration, so a longer proposal can legitimately have fewer slots
    # open than it was offered — and a slot that no longer fits is not a slot.
    wanted_time = (suggestion.preferred_time or "").strip()[:5] if suggestion else ""
    resolved_date: Optional[str] = None
    resolved_time: Optional[str] = None

    for offset in _candidate_order(days, horizon):
        day = (today + timedelta(days=offset)).isoformat()
        slots = _availability(auth, branch_id, day, duration)
        if not slots:
            continue
        resolved_date = day
        if wanted_time in slots:
            resolved_time = wanted_time
        else:
            # The model asked for a time that is not open at this duration. Snapping to the
            # nearest open slot is better than returning nothing: the stylist wanted "late
            # afternoon", and 16:30 instead of 16:00 is a correction they would have made
            # themselves. Their own usual hour is the tiebreak when the model gave no time.
            resolved_time = _nearest(slots, wanted_time or usual)
            if wanted_time:
                logger.info("rebook: %s not open at %dmin, snapped to %s", wanted_time, duration, resolved_time)
        break

    if resolved_date is None:
        # Nothing open on any candidate. Return the date anyway with no time — the sheet's own
        # slot grid then shows the truth for that day, which is better than a refusal that makes
        # the stylist start from scratch.
        resolved_date = (today + timedelta(days=days)).isoformat()

    reason = (suggestion.reason or "").strip() if suggestion else ""
    return {
        "date": resolved_date,
        "time": resolved_time,
        "serviceIds": picked,
        "durationMinutes": duration,
        "intervalDays": (date.fromisoformat(resolved_date) - today).days,
        "reason": reason[:160] if reason else _history_reason(ctx, fallback_days),
        "source": "AI" if ai and reason else "HISTORY",
        "visitCount": int(ctx.get("visit_count") or 0),
    }


def _candidate_order(days: int, horizon: int) -> list[int]:
    """Day offsets to try, nearest-to-the-interval first, de-duplicated and in range."""
    ordered = sorted(_DATE_OFFSETS, key=abs)
    out: list[int] = []
    for delta in ordered:
        offset = days + delta
        if 1 <= offset <= horizon and offset not in out:
            out.append(offset)
    return out or [max(1, min(days, horizon))]


def _history_reason(ctx: dict, days: int) -> str:
    """What to say when the answer came from arithmetic rather than the model.

    Never left blank. The rule this keeps is written down in customerService.ts: a suggestion
    with no reason attached gets either blind acceptance or blanket distrust, and one short
    sentence prevents both.
    """
    visits = int(ctx.get("visit_count") or 0)
    if visits <= 1:
        return "Based on today's visit — no pattern to go on yet."
    weeks = round(days / 7)
    if days >= 14 and weeks >= 2:
        return f"They've been coming in about every {weeks} weeks."
    return f"They've been coming in about every {days} days."


# ── The entry point ─────────────────────────────────────────────────────────────────────────


def suggest(auth: AuthContext, customer_id: str, branch_id: str) -> dict:
    """Propose the next visit for one customer. Raises RebookError; never returns an error shape.

    The order of the checks is the point of this function:

        role  →  history+menu  →  phone  →  METER  →  model  →  validate

    Everything that can refuse for free refuses before the ledger is touched, so a salon is never
    charged an action to be told they cannot have it. That is live._require_configured()'s stated
    lesson ("a release can fail, an unmade claim cannot") applied here.
    """
    _require_role(auth)

    if not customer_id or not branch_id:
        raise RebookError("Missing customer or branch.", reason="invalid_request")

    ctx = _context(auth, customer_id)

    if not ctx.get("found"):
        # Cross-org ids land here too — migration 040 returns found=false rather than admitting
        # the row exists somewhere else.
        raise RebookError("That client isn't on file.", reason="not_found", status=404)

    # The phone precondition. appointments.customer_phone must match '^[0-9]{10,15}$' (migration
    # 001) and create_staff_booking() passes it through unvalidated, so a malformed number fails
    # at the INSERT as a raw constraint violation. Refusing here means the salon is told what to
    # fix, and is not billed a model call to find out.
    if not ctx.get("phone_bookable"):
        raise RebookError(
            "This client needs a 10-digit mobile number before you can book them. Add it on "
            "their profile and try again.",
            reason="no_phone",
        )

    catalog = {
        str(item["id"]): item
        for item in ctx.get("catalog") or []
        if isinstance(item, dict) and item.get("id")
    }
    if not catalog:
        raise RebookError(
            "This branch has no bookable services yet. Add them under Services & prices.",
            reason="no_catalog",
        )

    visits = [v for v in (ctx.get("visits") or []) if isinstance(v, dict)]
    horizon = int(ctx.get("horizon_days") or 180)
    try:
        today = date.fromisoformat(str(ctx.get("today")))
    except (TypeError, ValueError):
        today = datetime.utcnow().date()

    median, _basis = _median_interval(visits)
    fallback_days = min(median or _DEFAULT_INTERVAL_DAYS, horizon)
    fallback_services = _last_visit_services(visits, set(catalog))
    usual = _usual_hour(visits)

    # Meter here and not earlier: everything above can refuse without spending anything, and a
    # refusal that costs the salon an action is the bug migration 038 was written to undo.
    #
    # fail_open matches chat's reasoning rather than voice's — an unmetered suggestion costs
    # ~₹0.12, so a counting outage costing rupees beats taking rebooking away from every salon at
    # once. Nothing here runs unbounded the way a voice session can.
    claim = ratelimit.claim(auth, "rebook_suggest")
    ledger_id = claim.get("ledger_id") if isinstance(claim, dict) else None

    # The menu. Probed at the fallback duration because the real one is not known until the model
    # has chosen; _resolve() re-probes with the actual figure before returning anything.
    probe_duration = sum(
        catalog[sid].get("duration_minutes") or 30 for sid in fallback_services
    ) or 30
    offered: dict[str, list[str]] = {}
    for offset in _candidate_order(fallback_days, horizon):
        day = (today + timedelta(days=offset)).isoformat()
        menu = _slot_menu(_availability(auth, branch_id, day, probe_duration), usual)
        if menu:
            offered[day] = menu

    suggestion = _ask_model(
        {
            "today": today.isoformat(),
            "usual_arrival_time": usual,
            "measured_interval_days": median,
            "visits": visits,
            "service_menu": [
                {
                    "id": sid,
                    "name": item.get("name"),
                    "price": item.get("price"),
                    "duration_minutes": item.get("duration_minutes"),
                }
                for sid, item in catalog.items()
            ],
            "open_slots": offered,
        }
    ) if offered else None

    if suggestion is None and ledger_id:
        # Google billed nothing, so the salon pays nothing. Same invariant as migration 038.
        # Note this covers the no-slots case as well: if the salon is closed on every candidate
        # date the model was never called at all.
        ratelimit.release(auth, "rebook_suggest", ledger_id)

    return _resolve(
        auth,
        branch_id,
        suggestion,
        ctx=ctx,
        fallback_days=fallback_days,
        fallback_services=fallback_services,
        catalog=catalog,
        today=today,
        horizon=horizon,
        usual=usual,
    )
