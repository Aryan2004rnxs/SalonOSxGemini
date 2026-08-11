"""Salon tools exposed to the agent. Each is RLS-scoped via the caller's JWT."""
from .catalog import get_catalog_pricing
from .commission import calculate_commissions
from .customers import get_customer_insights
from .financial import get_financial_summary
from .imagegen import generate_or_edit_image
from .memory import forget_preference, recall_preferences, remember_preference
from .salary import get_my_salary
from .services import get_service_analytics, get_staff_service_breakdown
from .stylist import get_stylist_metrics

# Phase 1 toolset + Phase A image generation/editing (Owner/Manager only, gated in-tool)
# + get_my_salary, the first tool written for a STAFF caller rather than an owner.
#
# get_my_salary is listed FIRST among the money tools deliberately. The three that follow it
# report on the whole team and are Owner/Manager-gated in their own bodies; ordering the
# self-scoped one ahead of them nudges the router toward it for "my pay" phrasings, so a
# stylist's question resolves to an answer rather than to a refusal it then has to explain.
ALL_TOOLS = [
    get_financial_summary,
    get_my_salary,
    get_stylist_metrics,
    calculate_commissions,
    get_service_analytics,
    get_staff_service_breakdown,
    get_customer_insights,
    get_catalog_pricing,
    remember_preference,
    recall_preferences,
    forget_preference,
    generate_or_edit_image,
]

__all__ = [
    "ALL_TOOLS",
    "get_financial_summary",
    "get_my_salary",
    "get_stylist_metrics",
    "calculate_commissions",
    "get_service_analytics",
    "get_staff_service_breakdown",
    "get_customer_insights",
    "get_catalog_pricing",
    "remember_preference",
    "recall_preferences",
    "forget_preference",
    "generate_or_edit_image",
]
