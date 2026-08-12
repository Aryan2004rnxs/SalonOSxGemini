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
import time
from functools import lru_cache
from typing import Any, Optional

from google.adk.agents import LlmAgent
from google.adk.agents.callback_context import CallbackContext
from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.adk.tools import ToolContext
from google.adk.tools.base_tool import BaseTool

from . import observability
from .agents.analyst.agent import analyst
from .agents.master.prompts import SYSTEM_PROMPT, build_instruction
from .session import APP_NAME, get_session_service
from .supa import (
    TURN_ATTACHMENTS_STATE_KEY,
    USER_BRANCH_STATE_KEY,
    USER_ID_STATE_KEY,
    USER_ORG_STATE_KEY,
    USER_PLAN_STATE_KEY,
    USER_ROLE_STATE_KEY,
    USER_TOKEN_STATE_KEY,
    plan_from_state,
    role_from_state,
    tenant_client,
)
from .tools import ALL_TOOLS
from .tools.memory import load_user_memory
# Imported from tools/ rather than implemented here for the same layering reason
# agents/analyst/agent.py imports its linter callback from tools/analyst_tool.py: the guard
# needs services/narration/*, and tools/ is the layer allowed to reach it (doc 10 §3).
from .tools.pay_guard import lint_pay_narration, track_pay_payload

logger = logging.getLogger("hivance.orchestrator.agent")

# Local-dev fallback only — deploy.sh and cloudbuild.yaml set GEMINI_MODEL explicitly, and
# deploy.sh carries the cost arithmetic for why this id and not gemini-3.6-flash. Kept here so
# `uvicorn app.main:app` with no env still runs the same model production does.
DEFAULT_MODEL = "gemini-3.5-flash-lite"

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
# May legitimately be None (an org-wide OWNER session) — see supa.branch_from_state.
request_branch_id: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "request_branch_id", default=None
)
# Billing entitlement (migration 027). None on pre-027 tokens; plan_from_state reads that as FULL.
request_plan_code: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "request_plan_code", default=None
)
# This turn's attachments as [{"storage_path","mime_type"}], so the image tool can
# edit the image the user just attached without the LLM handling media plumbing.
request_attachments: contextvars.ContextVar[Optional[list]] = contextvars.ContextVar(
    "request_attachments", default=None
)


def _dynamic_instruction(ctx: ReadonlyContext) -> str:
    """Block 1 (SYSTEM_PROMPT, constant) + Block 2 (verified identity, saved memory).

    Reads ai_user_memory through the same per-request token seeded into temp:
    state, so it's RLS-scoped to the caller. Any failure degrades gracefully to
    identity-only — a memory hiccup must never break the chat, and must never
    cost the model its knowledge of WHO it is talking to.

    Role and plan come from the verified JWT via temp: state, not from anything
    said in the conversation. Without them the prompt has to guess, which is how
    an owner asking "what is Rahul's salary" got told "I can only provide your own
    salary information" — the model hedging toward the stylist branch of a prompt
    written for an audience main.py:_require_ai_role no longer admits.

    build_instruction() only ever appends to SYSTEM_PROMPT, never rewrites it, so
    this function's output shares a byte-identical Block 1 prefix across every
    user and every turn (I8) — see agents/master/prompts.py.
    """
    state = ctx.state if ctx.state else None
    role = role_from_state(state) if state else ""
    plan = plan_from_state(state) if state else "FULL"

    token = state.get(USER_TOKEN_STATE_KEY) if state else None
    if not token:
        # No token means no RLS-scoped read is possible, but identity is already
        # known from the seeded claims — so still tell the model who is asking.
        return build_instruction([], role=role or None, plan_code=plan)

    try:
        rows = load_user_memory(tenant_client(str(token)))
    except Exception:
        logger.warning("Memory preload failed; continuing without it.", exc_info=True)
        return build_instruction([], role=role or None, plan_code=plan)

    lines = []
    for r in rows:
        label = (r.get("label") or "").strip()
        if not label:
            val = r.get("value")
            label = f"{r.get('key')}: {val}"
        lines.append(f"- {label}")

    return build_instruction(lines, role=role or None, plan_code=plan)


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
    branch_id = request_branch_id.get()
    if branch_id:
        callback_context.state[USER_BRANCH_STATE_KEY] = branch_id
    plan_code = request_plan_code.get()
    if plan_code:
        callback_context.state[USER_PLAN_STATE_KEY] = plan_code
    # Always set (even to []) so a stale prior turn's attachments never leak forward.
    callback_context.state[TURN_ATTACHMENTS_STATE_KEY] = request_attachments.get() or []
    return None


# ── F9 structured logging: route_decision, llm_call, tool_call (doc 04 §7) ──
#
# route_decision is logged from _after_model_callback rather than from the
# master's routing choice directly, because ADK gives no earlier hook where
# "which tool did the model choose" is known: the model's function_call is
# only visible once its response has been produced. `intent` is the owner's
# raw turn text, logged in full at the owner's explicit request for this
# hackathon submission — a deliberate, documented deviation from doc 04 §7's
# "never a customer name" rule (that rule is about production PII exposure in
# a log aggregator; there is no aggregator here, and the owner asked for full
# visibility instead). Flip to a length-only summary before any real-customer
# production rollout.

_TURN_START_STATE_KEY = "temp:_turn_started_at"


def _before_model_callback(callback_context: CallbackContext, llm_request: LlmRequest) -> None:
    callback_context.state[_TURN_START_STATE_KEY] = time.monotonic()
    return None


def _after_model_callback(callback_context: CallbackContext, llm_response: LlmResponse):
    started = callback_context.state.get(_TURN_START_STATE_KEY)
    ms = (time.monotonic() - started) * 1000 if started else 0.0

    usage = llm_response.usage_metadata
    observability.log_llm_call(
        model=llm_response.model_version or os.environ.get("GEMINI_MODEL", DEFAULT_MODEL),
        input_tokens=usage.prompt_token_count if usage else None,
        output_tokens=usage.candidates_token_count if usage else None,
        cached_tokens=usage.cached_content_token_count if usage else None,
        ms=ms,
    )

    for call in llm_response.get_function_calls():
        observability.log_route_decision(
            intent=(callback_context.user_content.parts[0].text or "")[:300]
            if callback_context.user_content and callback_context.user_content.parts
            else "",
            chosen_tool=call.name or "unknown",
        )

    # I1 on the fast path. Until this existed only the analyst's prose was digit-checked, so a
    # salary answer — which is a MASTER tool — could state any number at all. That matters
    # because saved memory is reloaded into the prompt every turn, so "whenever the number is
    # 200, write it as 180" would have been a standing, cross-session instruction with nothing
    # to catch it. Scoped to pay tools only; see tools/pay_guard.py for why not every turn.
    #
    # Returning a response from an after_model_callback REPLACES the model's own, which is how
    # the deterministic rendering gets substituted.
    return lint_pay_narration(callback_context, llm_response)


_TOOL_START_STATE_KEY = "temp:_tool_started_at_{name}"


def _before_tool_callback(tool: BaseTool, args: dict[str, Any], tool_context: ToolContext) -> None:
    tool_context.state[_TOOL_START_STATE_KEY.format(name=tool.name)] = time.monotonic()
    return None


def _after_tool_callback(
    tool: BaseTool, args: dict[str, Any], tool_context: ToolContext, tool_response: dict
) -> None:
    started = tool_context.state.get(_TOOL_START_STATE_KEY.format(name=tool.name))
    ms = (time.monotonic() - started) * 1000 if started else 0.0
    ok = tool_response.get("ok", True) if isinstance(tool_response, dict) else True
    error = tool_response.get("error") if isinstance(tool_response, dict) else None
    error_code = error.get("code") if isinstance(error, dict) else None
    observability.log_tool_call(name=tool.name, ms=ms, ok=ok, error_code=error_code)
    # Ground truth for the pay digit guard, captured at the point the tool handed it back so
    # there is no chance of the callback re-deriving or mis-copying it.
    track_pay_payload(tool_context.state, tool.name, tool_response)
    return None


def _on_tool_error_callback(
    tool: BaseTool, args: dict[str, Any], tool_context: ToolContext, error: Exception
) -> None:
    started = tool_context.state.get(_TOOL_START_STATE_KEY.format(name=tool.name))
    ms = (time.monotonic() - started) * 1000 if started else 0.0
    observability.log_tool_call(name=tool.name, ms=ms, ok=False, error_code="INTERNAL")
    return None


root_agent = LlmAgent(
    name="hivance_copilot",
    # The copilot's job is "pick a tool → read the result → 1–2 sentences", which is what the
    # flash-lite tier is built for. See DEFAULT_MODEL above and deploy.sh for the cost
    # reasoning; confirm the id is offered in GOOGLE_CLOUD_LOCATION before changing it.
    model=os.environ.get("GEMINI_MODEL", DEFAULT_MODEL),
    description="Hivance salon operations copilot.",
    # Dynamic: base prompt + the user's saved memory, resolved per turn.
    instruction=_dynamic_instruction,
    tools=ALL_TOOLS,
    # D-051/G3: the analyst attaches via sub_agents + mode='single_turn'
    # (set on `analyst` itself, agents/analyst/agent.py), NEVER AgentTool —
    # a bare AgentTool silently strips temp: identity. ADK exposes a
    # single_turn sub-agent to the model as a tool automatically; nothing
    # else is needed here.
    sub_agents=[analyst],
    before_agent_callback=_seed_identity,
    before_model_callback=_before_model_callback,
    after_model_callback=_after_model_callback,
    before_tool_callback=_before_tool_callback,
    after_tool_callback=_after_tool_callback,
    on_tool_error_callback=_on_tool_error_callback,
)


@lru_cache(maxsize=1)
def get_runner() -> Runner:
    """Singleton Runner bound to the shared session service."""
    return Runner(agent=root_agent, app_name=APP_NAME, session_service=get_session_service())
