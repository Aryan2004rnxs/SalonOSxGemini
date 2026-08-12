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
    """One label/value line on a title/rows card.

    `extra="allow"` for the same reason CardPart has it, learned the same way: this
    model used to be a closed three-field list, and every pay card built by
    tools/salary.py and tools/team_salary.py has been sending a `detail` (the
    per-row arithmetic — "₹20 × 14 haircuts") that Pydantic dropped here, silently,
    before the frontend ever saw it. The card rendered a figure with no working, on
    the one screen whose entire purpose is showing the working (doc 07 §6).

    Nothing errored and no test caught it, because a dropped extra field is not a
    validation failure. So `detail` is now declared — it is contract, not an extra —
    and the model stays open so the NEXT field a tool adds isn't eaten the same way.
    A row is presentation data; this layer's job is to forward it, not to police it.
    """

    model_config = {"extra": "allow"}

    label: str
    value: str
    detail: Optional[str] = None
    emphasis: bool = False


class CardAction(BaseModel):
    """A button on a card.

    Originally only ever re-prompted the model (`prompt` becomes the next user turn). That is
    right for "show me last month too" and wrong for anything that WRITES: routing a save back
    through the model means the thing that gets written is whatever it says next, not what the
    owner just looked at.

    So `kind` + `payload` were added. The client posts `payload` VERBATIM to the endpoint that
    `kind` names — currently `accept_salary_rule` → POST /api/ai/salary-rule/accept — which
    re-validates and writes server-side under the caller's own JWT. The model proposes, the owner
    confirms what is on screen, the server writes. `model_config` stays permissive and both new
    fields are Optional so an old-style prompt-only action keeps working unchanged.
    """

    model_config = {"extra": "allow"}

    label: str
    prompt: Optional[str] = None
    kind: Optional[str] = None
    payload: Optional[dict] = None


class CardPart(BaseModel):
    """The `card` message part. Doc 09 §3 defines an open, growing set of
    card `kind`s, most of which (`derivation`, `comparison`,
    `opportunity_list`, `proposal_detail`) carry NO `title`/`rows` at all —
    only the original title/rows shape (financial_summary, service_table,
    etc., all pre-existing tools) has them.

    `model_config = extra="allow"` + everything below Optional is
    deliberate: this is the ONE place a strict, closed field list would be
    wrong. Doc 09 §3 itself requires "an unknown kind must render as a
    graceful fallback, never crash" — a strict Pydantic model that 500s on
    a card shape it doesn't recognise is exactly the crash that rule exists
    to prevent, and the frontend (not this API layer) is where the
    kind-dispatch and the fallback rendering belong (MessageRenderer.tsx +
    the per-kind card components under salon-erp-base's cards/ directory).
    So this model's job is narrower than the frontend's: accept ANY JSON
    object a tool hands back under `ui_card`, forward it whole. `kind` is
    typed as Optional[str] rather than a closed Literal so a NEW kind added
    to a future tool never needs a schemas.py change to ship — the doc 09
    §3 table is the source of truth for what kinds exist; this file's job
    is only "don't crash," never "validate which kinds are legitimate."
    """

    model_config = {"extra": "allow"}

    type: Literal["card"] = "card"
    kind: Optional[str] = None
    title: Optional[str] = None
    rows: Optional[list[CardRow]] = None
    # Provenance / caveat line under the rows ("Set by the owner on 2026-08-01",
    # "Nothing saved yet — this is what that rule would have paid"). Declared rather
    # than left to extra="allow" because on a pay card it is load-bearing: it is what
    # separates a saved rule from a hypothetical.
    footer: Optional[str] = None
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
