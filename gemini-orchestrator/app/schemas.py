"""API contract for the AI Copilot.

The MessagePart union mirrors salon-erp-base/src/components/chat/types.ts —
keep the two in sync. Field names that the frontend reads (session_id,
updated_at, created_at, downloadUrl) are intentionally spelled to match.
"""
from __future__ import annotations

from typing import Literal, Optional, Union

from pydantic import BaseModel, Field


class TextPart(BaseModel):
    type: Literal["text"] = "text"
    text: str


class CardRow(BaseModel):
    label: str
    value: str
    emphasis: bool = False


class CardAction(BaseModel):
    label: str
    prompt: str


class CardPart(BaseModel):
    type: Literal["card"] = "card"
    title: str
    rows: list[CardRow]
    actions: Optional[list[CardAction]] = None


class AudioPart(BaseModel):
    type: Literal["audio"] = "audio"
    url: str
    transcript: Optional[str] = None


class ImagePart(BaseModel):
    type: Literal["image"] = "image"
    # The orchestrator returns a Storage REFERENCE, not a URL: the client mints a
    # short-lived signed URL per render (private bucket; avoids expiry in history).
    storagePath: Optional[str] = None
    # url/downloadUrl are optional so a client-built part (a live upload preview)
    # can carry a ready URL directly. At least one of storagePath/url is present.
    url: Optional[str] = None
    downloadUrl: Optional[str] = None
    caption: Optional[str] = None
    kind: Optional[Literal["upload", "generated"]] = None


MessagePart = Union[TextPart, CardPart, AudioPart, ImagePart]


class Attachment(BaseModel):
    """An image the user attached, referenced by its Storage path (not bytes).

    The orchestrator fetches the object AS the caller (RLS-scoped) and shows it to
    the model. `storage_path` must live under the caller's own org folder or the
    RLS-checked download simply fails — see app/supa.download_media.
    """

    media_id: str
    storage_path: str = Field(max_length=512)
    mime_type: str = Field(max_length=100)


class ChatRequest(BaseModel):
    # min_length=0: a turn may carry only image(s) with no text (e.g. "edit this").
    message: str = Field(min_length=0, max_length=4000)
    session_id: Optional[str] = None
    # Capped so one turn can't fan out into an unbounded number of object fetches.
    attachments: list[Attachment] = Field(default_factory=list, max_length=4)


class ChatResponse(BaseModel):
    session_id: str
    parts: list[MessagePart]


class SessionSummary(BaseModel):
    id: str
    title: str
    updated_at: str


class SessionListResponse(BaseModel):
    sessions: list[SessionSummary]


class SessionMessage(BaseModel):
    id: str
    role: Literal["user", "assistant"]
    parts: list[MessagePart]
    created_at: str


class SessionDetail(BaseModel):
    id: str
    title: str
    messages: list[SessionMessage]
