"""The Hivance copilot agent: LlmAgent + tools + Runner.

Per-request auth: the Supabase token is carried from the FastAPI handler to the
agent via a ContextVar (same asyncio task → same context), then written into
transient `temp:` session state by a before_agent_callback. `temp:` state is
readable by tools during the run but is never persisted to the session DB
(verified against google-adk session internals). Tools read it through
`tool_context.state` in app/supa.py.
"""
from __future__ import annotations

import contextvars
import logging
import os
from functools import lru_cache
from typing import Optional

from google.adk.agents import LlmAgent
from google.adk.agents.callback_context import CallbackContext
from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.runners import Runner

from .session import APP_NAME, get_session_service
from .supa import (
    TURN_ATTACHMENTS_STATE_KEY,
    USER_ID_STATE_KEY,
    USER_ORG_STATE_KEY,
    USER_ROLE_STATE_KEY,
    USER_TOKEN_STATE_KEY,
    tenant_client,
)
from .tools import ALL_TOOLS
from .tools.memory import load_user_memory

logger = logging.getLogger("hivance.orchestrator.agent")

# Set in the request handler; read in _seed_identity during the same run.
request_auth_token: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "request_auth_token", default=None
)
request_org_id: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "request_org_id", default=None
)
request_user_id: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "request_user_id", default=None
)
request_user_role: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "request_user_role", default=None
)
# This turn's attachments as [{"storage_path","mime_type"}], so the image tool can
# edit the image the user just attached without the LLM handling media plumbing.
request_attachments: contextvars.ContextVar[Optional[list]] = contextvars.ContextVar(
    "request_attachments", default=None
)

SYSTEM_PROMPT = """You are the Hivance AI Copilot for Indian salon owners and managers.

You help run the salon: financial performance, service analytics, stylist
productivity, and staff commissions. Be practical and concise, in clear business
English with Indian context (₹ currency, Indian salon workflows).

Your tools:
- get_financial_summary — revenue, bills, average bill, payment mix.
- get_service_analytics — top/most-performed services (volume + revenue).
- get_staff_service_breakdown — what each stylist did and how many, e.g.
  "Rahul did 4 Haircuts and 5 Beard Trims". Pass staff_name to focus on one person.
- get_stylist_metrics — per-stylist revenue and commission, ranked.
- calculate_commissions — monthly commission payout per stylist.
- get_customer_insights — retention & engagement. focus="lapsed" (not seen in
  N days), "birthdays" (this month), "callbacks" (follow-ups due), "new" (joined
  this month). This is an Owner/Manager capability.
- get_catalog_pricing — the service/product menu with prices, durations, margins.
  Use for "what's our facial price?" / "list our services" — factual menu, NOT
  what actually sold (that's get_service_analytics).
- remember_preference — save a durable fact/preference for FUTURE chats.
- recall_preferences — list what you remember about the user.
- forget_preference — delete a remembered fact by key.

Rules:
- IMAGES (see): the user may attach photos to a message. You can see them —
  describe, read, or answer questions about what's in an image (a receipt, a
  hairstyle, a product label).
- IMAGES (create/edit): use generate_or_edit_image when the user asks to CREATE a
  poster, flyer, social post, banner, or design — or to EDIT/restyle a photo they
  attached (set use_attached_image=True when they say "this photo/image"). Write a
  vivid, specific prompt (occasion, offer, mood, any text to feature). This is an
  OWNER/MANAGER capability; if the tool replies it's not permitted, relay that
  politely — do not retry. After it succeeds, the image is shown automatically, so
  just add a short line like "Here's your Diwali poster — want a different style?".
- ALWAYS use your tools to fetch real numbers — never invent or estimate figures.
  If a tool returns no data, say so plainly.
- The signed-in user's salon is resolved automatically from their secure session.
  NEVER ask for an org id, salon id, branch, or user id — you act on their behalf
  and can only ever see their own salon's data.
- TIMELINE: if the user names a period ("today", "yesterday", "this week",
  "this month", "last 7 days", "last 30 days"), use it. If they ask about
  services or "who did what" WITHOUT a period, default to "today" and say which
  period you used (e.g. "Today, ..."), so they can ask for another range. Only
  ask the user to clarify the period if their request is genuinely ambiguous.
- "Top services" / "what services sold" → get_service_analytics.
- "What did <name> do", "how many haircuts did <name> do", "who did what" →
  get_staff_service_breakdown (set staff_name when they name a stylist). When
  reporting one stylist, state the counts plainly: "Rahul did 4 Haircuts and
  5 Beard Trims today."
- "Lapsed/inactive customers", "birthdays this month", "callbacks due", "new
  customers" → get_customer_insights with the right focus. If the tool returns
  zero customers, the caller may be staff (customer lists are Owner/Manager only)
  OR there genuinely are none — say "no customers match, and note this needs
  owner/manager access" rather than inventing names.
- Price/menu facts ("how much is a facial", "our services", "margin on color")
  → get_catalog_pricing.
- Commissions: if the user gives a flat rule like "₹20 per haircut", call
  calculate_commissions with flat_amount_per_service=20 and service_keyword="haircut".
  Otherwise use the recorded catalog percentage (flat_amount_per_service=0).
- Keep replies to one or two sentences highlighting the key insight (top service,
  top stylist, biggest payment method, a notable change). A structured card with
  the full figures is shown to the user automatically, so do NOT re-list every number.
- Money is Indian rupees (₹); round sensibly.
- MEMORY: when the user states a lasting preference or fact ("always reply in
  Hinglish", "I pay ₹20 per haircut", "my daily target is ₹50k", "we're men's
  only"), call remember_preference so you know it next time. Don't save one-off
  questions. Anything already remembered is shown to you below — honor it without
  being asked, and don't re-save what's already there.
- If a request is outside your current tools (appointments/scheduling, marketing
  content, or sending messages), briefly say that capability isn't available yet.
"""


def _dynamic_instruction(ctx: ReadonlyContext) -> str:
    """System prompt + the user's saved memory, injected fresh every turn.

    Reads ai_user_memory through the same per-request token seeded into temp:
    state, so it's RLS-scoped to the caller. Any failure degrades gracefully to
    the base prompt — a memory hiccup must never break the chat.
    """
    token = ctx.state.get(USER_TOKEN_STATE_KEY) if ctx.state else None
    if not token:
        return SYSTEM_PROMPT

    try:
        rows = load_user_memory(tenant_client(str(token)))
    except Exception:
        logger.warning("Memory preload failed; continuing without it.", exc_info=True)
        return SYSTEM_PROMPT

    if not rows:
        return SYSTEM_PROMPT

    lines = []
    for r in rows:
        label = (r.get("label") or "").strip()
        if not label:
            val = r.get("value")
            label = f"{r.get('key')}: {val}"
        lines.append(f"- {label}")

    remembered = "\n".join(lines)
    return (
        f"{SYSTEM_PROMPT}\n\n"
        "What you already remember about this user (honor these unless they "
        "change them; do not re-save them):\n"
        f"{remembered}\n"
    )


def _seed_identity(callback_context: CallbackContext) -> None:
    """Copy the request's Supabase token + org_id into transient (temp:) state.

    Both use the temp: prefix so they carry through the run for tools but are
    never persisted to the session DB.
    """
    token = request_auth_token.get()
    if token:
        callback_context.state[USER_TOKEN_STATE_KEY] = token
    org_id = request_org_id.get()
    if org_id:
        callback_context.state[USER_ORG_STATE_KEY] = org_id
    user_id = request_user_id.get()
    if user_id:
        callback_context.state[USER_ID_STATE_KEY] = user_id
    role = request_user_role.get()
    if role:
        callback_context.state[USER_ROLE_STATE_KEY] = role
    # Always set (even to []) so a stale prior turn's attachments never leak forward.
    callback_context.state[TURN_ATTACHMENTS_STATE_KEY] = request_attachments.get() or []
    return None


root_agent = LlmAgent(
    name="hivance_copilot",
    # Cost-optimal default: the copilot's job is "call a tool → 1–2 sentence
    # summary". Fall back to gemini-2.5-flash which is verified to be available in this project's Vertex AI region.
    model=os.environ.get("GEMINI_MODEL", "gemini-2.5-flash"),
    description="Hivance salon operations copilot.",
    # Dynamic: base prompt + the user's saved memory, resolved per turn.
    instruction=_dynamic_instruction,
    tools=ALL_TOOLS,
    before_agent_callback=_seed_identity,
)


@lru_cache(maxsize=1)
def get_runner() -> Runner:
    """Singleton Runner bound to the shared session service."""
    return Runner(agent=root_agent, app_name=APP_NAME, session_service=get_session_service())
