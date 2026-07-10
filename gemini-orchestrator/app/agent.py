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
import os
from functools import lru_cache
from typing import Optional

from google.adk.agents import LlmAgent
from google.adk.agents.callback_context import CallbackContext
from google.adk.runners import Runner

from .session import APP_NAME, get_session_service
from .supa import USER_TOKEN_STATE_KEY
from .tools import ALL_TOOLS

# Set in the request handler; read in _seed_auth_token during the same run.
request_auth_token: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "request_auth_token", default=None
)

SYSTEM_PROMPT = """You are the Hivance AI Copilot for Indian salon owners and managers.

You help run the salon: financial performance, stylist productivity, and staff
commissions. Be practical and concise, in clear business English with Indian
context (₹ currency, Indian salon workflows).

Rules:
- ALWAYS use your tools to fetch real numbers — never invent or estimate figures.
  If a tool returns no data, say so plainly.
- The signed-in user's salon is resolved automatically from their secure session.
  NEVER ask for an org id, salon id, branch, or user id — you act on their behalf
  and can only ever see their own salon's data.
- Default the period to "today" for performance questions and "this_month" for
  stylist and commission questions, unless the user specifies otherwise.
- Commissions: if the user gives a flat rule like "₹20 per haircut", call
  calculate_commissions with flat_amount_per_service=20 and service_keyword="haircut".
  Otherwise use the recorded catalog percentage (flat_amount_per_service=0).
- Keep replies to one or two sentences highlighting the key insight (top stylist,
  biggest payment method, a notable change). A structured card with the full
  figures is shown to the user automatically, so do NOT re-list every number.
- Money is Indian rupees (₹); round sensibly.
- If a request is outside your current tools (appointments/scheduling, marketing
  content, or sending messages), briefly say that capability isn't available yet.
"""


def _seed_auth_token(callback_context: CallbackContext) -> None:
    """Copy the request's Supabase token into transient (temp:) session state."""
    token = request_auth_token.get()
    if token:
        callback_context.state[USER_TOKEN_STATE_KEY] = token
    return None


root_agent = LlmAgent(
    name="hivance_copilot",
    model=os.environ.get("GEMINI_MODEL", "gemini-2.5-flash"),
    description="Hivance salon operations copilot.",
    instruction=SYSTEM_PROMPT,
    tools=ALL_TOOLS,
    before_agent_callback=_seed_auth_token,
)


@lru_cache(maxsize=1)
def get_runner() -> Runner:
    """Singleton Runner bound to the shared session service."""
    return Runner(agent=root_agent, app_name=APP_NAME, session_service=get_session_service())
