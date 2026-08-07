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

from .agents.master.prompts import SYSTEM_PROMPT, build_instruction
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


def _dynamic_instruction(ctx: ReadonlyContext) -> str:
    """Block 1 (SYSTEM_PROMPT, constant) + Block 2 (this user's saved memory).

    Reads ai_user_memory through the same per-request token seeded into temp:
    state, so it's RLS-scoped to the caller. Any failure degrades gracefully to
    the base prompt — a memory hiccup must never break the chat.

    build_instruction() only ever appends to SYSTEM_PROMPT, never rewrites it,
    so this function's output shares a byte-identical Block 1 prefix across
    every user and every turn (I8) — see agents/master/prompts.py.
    """
    token = ctx.state.get(USER_TOKEN_STATE_KEY) if ctx.state else None
    if not token:
        return SYSTEM_PROMPT

    try:
        rows = load_user_memory(tenant_client(str(token)))
    except Exception:
        logger.warning("Memory preload failed; continuing without it.", exc_info=True)
        return SYSTEM_PROMPT

    lines = []
    for r in rows:
        label = (r.get("label") or "").strip()
        if not label:
            val = r.get("value")
            label = f"{r.get('key')}: {val}"
        lines.append(f"- {label}")

    return build_instruction(lines)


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
