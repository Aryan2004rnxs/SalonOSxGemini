"""FastAPI entrypoint for the Hivance AI orchestrator (Cloud Run).

Flow per chat turn: verify the Supabase JWT → load/create the ADK session →
publish the token to the run (ContextVar → before_agent_callback → temp: state)
→ run the agent loop → shape the assistant text + tool cards into MessagePart[].
"""
from __future__ import annotations

import logging
import os
from datetime import datetime, timezone
from typing import Optional

from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from google.genai import types

from .agent import (
    get_runner,
    request_attachments,
    request_auth_token,
    request_branch_id,
    request_plan_code,
    request_org_id,
    request_user_id,
    request_user_role,
)
from . import ratelimit
from .auth import AuthContext, AuthError, verify_supabase_jwt
from .live import LiveError, live_enabled, mint_live_token, release_session, run_live_tool
from .observability import (
    new_request_id,
    request_branch_id as obs_branch_id,
    request_id as obs_request_id,
    request_org_id as obs_org_id,
    request_user_id as obs_user_id,
)
from .schemas import Attachment, ChatRequest, ChatResponse, SessionDetail, SessionListResponse
from .session import (
    APP_NAME,
    delete_thread,
    get_session_service,
    get_thread,
    list_thread_summaries,
)
from .supa import download_media, tenant_client
from .tools.team_salary import validate_rules_override

# Image types the model accepts inline; mirrors the bucket's allowed_mime_types.
_ALLOWED_IMAGE_MIME = {"image/png", "image/jpeg", "image/webp"}

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("hivance.orchestrator")

_DEFAULT_ORIGINS = [
    "http://localhost:5173",
    "http://localhost:4173",
    "https://hub.hivance.app",
    "https://www.hub.hivance.app",
]
_origins_env = os.environ.get("ALLOWED_ORIGINS", "")
ALLOWED_ORIGINS = [o.strip() for o in _origins_env.split(",") if o.strip()] or _DEFAULT_ORIGINS

app = FastAPI(title="Hivance AI Orchestrator", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
    max_age=3600,
)


def _authenticate(authorization: Optional[str]) -> AuthContext:
    try:
        return verify_supabase_jwt(authorization)
    except AuthError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc)) from exc


def _build_user_message(
    text: str, attachments: list[Attachment], auth: AuthContext
) -> tuple[types.Content, list[dict]]:
    """Assemble the user turn: attached images (fetched RLS-scoped) + the text.

    Each object is fetched AS the caller, so Postgres RLS is the real gate. As
    defense-in-depth we also require the key's first folder to equal the caller's
    org_id, and skip anything with an unexpected mime — a corrupt/oversized/foreign
    object is dropped rather than failing the whole turn.

    Returns the multimodal Content plus the list of ACCEPTED attachment refs
    ({storage_path, mime_type}) — only those that passed every check — so the image
    tool can edit exactly what the user attached this turn (never a rejected/foreign path).
    """
    parts: list[types.Part] = []
    accepted: list[dict] = []
    for att in attachments:
        if att.mime_type not in _ALLOWED_IMAGE_MIME:
            logger.warning("Skipping attachment with disallowed mime: %s", att.mime_type)
            continue
        # Path is {org_id}/{user_id}/... — first segment must be the caller's org.
        first_folder = att.storage_path.split("/", 1)[0]
        if not auth.org_id or first_folder != str(auth.org_id):
            logger.warning("Skipping attachment outside caller org: %s", att.storage_path)
            continue
        try:
            data = download_media(auth.token, att.storage_path)
        except Exception:
            # StorageError (RLS denial/oversize) OR config/transport errors — in every
            # case drop just this attachment; never fail the whole turn over one image.
            logger.warning("Attachment fetch denied/failed: %s", att.storage_path, exc_info=True)
            continue
        parts.append(types.Part.from_bytes(data=data, mime_type=att.mime_type))
        accepted.append({"storage_path": att.storage_path, "mime_type": att.mime_type})

    # Text after the images so the model reads the instruction in context of them.
    if text:
        parts.append(types.Part(text=text))
    if not parts:
        # Never send an empty turn to the model.
        parts.append(types.Part(text="(no message)"))

    return types.Content(role="user", parts=parts), accepted


@app.get("/healthz")
async def healthz() -> dict:
    return {"status": "ok", "live_voice": live_enabled()}


# ── Who may use the assistant at all ────────────────────────────────────────────────────────
#
# OWNER and MANAGER only, on every plan and on every entrypoint.
#
# Enforced HERE rather than only in the UI because /ai has never been route-gated in the SPA —
# so before this, any staff member could reach the copilot by typing the URL, and two of its
# money tools had no role check either.
#
# Staff are not left without their pay figures: the Counter shell's "My pay" screen reads the
# same get_my_earnings/get_my_salary_rules RPCs and renders the same derivation deterministically.
# For a number somebody is going to be paid, a screen is better than a model — it cannot rephrase
# the amount, and it costs nothing per view.
_AI_ALLOWED_ROLES = {"OWNER", "MANAGER"}


def _require_ai_role(auth: AuthContext) -> None:
    role = (auth.role or "").strip().upper()
    if role not in _AI_ALLOWED_ROLES:
        raise HTTPException(
            status_code=403,
            detail={
                "reason": "not_permitted",
                "message": (
                    "The assistant is available to salon owners and managers. You can see your "
                    "own pay under More → My pay."
                ),
            },
        )


def _claim_or_429(auth: AuthContext, kind: str) -> None:
    """Meter one action, or refuse with a message written for a salon owner."""
    try:
        ratelimit.claim(auth, kind)
    except ratelimit.RateLimitError as exc:
        raise HTTPException(
            status_code=exc.status,
            detail={"reason": exc.reason, "message": str(exc), "retry_scope": exc.retry_scope},
        )


# ── Live voice (Gemini Live API) ────────────────────────────────────────────────────────────
#
# Three endpoints, and none of them carries audio. The browser opens its own WebSocket straight
# to Gemini with the short-lived token minted below, so Cloud Run — min-instances 0, concurrency
# 20 — never sits in the audio path. What it does do is supply every number: the model's
# function calls come back to the browser, which posts them to /api/ai/tool, which runs the
# tool under this caller's own JWT and RLS. See app/live.py.
#
# The third endpoint exists BECAUSE of that split. Since the audio path is not ours, the browser
# is the only party that knows whether a session it was admitted for actually began — so a
# session that Gemini refuses, or that dies at the microphone prompt, can only be handed back by
# the client saying so.


@app.post("/api/ai/live-token")
async def live_token(authorization: Optional[str] = Header(default=None)) -> dict:
    """Mint a single-use ephemeral token with the model, instruction and tools locked in."""
    auth = _authenticate(authorization)
    # mint_live_token checks the role again itself, because it is what hands out the credential
    # and a check that only lived at the route would be one refactor away from being bypassed.
    _require_ai_role(auth)
    try:
        return mint_live_token(auth)
    except LiveError as exc:
        # The message is already written for a salon employee; pass it through rather than
        # replacing it with a status code the client would have to translate back.
        raise HTTPException(status_code=exc.status, detail={"reason": exc.reason, "message": str(exc)})


@app.post("/api/ai/live-session/release")
async def live_session_release(
    body: dict, authorization: Optional[str] = Header(default=None)
) -> dict:
    """Hand back a voice session that was admitted but never started.

    A session is metered before its token is minted, so that a user over their limit never holds a
    working Live credential. The consequence is that everything which fails after that point —
    Gemini refusing the locked setup, a declined microphone prompt, a dropped handshake — still
    spends one of six daily sessions on FULL, or one of three on Counter. Nothing was billed by
    Google for any of them.

    So a broken voice feature used to report itself as "you've reached today's voice limit" after
    about five taps, which points the owner at the wrong problem entirely. This is the undo.

    DELIBERATELY NOT GATED ON live_enabled(). Voice being switched off between the mint and the
    release is one of the reasons a session would fail; refusing to refund it in that exact case
    would be backwards.

    Always 200. The client calls this while already handling a failure and has nothing useful to do
    with an error here — `released` says what happened, and false is a normal answer (a duplicate
    call, or a request that arrives after migration 038's window).
    """
    auth = _authenticate(authorization)
    _require_ai_role(auth)
    session_id = str(body.get("session_id") or "").strip()
    return {"released": release_session(auth, session_id)}


@app.post("/api/ai/tool")
async def live_tool(body: dict, authorization: Optional[str] = Header(default=None)) -> dict:
    """Run one allow-listed read-only tool for an in-flight voice session.

    Authenticated on its own — the ephemeral Live token grants access to Gemini, never to this
    service, so a tool call arrives with the user's Supabase JWT exactly like any other request
    and is scoped by RLS identically.
    """
    auth = _authenticate(authorization)
    _require_ai_role(auth)
    if not live_enabled():
        raise HTTPException(status_code=503, detail={"reason": "disabled", "message": "Voice is not enabled."})

    name = str(body.get("name") or "")
    args = body.get("args") or {}
    try:
        return {"ok": True, "name": name, "result": run_live_tool(name, args, auth)}
    except LiveError as exc:
        raise HTTPException(status_code=exc.status, detail={"reason": exc.reason, "message": str(exc)})


@app.post("/api/ai/chat", response_model=ChatResponse)
async def chat(body: ChatRequest, authorization: Optional[str] = Header(default=None)) -> ChatResponse:
    auth = _authenticate(authorization)
    _require_ai_role(auth)
    # Metered BEFORE any work: the expensive part is the model turn, and a turn that has already
    # run cannot be un-billed. Until this existed, /api/ai/chat had no limit of any kind — a loop
    # against it was simultaneously a bill (~₹0.12/call) and an outage (one of 20 Cloud Run slots).
    _claim_or_429(auth, "chat")

    svc = get_session_service()
    runner = get_runner()

    if body.session_id:
        session = await svc.get_session(app_name=APP_NAME, user_id=auth.user_id, session_id=body.session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="Chat thread not found")
    else:
        session = await svc.create_session(app_name=APP_NAME, user_id=auth.user_id)

    new_message, accepted_attachments = _build_user_message(body.message, body.attachments, auth)

    # Publish the caller's identity to this run (read by the agent's
    # before_agent_callback, which writes it into transient temp: state so tools
    # and the memory preload can act on the user's behalf under RLS).
    request_auth_token.set(auth.token)
    request_org_id.set(auth.org_id)
    request_user_id.set(auth.user_id)
    request_user_role.set(auth.role)
    request_branch_id.set(auth.branch_id)
    request_plan_code.set(auth.plan_code)
    request_attachments.set(accepted_attachments)

    # F9 structured logging (doc 04 §7): every log line for this turn carries
    # request_id/org_id/branch_id/user_id via these ContextVars, read by
    # app/observability.py's _emit() — same one-set-at-the-boundary pattern as
    # the identity ContextVars above.
    rid = new_request_id()
    obs_request_id.set(rid)
    obs_org_id.set(auth.org_id)
    obs_branch_id.set(auth.branch_id)
    obs_user_id.set(auth.user_id)

    final_text = ""
    cards: list[dict] = []
    images: list[dict] = []
    try:
        async for event in runner.run_async(
            user_id=auth.user_id, session_id=session.id, new_message=new_message
        ):
            for fr in event.get_function_responses() or []:
                resp = fr.response if isinstance(getattr(fr, "response", None), dict) else {}
                card = resp.get("ui_card")
                if card:
                    cards.append(card)
                image = resp.get("ui_image")
                if image and image.get("storage_path"):
                    images.append(image)
            if event.is_final_response() and event.content and event.content.parts:
                text = "".join(p.text for p in event.content.parts if getattr(p, "text", None))
                if text:
                    final_text = text
    except Exception:
        logger.exception("Agent run failed for user=%s session=%s", auth.user_id, session.id)
        raise HTTPException(status_code=502, detail="The AI service failed to complete the request.")

    parts: list[dict] = []
    if final_text:
        parts.append({"type": "text", "text": final_text})
    parts.extend({"type": "card", **card} for card in cards)
    # Generated images are returned as references; the client mints the signed URL.
    parts.extend(
        {"type": "image", "storagePath": img["storage_path"], "caption": img.get("caption"), "kind": "generated"}
        for img in images
    )
    if not parts:
        parts.append({"type": "text", "text": "I couldn't produce a response. Please try rephrasing."})

    return ChatResponse(session_id=session.id, parts=parts)


@app.post("/api/ai/salary-rule/accept")
async def accept_salary_rule(body: dict, authorization: Optional[str] = Header(default=None)) -> dict:
    """Save a salary rule the assistant drafted and the owner accepted on screen.

    THE MODEL DOES NOT REACH THIS. It runs when the client posts back the `payload` from a card
    action it rendered — so what gets written is byte-identical to the derivation the owner was
    looking at, rather than to whatever the model would say on a following turn.

    Why that distinction earns its own endpoint rather than being a tool: a saved pay rule is
    money, every month, until somebody changes it. If "₹20 per haircut" were misread as
    percent_of_value 20, a ₹500 haircut would pay ₹100 instead of ₹20 — 5x — and nobody would
    find out until payday. A tool call cannot be reviewed before it fires; a card can.

    Authorization is not this function's opinion. It runs the INSERT through the caller's own JWT,
    so migration 028's Salary_Rules_Insert policy (`current_role_name() = 'OWNER'` AND
    `created_by_user_id = auth.uid()`) is what actually decides — a MANAGER's request writes zero
    rows however this endpoint is called.
    """
    auth = _authenticate(authorization)
    _require_ai_role(auth)

    staff_user_id = str(body.get("staff_user_id") or "").strip()
    rules = body.get("rules")
    effective_from = str(body.get("effective_from") or "").strip()

    if not staff_user_id or not isinstance(rules, list) or not rules:
        raise HTTPException(status_code=400, detail={
            "reason": "invalid_request",
            "message": "A staff member and at least one rule are required.",
        })

    # Same validator the tool used, so an accept cannot slip past a check the preview applied.
    cleaned, err = validate_rules_override(rules)
    if err or not cleaned:
        raise HTTPException(status_code=400, detail={"reason": "bad_rule", "message": err or "Empty rule."})

    if not auth.org_id:
        raise HTTPException(status_code=400, detail={
            "reason": "no_org", "message": "Your session has no salon attached. Sign in again.",
        })

    client = tenant_client(auth.token)
    row = {
        "org_id": auth.org_id,
        "user_id": staff_user_id,
        "rules": cleaned,
        "created_by_user_id": auth.user_id,
    }
    if auth.branch_id:
        row["branch_id"] = auth.branch_id
    # effective_from is only honoured forward-or-today. Backdating a rule restates months that may
    # already have been paid, and 033's payroll_conflicts_for_rule exists so that decision is made
    # deliberately on a screen — not as a side effect of accepting a chat suggestion.
    today = datetime.now(timezone.utc).date().isoformat()
    row["effective_from"] = today if (not effective_from or effective_from < today) else effective_from

    try:
        client.table("staff_salary_rules").insert(row).execute()
    except Exception as exc:
        logger.warning("salary rule accept failed for %s: %s", staff_user_id, exc)
        # RLS returning zero rows and a CHECK violation both land here; neither message is written
        # for a salon owner, so they get the sentence that is.
        raise HTTPException(status_code=403, detail={
            "reason": "not_saved",
            "message": (
                "That rule could not be saved. Only the salon owner can set how someone is paid, "
                "and a rule already set today has to be changed on the Salaries screen."
            ),
        })

    return {"ok": True, "effective_from": row["effective_from"], "staff_user_id": staff_user_id}


@app.get("/api/ai/sessions", response_model=SessionListResponse)
async def list_sessions_route(authorization: Optional[str] = Header(default=None)) -> SessionListResponse:
    auth = _authenticate(authorization)
    return SessionListResponse(sessions=await list_thread_summaries(auth.user_id))


@app.get("/api/ai/sessions/{session_id}", response_model=SessionDetail)
async def get_session_route(
    session_id: str, authorization: Optional[str] = Header(default=None)
) -> SessionDetail:
    auth = _authenticate(authorization)
    detail = await get_thread(auth.user_id, session_id)
    if detail is None:
        raise HTTPException(status_code=404, detail="Chat thread not found")
    return detail


@app.delete("/api/ai/sessions/{session_id}")
async def delete_session_route(
    session_id: str, authorization: Optional[str] = Header(default=None)
) -> dict:
    auth = _authenticate(authorization)
    await delete_thread(auth.user_id, session_id)
    return {"ok": True}
