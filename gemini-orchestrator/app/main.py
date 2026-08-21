"""FastAPI entrypoint for the Hivance AI orchestrator (Cloud Run).

Flow per chat turn: verify the Supabase JWT → load/create the ADK session →
publish the token to the run (ContextVar → before_agent_callback → temp: state)
→ run the agent loop → shape the assistant text + tool cards into MessagePart[].
"""
from __future__ import annotations

import json
import logging
import os
from datetime import datetime, timezone
from typing import Optional

from fastapi import FastAPI, Header, HTTPException, WebSocket, WebSocketDisconnect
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
from . import ratelimit, rebook
from .auth import AuthContext, AuthError, verify_supabase_jwt
from .live import LiveError, live_enabled, release_session, run_live_session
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
    allow_methods=["GET", "POST", "DELETE", "OPTIONS", "PUT"],
    allow_headers=["Authorization", "Content-Type", "X-Cron-Key"],
    max_age=3600,
)

from .attendance_router import router as attendance_router
app.include_router(attendance_router)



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


# ── Live voice (Gemini Live API, proxied) ───────────────────────────────────────────────────
#
# ONE socket now carries the whole conversation, and this service is in the middle of it:
#
#     browser  ◀──── /api/ai/live-ws ────▶  THIS SERVICE  ◀──── Vertex Live ────▶  Gemini
#
# It used to be three HTTP endpoints and no audio at all: the browser held a short-lived
# ephemeral token, opened its own socket to Gemini, and posted each function call back here to be
# run. Cloud Run stayed out of the audio path, which was cheaper in instance-seconds and worse in
# every other way. app/live.py's module docstring has the four reasons the answer changed; the one
# that settled it is that ephemeral tokens exist ONLY on the Gemini Developer API, and the
# Developer API is the account that had no credit on it.
#
# WHAT THIS COSTS, since it is not free: a voice session now occupies one of this instance's 20
# concurrency slots for as long as it runs (bounded by live.MAX_SESSION_SECONDS), and with
# --min-instances 0 a cold start lands inside the microphone handshake rather than before it.
# Both are acceptable for a feature capped at 6 sessions/user/day; neither was true before.
#
# /api/ai/tool is gone with it. Tools now run in-process inside the session, so there is no longer
# a round trip from the phone to ask this service to do something it is already holding the socket
# for — and no publicly reachable tool-runner endpoint at all.


# Subprotocol prefix carrying the Supabase JWT. A browser's WebSocket constructor cannot set
# headers — no Authorization, no cookies worth using cross-site — and putting a bearer token in the
# query string writes it into every access log along the way. Sec-WebSocket-Protocol is the one
# client-controlled header there is, and it is not logged by default.
_WS_JWT_PREFIX = "jwt."

# The protocol the client and server agree on. The server MUST echo exactly one of the offered
# values; a browser fails the connection if the accepted subprotocol is not one it asked for, and
# ALSO if the server names none at all while the client offered some.
_WS_PROTOCOL = "hivance.v1"


def _ws_token(websocket: WebSocket) -> Optional[str]:
    """Pull the JWT out of the offered subprotocols."""
    for offered in websocket.scope.get("subprotocols") or []:
        if offered.startswith(_WS_JWT_PREFIX):
            return offered[len(_WS_JWT_PREFIX):] or None
    return None


def _ws_origin_allowed(websocket: WebSocket) -> bool:
    """Origin check, by hand, because CORSMiddleware does not run for WebSockets.

    This is not a formality. The same-origin policy does not apply to WebSocket handshakes: any
    page on any domain can open a socket to this path, and the browser will attach whatever the
    client-side script tells it to. The token still has to be valid, so this is defence in depth
    rather than the gate — but it is the difference between a stolen token being usable from
    anywhere and being usable only from our own origin.

    A missing Origin is allowed: non-browser callers (curl, tests, a native shell later) do not
    send one, and they are not the threat model this check addresses.
    """
    origin = websocket.headers.get("origin")
    return not origin or origin in ALLOWED_ORIGINS


class _WsTransport:
    """Adapts Starlette's WebSocket to the three methods app/live.py wants.

    See live.LiveTransport for the contract and the wire format. The only judgement here is what
    counts as "the client has gone": a disconnect frame, and any receive error, both become None,
    because a phone that locked its screen mid-answer is the ordinary end of a voice session and
    must not be logged as a fault.
    """

    def __init__(self, websocket: WebSocket):
        self._ws = websocket

    async def send_json(self, payload: dict) -> None:
        await self._ws.send_json(payload)

    async def send_audio(self, pcm: bytes) -> None:
        await self._ws.send_bytes(pcm)

    async def receive(self):
        try:
            message = await self._ws.receive()
        except (WebSocketDisconnect, RuntimeError):
            return None
        if message.get("type") != "websocket.receive":
            return None  # websocket.disconnect
        if (data := message.get("bytes")) is not None:
            return ("audio", data)
        text = message.get("text")
        if text is None:
            return None
        try:
            parsed = json.loads(text)
        except ValueError:
            # Unparseable control frame. Dropped as an empty object rather than closing the
            # session — live._pump_up ignores unknown verbs anyway, so one bad frame from a
            # mid-rollout client should not end a conversation.
            logger.debug("discarding unparseable live control frame")
            return ("control", {})
        return ("control", parsed if isinstance(parsed, dict) else {})


@app.websocket("/api/ai/live-ws")
async def live_ws(websocket: WebSocket) -> None:
    """One voice conversation, proxied to Vertex Live under this service's credentials.

    Refusals are delivered as an `error` frame on an accepted socket and then a normal close,
    rather than as a pre-accept rejection. Deliberate: a handshake rejection reaches the browser as
    an opaque connection failure with no body, so "your session expired, sign in again" and "voice
    is switched off for now" would be indistinguishable at the microphone — which is precisely the
    ambiguity that made the original fault so hard to place. Accepting costs nothing; nothing
    privileged crosses the socket before the token is verified.
    """
    if not _ws_origin_allowed(websocket):
        # This one IS a pre-accept rejection. A cross-origin caller gets no protocol surface at
        # all, and there is no user on the other end to write a sentence for.
        logger.warning("live-ws refused: origin %r", websocket.headers.get("origin"))
        await websocket.close(code=1008)
        return

    token = _ws_token(websocket)
    await websocket.accept(subprotocol=_WS_PROTOCOL)

    try:
        auth = verify_supabase_jwt(f"Bearer {token}" if token else None)
    except AuthError as exc:
        await websocket.send_json(
            {"type": "error", "reason": "not_authenticated", "message": str(exc)}
        )
        await websocket.close(code=1000)
        return

    obs_request_id.set(new_request_id())
    obs_org_id.set(auth.org_id)
    obs_branch_id.set(auth.branch_id)
    obs_user_id.set(auth.user_id)

    try:
        _require_ai_role(auth)
    except HTTPException as exc:
        detail = exc.detail if isinstance(exc.detail, dict) else {}
        await websocket.send_json(
            {
                "type": "error",
                "reason": detail.get("reason", "not_permitted"),
                "message": detail.get("message", "You don't have access to the assistant."),
            }
        )
        await websocket.close(code=1000)
        return

    # run_live_session never raises: admission refusals, Google's close reasons and the session
    # deadline all leave as frames. So there is nothing to translate here — only the close.
    try:
        await run_live_session(auth, _WsTransport(websocket))
    finally:
        try:
            await websocket.close(code=1000)
        except RuntimeError:
            pass  # already closed by the client, or by the error paths above


@app.post("/api/ai/live-session/release")
async def live_session_release(
    body: dict, authorization: Optional[str] = Header(default=None)
) -> dict:
    """Hand back a voice session that was admitted but never started. KEPT FOR ROLLOUT ONLY.

    A session is metered before Gemini is contacted, so that a user over their limit never gets as
    far as an open socket. The consequence is that everything failing after that point — Gemini
    refusing the setup, a declined microphone prompt, a dropped handshake — still spends one of six
    daily sessions on FULL, or one of three on Counter, none of which Google billed a paisa for. A
    broken voice feature therefore reported itself as "you've reached today's voice limit" after
    about five taps, which points the owner at entirely the wrong problem. This is the undo.

    NOTHING WE SHIP CALLS THIS ANY MORE. The refund now happens inside run_live_session, which is
    the party that actually observes whether setup completed — that is migration 038's stated "ONE
    RISK" (a client could lie about a session it claimed failed) removed rather than mitigated.
    The browser is no longer told its ledger id at all, so it has nothing to send.

    It stays because this is a PWA: a service-worker-cached bundle from before the proxy can still
    be running on a phone for a while after deploy, and a 404 on its teardown path would turn a
    clean failure into a console error. Delete it once the old bundle cannot be in the wild.

    DELIBERATELY NOT GATED ON live_enabled(). Voice being switched off between the claim and the
    release is one of the reasons a session would fail; refusing to refund it in that exact case
    would be backwards.

    Always 200. The client calls this while already handling a failure and has nothing useful to do
    with an error here — `released` says what happened, and false is a normal answer (a duplicate
    call, or a request that arrives after migration 038's window).
    """
    auth = _authenticate(authorization)
    _require_ai_role(auth)
    session_id = str(body.get("session_id") or "").strip()

    # This log line was written to close a gap that no longer exists, and it is worth keeping the
    # reason on the record. Audio used to go browser <-> Google directly, so when Gemini refused a
    # session it said why exactly once, in a close frame, to a phone. Cloud Run showed a clean run
    # of `POST /api/ai/live-token 200` and nothing else, because the mint genuinely did succeed
    # every time — the refusal was one hop further on. The first line this produced was
    # `close 1011: Your prepayment credits are depleted`, a billing fact about the Gemini Developer
    # key that was invisible from every other angle, and the whole reason voice moved to Vertex.
    #
    # live._close_detail now logs that from inside our own except block, first-hand, on the session
    # that failed. This remains only for old bundles still reporting the old way.
    #
    # Untrusted free text from a remote client, so it is truncated and logged as a value rather
    # than interpolated into the format string.
    failure = str(body.get("failure") or "").strip()[:300]
    if failure:
        logger.warning("voice session never started (ledger=%s): %s", session_id or "-", failure)

    return {"released": release_session(auth, session_id)}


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


@app.post("/api/ai/rebook/suggest")
async def rebook_suggest(
    body: dict, authorization: Optional[str] = Header(default=None)
) -> dict:
    """Propose the next visit for one customer: a date, a time and a service list.

    THE ONE ROUTE ON THIS SERVICE THAT DOES NOT CALL _require_ai_role(), and that is deliberate
    rather than an oversight. app/rebook.py's module docstring has the argument in full; the short
    version is that this feature lives on the checkout screen with the client still in the chair,
    so the person tapping it is usually the stylist who just did the work. Gating it to
    OWNER/MANAGER would hide it from everybody it was built for.

    rebook._require_role() is the gate instead, and it admits exactly the three roles
    create_staff_booking() accepts (migration 019). Postgres agrees independently:
    get_rebook_ai_context() refuses the same set (migration 040), so an APPRENTICE who reached
    this URL directly would be refused twice.

    No agent, no session, no tools — one model turn, validated against real availability before
    it is returned. And nothing here writes an appointment: the browser posts the accepted
    proposal to create_staff_booking() itself, which is the same separation
    /api/ai/salary-rule/accept exists to keep.
    """
    auth = _authenticate(authorization)

    obs_request_id.set(new_request_id())
    obs_org_id.set(auth.org_id)
    obs_branch_id.set(auth.branch_id)
    obs_user_id.set(auth.user_id)

    customer_id = str(body.get("customer_id") or "").strip()
    # The caller's OWN token decides which branch this is, not the request body: a client-supplied
    # branch_id is an invitation to read another branch's availability. auth.branch_id is null for
    # an org-wide OWNER session, and only then is the body consulted — RLS still scopes the read.
    branch_id = auth.branch_id or str(body.get("branch_id") or "").strip()

    try:
        return rebook.suggest(auth, customer_id, branch_id)
    except rebook.RebookError as exc:
        raise HTTPException(
            status_code=exc.status, detail={"reason": exc.reason, "message": str(exc)}
        ) from exc
    except ratelimit.RateLimitError as exc:
        raise HTTPException(
            status_code=exc.status,
            detail={"reason": exc.reason, "message": str(exc), "retry_scope": exc.retry_scope},
        ) from exc
    except Exception:
        logger.exception("rebook suggestion failed for customer=%s", customer_id)
        raise HTTPException(
            status_code=502,
            detail={
                "reason": "unavailable",
                "message": "Couldn't work out a suggestion just now. Pick a date below instead.",
            },
        )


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
