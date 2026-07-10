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
    url: str
    downloadUrl: str
    caption: Optional[str] = None


MessagePart = Union[TextPart, CardPart, AudioPart, ImagePart]


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=4000)
    session_id: Optional[str] = None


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
