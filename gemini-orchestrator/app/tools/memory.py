"""Feature 8 — Long-term user memory (structured preferences the AI remembers).

Persists durable per-user facts to the RLS-protected `ai_user_memory` table
(see salon-erp-base/docs/ai_memory.sql), written through the caller's JWT so a
user can only ever read/write their own memory — same tenant boundary as every
other tool.

This is the deterministic "facts" layer: commission rules, reply tone, targets,
salon quirks, do-not-disturb windows, etc. Recall is exact (not fuzzy), so the
copilot never guesses a payout rule. Semantic/episodic recall (Vertex Memory
Bank) is a separate, optional layer wired in agent.py behind an env flag.

The agent also auto-loads all of a user's memory into its system instruction at
the start of every turn (see agent.py:_dynamic_instruction), so it usually does
NOT need to call recall_preferences — these tools are mainly for WRITING and for
explicit "what do you remember about me?" requests.
"""
from __future__ import annotations

import json
import re
from typing import Any

from google.adk.tools import ToolContext

from ..supa import client_from_state, org_from_state

# Guardrails so a single fact can't bloat the row or the prompt.
_MAX_KEY_LEN = 60
_MAX_VALUE_CHARS = 2000
_MAX_MEMORIES = 100  # per user; recall/preload stays bounded
_KEY_RE = re.compile(r"[^a-z0-9_]+")


def _normalize_key(key: str) -> str:
    """snake_case, lowercase, safe machine key ('Commission Rule' -> 'commission_rule')."""
    k = _KEY_RE.sub("_", (key or "").strip().lower()).strip("_")
    return k[:_MAX_KEY_LEN] or "note"


def remember_preference(
    key: str,
    value: str,
    label: str,
    tool_context: ToolContext,
) -> dict:
    """Save (or overwrite) one durable fact/preference about the signed-in user.

    Use this whenever the user states a lasting preference or fact you should
    remember in FUTURE conversations — e.g. "always reply in Hinglish", "I pay
    ₹20 per haircut", "my daily target is ₹50,000", "we're a men's-only salon",
    "don't suggest messaging customers on Sundays". Do NOT use it for one-off
    questions or transient context. Re-saving the same key overwrites it.

    Args:
        key: Short stable topic for this fact, e.g. "reply_tone",
            "commission_rule", "daily_target". Reuse the same key to update a fact.
        value: The fact to remember, as plain text or a compact JSON string.
        label: A short human-readable sentence restating the fact for display,
            e.g. "Pays ₹20 flat per haircut".
    """
    client = client_from_state(tool_context.state)
    org_id = org_from_state(tool_context.state)

    norm_key = _normalize_key(key)
    text_value = (value or "").strip()[:_MAX_VALUE_CHARS]
    if not text_value:
        return {"ok": False, "reason": "empty value", "ui_card": None}

    # Store JSON if the model gave us JSON, else wrap the text so the column is
    # always valid JSONB.
    try:
        json_value: Any = json.loads(text_value)
    except (ValueError, TypeError):
        json_value = {"text": text_value}

    row = {
        "org_id": org_id,
        "key": norm_key,
        "value": json_value,
        "label": (label or text_value).strip()[:280],
        "source": "USER_STATED",
    }
    # user_id is omitted on purpose: the column DEFAULTs to auth.uid(), so
    # PostgREST fills it from the caller's JWT and RLS WITH CHECK verifies it —
    # the AI cannot write memory for anyone but the signed-in user.
    # Upsert on the UNIQUE(user_id, key) constraint so re-saving a key overwrites.
    client.table("ai_user_memory").upsert(row, on_conflict="user_id,key").execute()

    return {
        "ok": True,
        "remembered": row["label"],
        "ui_card": {
            "title": "Got it — I'll remember that",
            "rows": [{"label": row["label"], "value": "saved", "emphasis": True}],
        },
    }


def recall_preferences(tool_context: ToolContext) -> dict:
    """List everything the copilot currently remembers about the signed-in user.

    Use this when the user asks "what do you remember about me?" or "what are my
    saved preferences?". (Saved facts are also auto-loaded into your context each
    turn, so you usually already know them without calling this.)
    """
    client = client_from_state(tool_context.state)
    res = (
        client.table("ai_user_memory")
        .select("key, value, label, source, updated_at")
        .order("updated_at", desc=True)
        .limit(_MAX_MEMORIES)
        .execute()
    )
    rows = res.data or []
    memories = [
        {
            "key": r.get("key"),
            "label": r.get("label"),
            "value": r.get("value"),
            "source": r.get("source"),
        }
        for r in rows
    ]
    card_rows = [
        {"label": m["label"] or m["key"], "value": (m["source"] or "").replace("_", " ").title()}
        for m in memories[:12]
    ] or [{"label": "I don't have any saved preferences yet", "value": ""}]

    return {
        "count": len(memories),
        "memories": memories,
        "ui_card": {"title": "What I remember about you", "rows": card_rows},
    }


def forget_preference(key: str, tool_context: ToolContext) -> dict:
    """Delete one remembered fact by its key (e.g. when the user says "forget X").

    Args:
        key: The key of the fact to remove (same key used when it was saved).
    """
    client = client_from_state(tool_context.state)
    norm_key = _normalize_key(key)
    client.table("ai_user_memory").delete().eq("key", norm_key).execute()
    return {
        "ok": True,
        "forgot": norm_key,
        "ui_card": {"title": "Forgotten", "rows": [{"label": norm_key, "value": "removed"}]},
    }


def load_user_memory(client) -> list[dict]:
    """Fetch a user's saved memory rows (used by the agent's per-turn preload).

    Separate from the tools above so the before-agent callback can reuse the same
    RLS-scoped query. Returns [] on any error so a memory hiccup never breaks chat.
    """
    try:
        res = (
            client.table("ai_user_memory")
            .select("key, label, value")
            .order("updated_at", desc=True)
            .limit(_MAX_MEMORIES)
            .execute()
        )
        return res.data or []
    except Exception:
        return []
