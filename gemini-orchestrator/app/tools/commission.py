"""Feature 3 — Automated Commission Engine (percent + flat-rate rules). Owner/Manager only."""
from __future__ import annotations

from google.adk.tools import ToolContext

from ..supa import client_from_state, role_from_state
from ._util import inr, month_range

# Same reasoning as tools/stylist.py: this returns a payout figure for every person in the
# salon, which is not a stylist's business. Their own figure is get_my_salary (tools/salary.py),
# which is self-scoped by construction — it has no user-id argument.
_ALLOWED_ROLES = {"OWNER", "MANAGER"}


def calculate_commissions(
    month: str,
    flat_amount_per_service: float,
    service_keyword: str,
    tool_context: ToolContext,
) -> dict:
    """Calculate each stylist's commission payout for a calendar month.

    Owner/Manager only. For one person's own pay — any role — use get_my_salary instead, which
    also shows the full derivation.

    By default (flat_amount_per_service = 0) it uses the commission already
    recorded on each bill line (your catalog's percentage). If
    flat_amount_per_service > 0, lines whose service name contains
    service_keyword instead earn that flat rupee amount per unit — e.g. "₹20 per
    haircut" is flat_amount_per_service=20, service_keyword="haircut". Scoped by
    RLS to the caller's salon.

    Args:
        month: Target month "YYYY-MM" (e.g. "2026-07"). Empty string = current month.
        flat_amount_per_service: Flat ₹ per matching service unit. 0 = use the recorded percentage.
        service_keyword: Case-insensitive service-name filter for the flat rule. Empty = all services.
    """
    role = role_from_state(tool_context.state)
    if role not in _ALLOWED_ROLES:
        return {
            "ok": False,
            "reason": "not_permitted",
            "message": (
                "Team payout figures are available to salon owners and managers. "
                "If they asked about their own pay, use get_my_salary."
            ),
        }

    client = client_from_state(tool_context.state)
    start_iso, end_iso, label = month_range(month)
    keyword = (service_keyword or "").strip().lower()
    flat = float(flat_amount_per_service or 0)

    lines = (
        client.table("invoice_line_items")
        .select("staff_user_id, item_name, quantity, commission_earned, created_at")
        .gte("created_at", start_iso)
        .lt("created_at", end_iso)
        .execute()
    )

    agg: dict[str, dict] = {}
    for r in lines.data or []:
        sid = r.get("staff_user_id")
        if not sid:
            continue
        qty = float(r.get("quantity") or 0)
        name = r.get("item_name") or ""
        use_flat = flat > 0 and (not keyword or keyword in name.lower())
        commission = flat * qty if use_flat else float(r.get("commission_earned") or 0)
        entry = agg.setdefault(sid, {"commission": 0.0, "services": 0})
        entry["commission"] += commission
        entry["services"] += int(qty)

    names = _resolve_names(client, list(agg.keys()))
    ranked = sorted(agg.items(), key=lambda kv: kv[1]["commission"], reverse=True)
    payouts = [
        {
            "staff_user_id": sid,
            "name": names.get(sid, "Unknown"),
            "commission": round(v["commission"], 2),
            "services": v["services"],
        }
        for sid, v in ranked
    ]
    total = sum(p["commission"] for p in payouts)

    if flat > 0:
        rule = f"₹{int(flat)}/unit" + (f" on '{service_keyword}'" if keyword else " on all services")
    else:
        rule = "catalog percentage"

    card_rows = [{"label": p["name"], "value": inr(p["commission"])} for p in payouts[:8]]
    card_rows.append({"label": f"Total payout · {rule}", "value": inr(total), "emphasis": True})

    return {
        "month": label,
        "rule": rule,
        "total_commission": round(total, 2),
        "payouts": payouts,
        "ui_card": {"title": f"Commissions · {label}", "rows": card_rows},
    }


def _resolve_names(client, staff_ids: list[str]) -> dict[str, str]:
    if not staff_ids:
        return {}
    try:
        res = client.table("users").select("id, full_name").in_("id", staff_ids).execute()
        return {u["id"]: (u.get("full_name") or "Unknown") for u in (res.data or [])}
    except Exception:
        return {}
