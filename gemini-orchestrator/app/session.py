"""ADK session service + helpers to expose chat threads to the frontend.

Threads are ADK sessions keyed by (app_name, user_id, session_id) and persisted
by DatabaseSessionService (Supabase Postgres via DATABASE_URL). If DATABASE_URL
is unset we fall back to in-memory sessions so the service still boots for a
first smoke test (history won't survive a restart).
"""
from __future__ import annotations

import asyncio
import logging
import os
from datetime import datetime, timezone
from functools import lru_cache
from typing import Any, Optional

from google.adk.sessions import DatabaseSessionService, InMemorySessionService

from .schemas import SessionDetail, SessionMessage, SessionSummary

logger = logging.getLogger(__name__)

APP_NAME = "hivance"
DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()

# Cap the sidebar to a sane number of most-recent threads.
_MAX_THREADS = 50


def _db_url_candidates(url: str) -> list[str]:
    """Driver variants to try, so we work whether the installed google-adk uses a
    sync (psycopg2) or async (asyncpg) SQLAlchemy engine. A mismatched driver
    raises at engine construction, which get_session_service() catches."""
    u = url.strip()
    if u.startswith("postgres://"):
        u = "postgresql://" + u[len("postgres://"):]
    if u.startswith("postgresql+"):
        u = "postgresql://" + u.split("://", 1)[1]
    if u.startswith("postgresql://"):
        rest = u[len("postgresql://"):]
        return [f"postgresql+asyncpg://{rest}", f"postgresql+psycopg2://{rest}", u]
    return [url]  # sqlite or other — use as given


@lru_cache(maxsize=1)
def get_session_service():
    """Singleton session service (Database if configured, else in-memory)."""
    if not DATABASE_URL:
        logger.warning("DATABASE_URL not set — using InMemorySessionService (threads are not persisted).")
        return InMemorySessionService()

    last_err: Optional[Exception] = None
    for candidate in _db_url_candidates(DATABASE_URL):
        scheme = candidate.split("://", 1)[0]
        try:
            svc = DatabaseSessionService(db_url=candidate)
            logger.info("Chat persistence: DatabaseSessionService (%s)", scheme)
            return svc
        except Exception as exc:  # driver mismatch / bad URL raises at engine creation
            last_err = exc
            logger.warning("Session DB driver '%s' rejected: %s", scheme, exc)
    raise RuntimeError(
        f"Could not initialize DatabaseSessionService with any Postgres driver. Last error: {last_err}"
    )


def _iso(ts: Optional[float]) -> str:
    if not ts:
        return datetime.now(timezone.utc).isoformat()
    try:
        return datetime.fromtimestamp(float(ts), tz=timezone.utc).isoformat()
    except (TypeError, ValueError, OSError):
        return datetime.now(timezone.utc).isoformat()


def _title_from_events(events: Any) -> str:
    """Derive a thread title from the first user message."""
    for event in events or []:
        content = getattr(event, "content", None)
        if content and getattr(content, "role", None) == "user":
            for part in getattr(content, "parts", None) or []:
                text = getattr(part, "text", None)
                if text and text.strip():
                    clean = text.strip().replace("\n", " ")
                    return clean[:60] + ("…" if len(clean) > 60 else "")
    return "New chat"


def events_to_messages(events: Any) -> list[SessionMessage]:
    """Rebuild the renderable message list from stored ADK events.

    Emits: a text part per text turn; a card part for any tool result carrying a
    `ui_card`; an image reference for any tool result carrying a `ui_image`
    (generated posters); and — for user turns — an inline image the user attached,
    reconstructed as a data URI from the persisted bytes so uploads render on reload.
    """
    messages: list[SessionMessage] = []
    for event in events or []:
        content = getattr(event, "content", None)
        role = "user" if (content and getattr(content, "role", None) == "user") else "assistant"
        parts: list[dict] = []

        if content is not None:
            for part in getattr(content, "parts", None) or []:
                text = getattr(part, "text", None)
                if text:
                    parts.append({"type": "text", "text": text})
                # NOTE: we deliberately do NOT reconstruct user-attached images here.
                # Their raw bytes are persisted in the event's inline_data, and
                # re-encoding them into base64 data URIs would inflate a media-heavy
                # thread's history response to tens/hundreds of MB (OOM risk on Cloud
                # Run). Uploads render live when sent; generated posters persist safely
                # as lightweight ui_image references below. If re-showing uploads on
                # reload is wanted later, join ai_media by session_id and return
                # storage_path references (never inline bytes).

        get_fr = getattr(event, "get_function_responses", None)
        if callable(get_fr):
            for fr in get_fr() or []:
                resp = fr.response if isinstance(getattr(fr, "response", None), dict) else {}
                card = resp.get("ui_card")
                if card:
                    role = "assistant"
                    parts.append({"type": "card", **card})
                image = resp.get("ui_image")
                if image and image.get("storage_path"):
                    role = "assistant"
                    parts.append({
                        "type": "image",
                        "storagePath": image["storage_path"],
                        "caption": image.get("caption"),
                        "kind": "generated",
                    })

        if parts:
            messages.append(
                SessionMessage(
                    id=str(getattr(event, "id", None) or _iso(getattr(event, "timestamp", None))),
                    role=role,
                    parts=parts,
                    created_at=_iso(getattr(event, "timestamp", None)),
                )
            )
    return messages


async def list_thread_summaries(user_id: str) -> list[SessionSummary]:
    """List a user's threads (most recent first) with a derived title."""
    svc = get_session_service()
    resp = await svc.list_sessions(app_name=APP_NAME, user_id=user_id)
    sessions = list(getattr(resp, "sessions", []) or [])
    sessions.sort(key=lambda s: getattr(s, "last_update_time", 0) or 0, reverse=True)
    sessions = sessions[:_MAX_THREADS]

    # list_sessions does not populate events, so fetch details concurrently for titles.
    details = await asyncio.gather(
        *[svc.get_session(app_name=APP_NAME, user_id=user_id, session_id=s.id) for s in sessions],
        return_exceptions=True,
    )
    summaries: list[SessionSummary] = []
    for session, full in zip(sessions, details):
        events = getattr(full, "events", None) if not isinstance(full, BaseException) else None
        summaries.append(
            SessionSummary(
                id=session.id,
                title=_title_from_events(events),
                updated_at=_iso(getattr(session, "last_update_time", None)),
            )
        )
    return summaries


async def get_thread(user_id: str, session_id: str) -> Optional[SessionDetail]:
    svc = get_session_service()
    session = await svc.get_session(app_name=APP_NAME, user_id=user_id, session_id=session_id)
    if session is None:
        return None
    events = getattr(session, "events", None)
    return SessionDetail(
        id=session.id,
        title=_title_from_events(events),
        messages=events_to_messages(events),
    )


async def delete_thread(user_id: str, session_id: str) -> None:
    svc = get_session_service()
    await svc.delete_session(app_name=APP_NAME, user_id=user_id, session_id=session_id)
