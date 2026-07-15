"""Feature 4 & 5 — Service Analytics + Staff Service Breakdown.

Both read `invoice_line_items` (RLS-scoped to the caller's salon via the
forwarded JWT) and aggregate in Python, mirroring financial.py / stylist.py.

- get_service_analytics: top services by volume and revenue for a period.
- get_staff_service_breakdown: what each stylist did and how many
  ("Rahul did 4 Haircuts and 5 Beard Trims"), optionally for one named stylist.
"""
from __future__ import annotations

from google.adk.tools import ToolContext

from ..supa import client_from_state
from ._util import inr, period_range


def _line_revenue(row: dict) -> float:
    """Net revenue for a line: qty * unit_price - line_discount."""
    qty = float(row.get("quantity") or 0)
    return qty * float(row.get("unit_price") or 0) - float(row.get("line_discount_amount") or 0)


def _service_item_ids(client) -> set:
    """catalog_item_ids whose type is SERVICE (best-effort; RLS-scoped).

    Used to separate services from products. Lines with no catalog_item_id
    (item deleted, or free-text) are treated as services by default so a
    salon's core work is never silently dropped.
    """
    try:
        res = client.table("catalog_items").select("id, type").eq("type", "SERVICE").execute()
        return {r["id"] for r in (res.data or [])}
    except Exception:
        return set()


def get_service_analytics(period: str, tool_context: ToolContext) -> dict:
    """Top services for the signed-in user's salon over a period.

    Ranks each service by revenue and reports how many were performed (units),
    the revenue, and the average price. Products are excluded so this reflects
    the salon's service work. All figures are RLS-scoped to the caller's salon.

    Args:
        period: One of "today", "yesterday", "this_week", "this_month",
            "last_7_days", "last_30_days". Use "today" if the user does not say.
    """
    client = client_from_state(tool_context.state)
    start_iso, end_iso, label = period_range(period)

    lines = (
        client.table("invoice_line_items")
        .select("catalog_item_id, item_name, quantity, unit_price, line_discount_amount, created_at")
        .gte("created_at", start_iso)
        .lt("created_at", end_iso)
        .execute()
    )
    rows = lines.data or []
    service_ids = _service_item_ids(client)

    agg: dict[str, dict] = {}
    for r in rows:
        cid = r.get("catalog_item_id")
        # Keep it if it's a known service, or if we can't classify it (cid missing
        # or catalog lookup returned nothing) — never silently drop real work.
        if cid is not None and service_ids and cid not in service_ids:
            continue
        name = (r.get("item_name") or "Unknown service").strip()
        entry = agg.setdefault(name, {"units": 0, "revenue": 0.0})
        entry["units"] += int(float(r.get("quantity") or 0))
        entry["revenue"] += _line_revenue(r)

    ranked = sorted(agg.items(), key=lambda kv: kv[1]["revenue"], reverse=True)
    services = [
        {
            "name": name,
            "units": v["units"],
            "revenue": round(v["revenue"], 2),
            "avg_price": round(v["revenue"] / v["units"], 2) if v["units"] else 0.0,
        }
        for name, v in ranked
    ]
    total_units = sum(s["units"] for s in services)
    total_revenue = sum(s["revenue"] for s in services)

    card_rows = [
        {"label": f"{s['name']} · {s['units']}×", "value": inr(s["revenue"])}
        for s in services[:8]
    ] or [{"label": "No services in this period", "value": label}]
    if services:
        card_rows.append(
            {"label": f"Total · {total_units} services", "value": inr(total_revenue), "emphasis": True}
        )

    return {
        "period": label,
        "services": services,
        "total_services": total_units,
        "total_revenue": round(total_revenue, 2),
        "ui_card": {"title": f"Top services · {label}", "rows": card_rows},
    }


def get_staff_service_breakdown(period: str, staff_name: str, tool_context: ToolContext) -> dict:
    """What each stylist did and how many, for a period ("who did what").

    Returns, per stylist, the count of each service they performed — e.g.
    "Rahul: 4 Haircut, 5 Beard Trim" — plus their total services and revenue.
    Optionally narrow to one stylist by name. RLS-scoped to the caller's salon.

    Args:
        period: One of "today", "yesterday", "this_week", "this_month",
            "last_7_days", "last_30_days". Use "today" if the user does not say.
        staff_name: Case-insensitive stylist name to filter to (partial match ok).
            Empty string = every stylist.
    """
    client = client_from_state(tool_context.state)
    start_iso, end_iso, label = period_range(period)

    lines = (
        client.table("invoice_line_items")
        .select("staff_user_id, item_name, quantity, unit_price, line_discount_amount, created_at")
        .gte("created_at", start_iso)
        .lt("created_at", end_iso)
        .execute()
    )
    rows = lines.data or []

    # Aggregate per staff: {staff_id: {"items": {name: units}, "revenue": x, "total": n}}
    agg: dict[str, dict] = {}
    for r in rows:
        sid = r.get("staff_user_id")
        if not sid:
            continue
        name = (r.get("item_name") or "Unknown service").strip()
        units = int(float(r.get("quantity") or 0))
        entry = agg.setdefault(sid, {"items": {}, "revenue": 0.0, "total": 0})
        entry["items"][name] = entry["items"].get(name, 0) + units
        entry["total"] += units
        entry["revenue"] += _line_revenue(r)

    names = _resolve_names(client, list(agg.keys()))

    wanted = (staff_name or "").strip().lower()
    staff = []
    for sid, v in agg.items():
        display = names.get(sid, "Unknown stylist")
        if wanted and wanted not in display.lower():
            continue
        # Services ordered by count, e.g. [("Haircut", 4), ("Beard Trim", 5)]
        items = sorted(v["items"].items(), key=lambda kv: kv[1], reverse=True)
        staff.append(
            {
                "staff_user_id": sid,
                "name": display,
                "services": [{"name": n, "count": c} for n, c in items],
                "total_services": v["total"],
                "revenue": round(v["revenue"], 2),
                # Human summary the model can quote directly: "4 Haircut, 5 Beard Trim"
                "summary": ", ".join(f"{c} {n}" for n, c in items),
            }
        )
    staff.sort(key=lambda s: s["revenue"], reverse=True)

    if staff:
        card_rows = [
            {"label": s["name"], "value": s["summary"] or f"{s['total_services']} services"}
            for s in staff[:8]
        ]
    elif wanted:
        card_rows = [{"label": f"No activity for '{staff_name}'", "value": label}]
    else:
        card_rows = [{"label": "No stylist activity", "value": label}]

    title = f"{staff[0]['name']} · {label}" if (wanted and staff) else f"Who did what · {label}"
    return {
        "period": label,
        "staff": staff,
        "ui_card": {"title": title, "rows": card_rows},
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
