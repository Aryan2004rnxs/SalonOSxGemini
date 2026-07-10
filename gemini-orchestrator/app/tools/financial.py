"""Feature 1 — Financial Analytics."""
from __future__ import annotations

from google.adk.tools import ToolContext

from ..supa import client_from_state
from ._util import inr, period_range


def get_financial_summary(period: str, tool_context: ToolContext) -> dict:
    """Daily/period financial performance for the signed-in user's salon.

    Returns revenue, number of completed bills (walk-ins), the average bill
    value, and the split by payment method. All figures are scoped by RLS to the
    caller's salon and branch.

    Args:
        period: One of "today", "yesterday", "this_week", "this_month",
            "last_7_days", "last_30_days". Use "today" if unsure.
    """
    client = client_from_state(tool_context.state)
    start_iso, end_iso, label = period_range(period)

    invoices = (
        client.table("invoices")
        .select("id, total_amount, status, created_at")
        .neq("status", "DRAFT")
        .gte("created_at", start_iso)
        .lt("created_at", end_iso)
        .execute()
    )
    rows = invoices.data or []
    revenue = sum(float(r.get("total_amount") or 0) for r in rows)
    bills = len(rows)
    aov = revenue / bills if bills else 0.0

    payments = (
        client.table("invoice_payments")
        .select("payment_method, amount, payment_date")
        .gte("payment_date", start_iso)
        .lt("payment_date", end_iso)
        .execute()
    )
    mix: dict[str, float] = {}
    for p in payments.data or []:
        method = (p.get("payment_method") or "OTHER").upper()
        mix[method] = mix.get(method, 0.0) + float(p.get("amount") or 0)

    card_rows = [
        {"label": f"Revenue · {label}", "value": inr(revenue), "emphasis": True},
        {"label": "Completed bills", "value": str(bills)},
        {"label": "Average bill", "value": inr(aov)},
    ]
    for method, amt in sorted(mix.items(), key=lambda kv: kv[1], reverse=True):
        card_rows.append({"label": f"Paid via {method.title()}", "value": inr(amt)})

    return {
        "period": label,
        "revenue": round(revenue, 2),
        "completed_bills": bills,
        "average_bill_value": round(aov, 2),
        "payment_mix": {k: round(v, 2) for k, v in mix.items()},
        "ui_card": {"title": f"Financial summary · {label}", "rows": card_rows},
    }
