"""Feature 2 — Stylist Metrics. Owner/Manager only — see the gate below."""
from __future__ import annotations

from google.adk.tools import ToolContext

from ..supa import client_from_state, role_from_state
from ._util import inr, period_range

# This tool ranks every colleague's revenue and payout side by side. Before the Counter plan
# only owners and managers could reach the copilot at all in practice, so it carried no gate —
# but /ai has always been route-ungated, and staff are now a first-class audience for it. A
# stylist asking "what did Ramesh earn?" must get a refusal, not the whole team's pay.
#
# Gated in the tool BODY, never by omitting the tool from the prompt (doc 05 §8): a prompt-level
# hide is one jailbreak away from being no gate at all, and it also makes the refusal
# unexplainable. A staff member's own numbers are get_my_salary (tools/salary.py).
_ALLOWED_ROLES = {"OWNER", "MANAGER"}


def get_stylist_metrics(period: str, tool_context: ToolContext) -> dict:
    """Per-stylist performance for the signed-in user's salon over a period.

    Owner/Manager only. Returns each stylist's attributed revenue, number of services performed
    and commission earned, ranked by revenue. Scoped by RLS to the caller's salon.

    For a staff member's OWN pay, use get_my_salary instead — that works for every role.

    Args:
        period: One of "today", "yesterday", "this_week", "this_month",
            "last_7_days", "last_30_days". Use "this_month" if unsure.
    """
    role = role_from_state(tool_context.state)
    if role not in _ALLOWED_ROLES:
        return {
            "ok": False,
            "reason": "not_permitted",
            "message": (
                "Team performance figures are available to salon owners and managers. "
                "If they asked about their own work, use get_my_salary."
            ),
        }

    client = client_from_state(tool_context.state)
    start_iso, end_iso, label = period_range(period)

    lines = (
        client.table("invoice_line_items")
        .select("staff_user_id, quantity, unit_price, line_discount_amount, commission_earned, created_at")
        .gte("created_at", start_iso)
        .lt("created_at", end_iso)
        .execute()
    )

    agg: dict[str, dict] = {}
    for r in lines.data or []:
        sid = r.get("staff_user_id")
        if not sid:
            continue
        entry = agg.setdefault(sid, {"revenue": 0.0, "services": 0, "commission": 0.0})
        qty = float(r.get("quantity") or 0)
        entry["revenue"] += qty * float(r.get("unit_price") or 0) - float(r.get("line_discount_amount") or 0)
        entry["services"] += int(qty)
        entry["commission"] += float(r.get("commission_earned") or 0)

    names = _resolve_names(client, list(agg.keys()))
    ranked = sorted(agg.items(), key=lambda kv: kv[1]["revenue"], reverse=True)
    stylists = [
        {
            "staff_user_id": sid,
            "name": names.get(sid, "Unknown stylist"),
            "revenue": round(v["revenue"], 2),
            "services": v["services"],
            "commission": round(v["commission"], 2),
        }
        for sid, v in ranked
    ]

    card_rows = [
        {"label": f"{s['name']} · {s['services']} svc", "value": inr(s["revenue"])}
        for s in stylists[:8]
    ] or [{"label": "No stylist activity", "value": label}]

    return {
        "period": label,
        "stylists": stylists,
        "ui_card": {"title": f"Stylist performance · {label}", "rows": card_rows},
    }


def _resolve_names(client, staff_ids: list[str]) -> dict[str, str]:
    """Best-effort lookup of stylist display names (may be RLS-limited)."""
    if not staff_ids:
        return {}
    try:
        res = client.table("users").select("id, full_name").in_("id", staff_ids).execute()
        return {u["id"]: (u.get("full_name") or "Unknown") for u in (res.data or [])}
    except Exception:
        return {}
