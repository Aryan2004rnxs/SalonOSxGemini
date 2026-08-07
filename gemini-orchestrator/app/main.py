"""FastAPI entrypoint for the Hivance AI orchestrator (Cloud Run).

Flow per chat turn: verify the Supabase JWT → load/create the ADK session →
publish the token to the run (ContextVar → before_agent_callback → temp: state)
→ run the agent loop → shape the assistant text + tool cards into MessagePart[].
"""
from __future__ import annotations

import logging
import os
from typing import Optional

from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from google.genai import types

from .agent import (
    get_runner,
    request_attachments,
    request_auth_token,
    request_org_id,
    request_user_id,
    request_user_role,
)
from .auth import AuthContext, AuthError, verify_supabase_jwt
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
from .supa import download_media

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
    return {"status": "ok"}


@app.post("/api/ai/chat", response_model=ChatResponse)
async def chat(body: ChatRequest, authorization: Optional[str] = Header(default=None)) -> ChatResponse:
    auth = _authenticate(authorization)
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
