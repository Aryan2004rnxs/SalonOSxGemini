"""Structured logging — the eight events from doc 04 §7.

Every line is one JSON object on one line, carrying `request_id`, `org_id`,
`branch_id`, `user_id`, `mode`, `component` — never a phone number, a customer
name, or a token (doc 04 §7). This module owns the shape; callers never
hand-build a log dict, so the schema can't drift between call sites.

Two events are wired into this session's actual call sites (agent.py, via ADK
callbacks): `route_decision` and `llm_call`, plus `tool_call` for every
fast-path tool call. The other five belong to components that do not exist
yet (`finder_complete`, `validation_reject`, `proposal_created` → the engine,
track E; `owner_decision` → the approval flow, track E) or are current-session
scope-adjacent (`no_action` → also track E). Their helpers are defined now,
per doc 04's framing that `route_decision` and `validation_reject` "cannot be
retrofitted later" — so the sessions that build those components import a
ready-made, already-reviewed logging call instead of inventing their own
shape under deadline.
"""
from __future__ import annotations

import contextvars
import json
import logging
import time
import uuid
from typing import Any, Optional

logger = logging.getLogger("hivance.orchestrator.events")

# Minted once per interactive turn (main.py) or once per scheduled scan item
# (track E's /internal/ai/scan, not built yet). Read by every event helper
# below so a single log line never has to thread it through as a parameter
# at every call site — mirrors the request_auth_token ContextVar pattern in
# agent.py, which is the existing precedent for turn-scoped ContextVars.
request_id: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "request_id", default=None
)
request_org_id: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "request_org_id", default=None
)
request_branch_id: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "request_branch_id", default=None
)
request_user_id: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "request_user_id", default=None
)
# "interactive" (a chat turn) or "scheduled" (track E's cron path, not built yet).
request_mode: contextvars.ContextVar[str] = contextvars.ContextVar(
    "request_mode", default="interactive"
)


def new_request_id() -> str:
    """Mint a fresh request_id. Call once per interactive turn or scan item."""
    return uuid.uuid4().hex


def _emit(component: str, event: str, **fields: Any) -> None:
    """Write one structured JSON line. The sole place that assembles the shape.

    Never pass a phone number, a customer name, or a token in `fields` —
    nothing here scrubs them; the caller is the trust boundary (doc 04 §7).
    """
    payload = {
        "ts": time.time(),
        "level": "INFO",
        "request_id": request_id.get(),
        "org_id": request_org_id.get(),
        "branch_id": request_branch_id.get(),
        "user_id": request_user_id.get(),
        "mode": request_mode.get(),
        "component": component,
        "event": event,
        **fields,
    }
    logger.info(json.dumps(payload, default=str))


# ── the eight events ──────────────────────────────────────────────────────


def log_route_decision(*, intent: str, chosen_tool: str, confidence: Optional[float] = None) -> None:
    """Misrouting is invisible to the owner — this is the only way to measure it."""
    _emit("master", "route_decision", intent=intent, chosen_tool=chosen_tool, confidence=confidence)


def log_tool_call(*, name: str, ms: float, ok: bool, error_code: Optional[str] = None) -> None:
    _emit("tools", "tool_call", name=name, ms=round(ms, 1), ok=ok, error_code=error_code)


def log_llm_call(
    *,
    model: str,
    input_tokens: Optional[int],
    output_tokens: Optional[int],
    cached_tokens: Optional[int],
    ms: float,
) -> None:
    """Cost tracking. cached_tokens is what proves the F3 cache-prefix fix is earning
    its discount in production — a prompt-cache regression is otherwise silent."""
    _emit(
        "master",
        "llm_call",
        model=model,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cached_tokens=cached_tokens,
        ms=round(ms, 1),
    )


def log_finder_complete(*, finder: str, candidates: int, ms: float) -> None:
    _emit("opportunities", "finder_complete", finder=finder, candidates=candidates, ms=round(ms, 1))


def log_validation_reject(*, filter_name: str, candidate_id: str, reason: str) -> None:
    """Which filter killed which candidate — the only way to learn the rules are too tight."""
    _emit(
        "opportunities",
        "validation_reject",
        filter=filter_name,
        candidate_id=candidate_id,
        reason=reason,
    )


def log_proposal_created(*, proposal_id: str, play_count: int, target_count: int) -> None:
    _emit(
        "opportunities",
        "proposal_created",
        proposal_id=proposal_id,
        play_count=play_count,
        target_count=target_count,
    )


def log_owner_decision(*, proposal_id: str, verdict: str, reason: Optional[str] = None) -> None:
    """verdict/reason feed the feedback loop — the owner-rejection enum is fixed (doc 09 §6)."""
    _emit("opportunities", "owner_decision", proposal_id=proposal_id, verdict=verdict, reason=reason)


def log_no_action(*, reason_code: str, component: str = "opportunities") -> None:
    """A silent empty result is a bug (doc 04 §6) — every NO_ACTION carries a reason code."""
    _emit(component, "no_action", reason_code=reason_code)
