"""Feature 9 — AI image generation & editing (marketing posters, social art).

Owner/Manager capability: turns a prompt (and optionally an image the user attached
this turn) into a marketing-grade image, writes it to the private `ai-media` bucket
AS the caller (RLS-enforced), records an `ai_media` row, and returns a `ui_image`
reference the frontend resolves to a signed URL — mirroring the `ui_card` pattern.

Design notes:
- The salon's real NAME and a few real SERVICES are pulled (RLS-scoped) and woven
  into the prompt, so posters feel connected to the actual shop instead of generic.
- We never return raw bytes to the model/response — only a storage_path reference.
  That keeps session history small (no base64 blobs replayed every turn) and lets
  the client mint a fresh signed URL on each render (no expiry problems).
- Generation is gated to OWNER/MANAGER in-tool (like customer insights); staff get a
  polite refusal, never an error.
"""
from __future__ import annotations

import logging
import os
from datetime import datetime, timezone

from functools import lru_cache

from google.adk.tools import ToolContext
from google.genai import Client
from google.genai import types

from ..supa import (
    TURN_ATTACHMENTS_STATE_KEY,
    download_media,
    org_from_state,
    is_counter_plan,
    role_from_state,
    tenant_client,
    token_from_state,
    uid_from_state,
    upload_media,
    StorageError,
)

logger = logging.getLogger("hivance.orchestrator.imagegen")

# Image-capable Gemini model. Overridable via env for region/availability changes.
IMAGE_MODEL = os.environ.get("GEMINI_IMAGE_MODEL", "gemini-2.5-flash-image")


@lru_cache(maxsize=1)
def _image_client() -> Client:
    """genai Client configured for Vertex when the chat agent is (env-driven).

    Mirrors the ADK agent's backend: if GOOGLE_GENAI_USE_VERTEXAI is truthy we pin
    vertexai=True + project/location explicitly so image gen never silently falls
    back to the Developer API. Otherwise a plain Client() (Developer API/API key).
    """
    use_vertex = os.environ.get("GOOGLE_GENAI_USE_VERTEXAI", "").strip().lower() in ("1", "true", "yes")
    if use_vertex:
        return Client(
            vertexai=True,
            project=os.environ.get("GOOGLE_CLOUD_PROJECT") or None,
            location=os.environ.get("GOOGLE_CLOUD_LOCATION") or None,
        )
    return Client()

_ALLOWED_ROLES = {"OWNER", "MANAGER"}
_ALLOWED_IMAGE_MIME = {"image/png", "image/jpeg", "image/webp"}
_MAX_PROMPT_CHARS = 1500

_STYLE_GUIDE = (
    "Create a polished, professional marketing image suitable for an Indian salon's "
    "Instagram/WhatsApp promotion. Clean composition, vibrant but tasteful colors, "
    "clear focal point, and generous negative space so text can be added later. "
    "Avoid garbled or misspelled text in the image; prefer minimal or no lettering."
)


def _salon_context(client) -> str:
    """A short, RLS-scoped description of the salon to ground the prompt.

    Best-effort: any failure returns "" so image generation still works without it.
    """
    try:
        org = client.table("organizations").select("name").limit(1).execute()
        name = ""
        if org.data:
            name = (org.data[0].get("name") or "").strip()

        svc = (
            client.table("catalog_items")
            .select("name")
            .eq("type", "SERVICE")
            .eq("is_active", True)
            .limit(6)
            .execute()
        )
        services = [ (r.get("name") or "").strip() for r in (svc.data or []) if r.get("name") ]

        bits = []
        if name:
            bits.append(f'The salon is called "{name}".')
        if services:
            bits.append("It offers services like " + ", ".join(services[:6]) + ".")
        return " ".join(bits)
    except Exception:
        logger.warning("Salon-context lookup failed; proceeding without it.", exc_info=True)
        return ""


def _extract_image(response) -> tuple[bytes, str] | None:
    """Pull the first inline image (bytes, mime) out of a genai response, or None."""
    candidates = getattr(response, "candidates", None) or []
    for cand in candidates:
        content = getattr(cand, "content", None)
        for part in (getattr(content, "parts", None) or []):
            inline = getattr(part, "inline_data", None)
            if inline and getattr(inline, "data", None):
                mime = getattr(inline, "mime_type", None) or "image/png"
                return inline.data, mime
    return None


def _ext_for(mime: str) -> str:
    return {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}.get(mime, "png")


def generate_or_edit_image(
    prompt: str,
    use_attached_image: bool,
    tool_context: ToolContext,
) -> dict:
    """Generate a NEW marketing image, or EDIT the image the user attached this turn.

    Use this when the user asks to create/design/make a poster, flyer, social post,
    banner, or logo concept — or to edit/restyle a photo they've attached (e.g. "make
    this into a Diwali offer poster", "clean up the background", "add a festive frame").

    Args:
        prompt: What to create or how to edit, in plain language. Be specific about
            the occasion, offer, mood, and any text the owner wants featured.
        use_attached_image: True to edit/restyle the image the user attached to THIS
            message; False to generate a brand-new image from the prompt alone. If the
            user referred to "this photo"/"this image", set True.
    """
    # Marketing imagery is a Full-plan feature: the Counter plan has no campaigns, no offers and
    # no WhatsApp to send an image through, so generating one would bill us for a Vertex call
    # producing something the salon has no way to use.
    if is_counter_plan(tool_context.state):
        return {
            "ok": False,
            "reason": "not_permitted",
            "message": "Marketing images come with the Full plan, which adds offers and WhatsApp campaigns.",
        }

    # Metered: ~₹3.40 an image, and this was previously uncapped. Unlike chat and voice the claim
    # happens inside the tool rather than at a route, because image generation is reached through
    # the agent loop — there is no dedicated endpoint to put it in front of.
    #
    # Failing open on a ledger error, matching ratelimit.claim: a counting outage should not take
    # away a feature people are paying ₹800 for.
    try:
        from ..ratelimit import RateLimitError, claim_image_for_state

        claim_image_for_state(tool_context.state)
    except RateLimitError as exc:
        return {"ok": False, "reason": exc.reason, "message": str(exc)}
    except Exception:
        pass

    role = role_from_state(tool_context.state)
    if role not in _ALLOWED_ROLES:
        # Friendly refusal — not an error. Mirrors the customer-insights gating.
        return {
            "ok": False,
            "reason": "not_permitted",
            "message": "Image creation is available to salon owners and managers.",
        }

    clean_prompt = (prompt or "").strip()[:_MAX_PROMPT_CHARS]
    if not clean_prompt:
        return {"ok": False, "reason": "empty_prompt", "message": "Tell me what image to create."}

    # Identity comes from the verified JWT via transient state. If any piece is missing
    # (e.g. a JWT without an org_id claim), refuse gracefully rather than raising — an
    # uncaught PermissionError here would surface to the user as a blanket 502.
    try:
        token = token_from_state(tool_context.state)
        org_id = org_from_state(tool_context.state)
        uid = uid_from_state(tool_context.state)
    except PermissionError:
        logger.warning("Image tool called without complete identity in state.")
        return {
            "ok": False,
            "reason": "no_identity",
            "message": "I couldn't verify your salon for this action. Please sign out and in again.",
        }
    client = tenant_client(token)

    # Ground the prompt in the real salon.
    context = _salon_context(client)
    full_prompt = f"{_STYLE_GUIDE}\n\n{context}\n\nRequest: {clean_prompt}".strip()

    # Build the model input parts: optional source image (for edits) + the instruction.
    contents: list = []
    source_note = ""
    if use_attached_image:
        atts = tool_context.state.get(TURN_ATTACHMENTS_STATE_KEY) or []
        source = next((a for a in atts if a.get("mime_type") in _ALLOWED_IMAGE_MIME), None)
        if not source:
            return {
                "ok": False,
                "reason": "no_attachment",
                "message": "Attach an image first, then ask me to edit it.",
            }
        try:
            src_bytes = download_media(token, source["storage_path"])
        except StorageError:
            return {"ok": False, "reason": "attachment_unreadable",
                    "message": "I couldn't read that attached image. Please re-upload it."}
        contents.append(types.Part.from_bytes(data=src_bytes, mime_type=source["mime_type"]))
        source_note = source["storage_path"]

    contents.append(types.Part(text=full_prompt))

    # Call the image model. Construct the client to match how the ADK chat agent is
    # configured for Vertex (GOOGLE_GENAI_USE_VERTEXAI/PROJECT/LOCATION) rather than
    # relying on bare Client() env autodetection, so image gen can't silently route
    # to the Developer API. This Client is independent of the RLS Supabase client.
    try:
        response = _image_client().models.generate_content(model=IMAGE_MODEL, contents=contents)
    except Exception:
        logger.exception("Image model call failed")
        return {"ok": False, "reason": "generation_failed",
                "message": "Image generation failed just now. Please try again in a moment."}

    extracted = _extract_image(response)
    if not extracted:
        return {"ok": False, "reason": "no_image",
                "message": "I couldn't generate an image for that. Try rephrasing the request."}
    img_bytes, out_mime = extracted
    if out_mime not in _ALLOWED_IMAGE_MIME:
        out_mime = "image/png"

    # Persist to the caller's own org/user folder — the Storage insert policy requires
    # the first two path folders to be this org and this uid, so this can only write here.
    now = datetime.now(timezone.utc)
    key = (
        f"{org_id}/{uid}/{now.year:04d}/{now.month:02d}/"
        f"{_new_uuid()}.{_ext_for(out_mime)}"
    )
    try:
        upload_media(token, key, img_bytes, out_mime)
    except StorageError:
        logger.exception("Generated image upload failed")
        return {"ok": False, "reason": "save_failed",
                "message": "I made the image but couldn't save it. Please try again."}

    # Record metadata (RLS: org + user_id=auth.uid() enforced). Best-effort — if this
    # fails the object still exists and is shown; we just log it.
    caption = clean_prompt if len(clean_prompt) <= 120 else clean_prompt[:117] + "…"
    try:
        row = {
            "org_id": org_id,
            "kind": "GENERATED",
            "status": "READY",
            "storage_path": key,
            "mime_type": out_mime,
            "bytes": len(img_bytes),
            "prompt": clean_prompt,
        }
        client.table("ai_media").insert(row).execute()
    except Exception:
        logger.warning("ai_media row insert failed for %s", key, exc_info=True)

    logger.info("Generated image %s (edit=%s, source=%s)", key, use_attached_image, source_note or "-")
    # ui_image is a reference; main.py / session.py turn it into an image MessagePart
    # and the frontend resolves the signed URL. NO raw bytes leave this function.
    return {
        "ok": True,
        "storage_path": key,
        "ui_image": {"storage_path": key, "caption": caption},
    }


def _new_uuid() -> str:
    # Imported lazily-safe: uuid4 is fine on Cloud Run (real randomness).
    import uuid
    return uuid.uuid4().hex
