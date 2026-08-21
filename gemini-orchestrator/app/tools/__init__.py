"""Salon tools exposed to the agent. Each is RLS-scoped via the caller's JWT."""
from .attendance import get_attendance_summary, get_late_mark_report, get_live_attendance_status
from .catalog import get_catalog_pricing
from .customers import get_customer_insights
from .financial import get_financial_summary
from .imagegen import generate_or_edit_image
from .memory import forget_preference, manage_memory, recall_preferences, remember_preference
from .salary import get_my_salary
from .services import get_service_analytics, get_staff_service_breakdown
from .stylist import get_stylist_metrics
from .team_salary import get_staff_salary

# ── The router's whole world ─────────────────────────────────────────────────────────────────
#
# TEN entries, down from thirteen. Function-calling accuracy falls as this list grows, and the
# failure it produces is not an error — it is a confident answer to a different question. That is
# literally how this work started: an owner asked "what is Rahul's salary this month" and the model
# picked get_stylist_metrics, which reports attributed revenue and dressed a dead commission
# column up as "₹0".
#
# Two removals, neither of them a lost capability:
#
#   calculate_commissions — was "team payout at a flat ₹/service". Its default path summed
#     invoice_line_items.commission_earned, which is 0.00 on every line ever written, so it
#     returned a table of zeros; and its flat-rate path is now a strict subset of
#     get_staff_salary's rules_override, which also handles a base and a percentage and shows the
#     derivation. Kept importable (live.py still declares it for voice) but off the router.
#
#   remember/recall/forget_preference — three slots for one concept. Folded into manage_memory,
#     which takes an action. The individual functions remain for the tests that cover the write
#     guard directly.
#
# ORDER MATTERS. get_my_salary sits ahead of get_staff_salary so "my pay" resolves to the
# self-scoped tool, and both sit ahead of the team reporting tools so a PAY question never lands
# on a REVENUE tool again.
ALL_TOOLS = [
    get_financial_summary,
    get_my_salary,
    get_staff_salary,
    get_live_attendance_status,
    get_attendance_summary,
    get_late_mark_report,
    get_stylist_metrics,
    get_service_analytics,
    get_staff_service_breakdown,
    get_customer_insights,
    get_catalog_pricing,
    manage_memory,
    generate_or_edit_image,
]

__all__ = [
    "ALL_TOOLS",
    "get_financial_summary",
    "get_my_salary",
    "get_staff_salary",
    "get_live_attendance_status",
    "get_attendance_summary",
    "get_late_mark_report",
    "get_stylist_metrics",
    "get_service_analytics",
    "get_staff_service_breakdown",
    "get_customer_insights",
    "get_catalog_pricing",
    "manage_memory",
    "generate_or_edit_image",

    # Not on the router. Retained for live.py's voice allowlist and for direct testing.
    "calculate_commissions",
    "remember_preference",
    "recall_preferences",
    "forget_preference",
]


def __getattr__(name: str):
    """Lazy re-export of calculate_commissions.

    tools/commission.py is only reachable through live.py's voice bridge now, so importing it
    eagerly here would keep a module on the router's import path that the router does not use.
    """
    if name == "calculate_commissions":
        from .commission import calculate_commissions

        return calculate_commissions
    raise AttributeError(name)
