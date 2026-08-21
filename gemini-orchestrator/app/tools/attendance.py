"""Deterministic AI tools for attendance reporting.

Reads pre-computed numbers straight from SQL — never LLM-estimated figures.
"""
from __future__ import annotations

import logging
from datetime import date, timedelta
from typing import Optional

from google.adk.tools import ToolContext
from ..supa import tenant_client

logger = logging.getLogger("hivance.tools.attendance")


def get_attendance_summary(
    tool_context: ToolContext,
    period: str = "this_month",
    user_name: Optional[str] = None
) -> dict:
    """Present/absent/late/half-day counts for the specified period, optionally filtered by staff member name.

    Args:
        period: 'today', 'this_week', or 'this_month' (default: 'this_month')
        user_name: Optional staff display name to filter summary
    """
    client = tenant_client(tool_context)
    today = date.today()

    if period == "today":
        start_date = today
    elif period == "this_week":
        start_date = today - timedelta(days=today.weekday())
    else:
        start_date = today.replace(day=1)

    query = client.table("attendance").select("status, is_late, late_by_minutes, user_id, users(display_name)").gte("attendance_date", start_date.isoformat()).lte("attendance_date", today.isoformat())
    res = query.execute()

    records = res.data or []
    if user_name:
        needle = user_name.lower().strip()
        records = [r for r in records if needle in (r.get("users") or {}).get("display_name", "").lower()]

    summary = {
        "period": period,
        "total_records": len(records),
        "present_count": sum(1 for r in records if r.get("status") == "present"),
        "absent_count": sum(1 for r in records if r.get("status") == "absent"),
        "half_day_count": sum(1 for r in records if r.get("status") == "half_day"),
        "late_mark_count": sum(1 for r in records if r.get("is_late")),
        "total_late_minutes": sum(r.get("late_by_minutes", 0) for r in records if r.get("is_late")),
    }

    name_str = f" for {user_name}" if user_name else ""
    return {
        "ok": True,
        "summary": f"Attendance summary{name_str} ({period}): {summary['present_count']} present, {summary['absent_count']} absent, {summary['half_day_count']} half-day, {summary['late_mark_count']} late marks.",
        "data": summary
    }


def get_live_attendance_status(tool_context: ToolContext) -> dict:
    """Who is currently in the salon — reads open sessions for the caller's active branch."""
    client = tenant_client(tool_context)
    today_str = date.today().isoformat()

    # Fetch branch staff
    staff_res = client.table("staff_branch_assignments").select("user_id, users(id, display_name, role_name)").execute()
    staff_list = staff_res.data or []

    # Fetch open sessions
    open_res = client.table("attendance_sessions").select("user_id, in_time, in_method").eq("attendance_date", today_str).is_("out_time", "null").execute()
    open_sessions = {s["user_id"]: s for s in (open_res.data or [])}

    rows = []
    in_count = 0
    out_count = 0

    for item in staff_list:
        u = item.get("users") or {}
        u_id = u.get("id") or item.get("user_id")
        name = u.get("display_name") or "Staff"
        role = u.get("role_name") or "Staff"

        sess = open_sessions.get(u_id)
        if sess:
            in_count += 1
            in_time_str = sess["in_time"][11:16] if sess.get("in_time") else "HH:MM"
            rows.append({
                "label": f"{name} ({role})",
                "value": f"In since {in_time_str}",
                "emphasis": True
            })
        else:
            out_count += 1
            rows.append({
                "label": f"{name} ({role})",
                "value": "Out / Not checked in",
                "emphasis": False
            })

    narrative = f"{in_count} staff member{'s are' if in_count != 1 else ' is'} currently in the salon ({out_count} out)."

    return {
        "ok": True,
        "summary": narrative,
        "ui_card": {
            "kind": "attendance_live_status",
            "title": "Live Attendance Status",
            "rows": rows
        }
    }


def get_late_mark_report(
    tool_context: ToolContext,
    period: str = "this_month"
) -> dict:
    """Ranks staff members by late-mark count and total late minutes for the period."""
    client = tenant_client(tool_context)
    today = date.today()

    if period == "today":
        start_date = today
    elif period == "this_week":
        start_date = today - timedelta(days=today.weekday())
    else:
        start_date = today.replace(day=1)

    res = client.table("attendance").select("user_id, late_by_minutes, users(display_name)").gte("attendance_date", start_date.isoformat()).eq("is_late", True).execute()
    records = res.data or []

    per_user: dict[str, dict] = {}
    for r in records:
        u_id = r["user_id"]
        name = (r.get("users") or {}).get("display_name") or "Staff"
        if u_id not in per_user:
            per_user[u_id] = {"name": name, "late_count": 0, "total_late_minutes": 0}
        per_user[u_id]["late_count"] += 1
        per_user[u_id]["total_late_minutes"] += r.get("late_by_minutes", 0)

    ranked = sorted(per_user.values(), key=lambda x: (x["late_count"], x["total_late_minutes"]), reverse=True)

    summary_text = f"Late Mark Report ({period}): {len(ranked)} staff members marked late." if ranked else f"No late marks recorded for {period}."

    return {
        "ok": True,
        "summary": summary_text,
        "data": {
            "period": period,
            "rankings": ranked
        }
    }
