"""Feature 6 — Customer Insights (retention, birthdays, callbacks, new signups).

Reads the `customers` table, RLS-scoped to the caller's salon via the forwarded
JWT. IMPORTANT: the customers SELECT policy is OWNER/MANAGER-only (see
docs/salonos_rls.sql — "Owners and Managers can view all customers"). A STAFF or
APPRENTICE caller therefore gets zero rows from PostgREST — not an error. We
cannot distinguish "no customers" from "not permitted" at the data layer, so the
`focus` handlers surface an empty result plainly and the agent is told (in its
system prompt) that customer lists are a manager/owner capability.

Date columns:
- last_visit_date, next_callback_date, birth_day/birth_month → bare DATE (no tz),
  compared against IST calendar dates.
- created_at → timestamptz, compared against a UTC instant.
"""
from __future__ import annotations

from google.adk.tools import ToolContext

from ..supa import client_from_state, is_counter_plan
from ._util import ist_date_iso, month_start_utc_iso, today_ist

# Sidebar/card lists stay scannable; the structured payload carries the full set.
_MAX_CARD_ROWS = 10
# PostgREST hard cap we set so a huge customer base can't blow up a single call.
_QUERY_LIMIT = 500

_VALID_FOCUS = ("lapsed", "birthdays", "callbacks", "new")


def get_customer_insights(
    focus: str,
    lapsed_days: int,
    tool_context: ToolContext,
) -> dict:
    """Customer retention & engagement insights for the signed-in user's salon.

    This is an Owner/Manager capability (customer records are not visible to
    staff). Pick ONE focus per call:

    - "lapsed":    customers who have not visited in `lapsed_days` days
                   (uses last_visit_date). Great for win-back.
    - "birthdays": customers with a birthday in the current month
                   (uses birth_month), sorted by day — for birthday offers.
    - "callbacks": customers whose next_callback_date is due today or overdue
                   — the follow-ups to make now.
    - "new":       customers who joined this month (uses created_at).

    Args:
        focus: One of "lapsed", "birthdays", "callbacks", "new".
        lapsed_days: For focus="lapsed", the inactivity threshold in days
            (e.g. 30, 60, 90). Ignored for other focuses; pass 60 if unsure.
    """
    # The Counter plan (₹199) does not include customer records at all. Refusing here — with a
    # reason the model can explain — matters because the alternative is worse than an error:
    # migration 027's RESTRICTIVE policy makes the customers table return ZERO ROWS for these
    # sessions, which this tool cannot tell apart from "you have no lapsed customers". Doc 00 I7
    # is explicit that NOT_PERMITTED and NO_DATA must never be conflated, and quietly reporting
    # "no customers due a callback" to a salon with 400 customers is exactly that failure.
    if is_counter_plan(tool_context.state):
        return {
            "ok": False,
            "reason": "not_permitted",
            "message": (
                "Customer records aren't part of the Counter plan, so there is nothing to read — "
                "this is NOT the same as having no customers. Say that plainly and mention the "
                "Full plan adds customer history. Do not state or imply any customer counts."
            ),
        }

    client = client_from_state(tool_context.state)
    key = (focus or "").strip().lower()
    if key not in _VALID_FOCUS:
        key = "lapsed"

    if key == "lapsed":
        return _lapsed(client, max(1, int(lapsed_days or 60)))
    if key == "birthdays":
        return _birthdays(client)
    if key == "callbacks":
        return _callbacks(client)
    return _new_customers(client)


# ── focus handlers ────────────────────────────────────────────────────────────


def _lapsed(client, days: int) -> dict:
    """Customers whose last_visit_date is older than `days` ago."""
    cutoff = ist_date_iso(offset_days=-days)
    res = (
        client.table("customers")
        .select("full_name, phone_number, last_visit_date")
        .not_.is_("last_visit_date", "null")
        .lt("last_visit_date", cutoff)
        .order("last_visit_date", desc=False)  # longest-gone first
        .limit(_QUERY_LIMIT)
        .execute()
    )
    rows = res.data or []
    customers = [
        {
            "name": (r.get("full_name") or "Guest").strip(),
            "phone": r.get("phone_number"),
            "last_visit": r.get("last_visit_date"),
        }
        for r in rows
    ]
    card_rows = [
        {"label": c["name"], "value": f"last visit {c['last_visit']}"}
        for c in customers[:_MAX_CARD_ROWS]
    ] or [{"label": f"No customers lapsed >{days} days", "value": "🎉"}]
    if len(customers) > _MAX_CARD_ROWS:
        card_rows.append(
            {"label": f"+{len(customers) - _MAX_CARD_ROWS} more", "value": "", "emphasis": True}
        )

    return {
        "focus": "lapsed",
        "lapsed_days": days,
        "count": len(customers),
        "customers": customers,
        "ui_card": {"title": f"Lapsed customers · >{days} days", "rows": card_rows},
    }


def _birthdays(client) -> dict:
    """Customers with a birthday in the current month."""
    month = today_ist().month
    res = (
        client.table("customers")
        .select("full_name, phone_number, birth_day, birth_month")
        .eq("birth_month", month)
        .limit(_QUERY_LIMIT)
        .execute()
    )
    rows = res.data or []
    rows.sort(key=lambda r: (r.get("birth_day") or 99))
    month_label = today_ist().strftime("%B")
    customers = [
        {
            "name": (r.get("full_name") or "Guest").strip(),
            "phone": r.get("phone_number"),
            "day": r.get("birth_day"),
        }
        for r in rows
    ]
    card_rows = [
        {"label": c["name"], "value": f"{month_label} {c['day']}" if c["day"] else month_label}
        for c in customers[:_MAX_CARD_ROWS]
    ] or [{"label": f"No birthdays in {month_label}", "value": ""}]

    return {
        "focus": "birthdays",
        "month": month_label,
        "count": len(customers),
        "customers": customers,
        "ui_card": {"title": f"Birthdays · {month_label}", "rows": card_rows},
    }


def _callbacks(client) -> dict:
    """Customers whose next_callback_date is due today or earlier."""
    today = ist_date_iso()
    res = (
        client.table("customers")
        .select("full_name, phone_number, next_callback_date")
        .not_.is_("next_callback_date", "null")
        .lte("next_callback_date", today)
        .order("next_callback_date", desc=False)  # most overdue first
        .limit(_QUERY_LIMIT)
        .execute()
    )
    rows = res.data or []
    customers = [
        {
            "name": (r.get("full_name") or "Guest").strip(),
            "phone": r.get("phone_number"),
            "callback_date": r.get("next_callback_date"),
        }
        for r in rows
    ]
    card_rows = [
        {"label": c["name"], "value": f"due {c['callback_date']}"}
        for c in customers[:_MAX_CARD_ROWS]
    ] or [{"label": "No callbacks due", "value": "✓"}]

    return {
        "focus": "callbacks",
        "count": len(customers),
        "customers": customers,
        "ui_card": {"title": "Callbacks due", "rows": card_rows},
    }


def _new_customers(client) -> dict:
    """Customers created this month."""
    start = month_start_utc_iso()
    res = (
        client.table("customers")
        .select("full_name, phone_number, created_at")
        .gte("created_at", start)
        .order("created_at", desc=True)
        .limit(_QUERY_LIMIT)
        .execute()
    )
    rows = res.data or []
    month_label = today_ist().strftime("%B %Y")
    customers = [
        {
            "name": (r.get("full_name") or "Guest").strip(),
            "phone": r.get("phone_number"),
            "joined": (r.get("created_at") or "")[:10],
        }
        for r in rows
    ]
    card_rows = [
        {"label": c["name"], "value": f"joined {c['joined']}"}
        for c in customers[:_MAX_CARD_ROWS]
    ] or [{"label": f"No new customers in {month_label}", "value": ""}]
    card_rows.insert(
        0, {"label": f"New customers · {month_label}", "value": str(len(customers)), "emphasis": True}
    )

    return {
        "focus": "new",
        "month": month_label,
        "count": len(customers),
        "customers": customers,
        "ui_card": {"title": f"New customers · {month_label}", "rows": card_rows},
    }
