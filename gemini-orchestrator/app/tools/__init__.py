"""Salon tools exposed to the agent. Each is RLS-scoped via the caller's JWT."""
from .catalog import get_catalog_pricing
from .commission import calculate_commissions
from .customers import get_customer_insights
from .financial import get_financial_summary
from .memory import forget_preference, recall_preferences, remember_preference
from .services import get_service_analytics, get_staff_service_breakdown
from .stylist import get_stylist_metrics

# Phase 1 toolset. Phase 2 adds marketing/Imagen, callback and festival tools,
# plus a ScheduleTool once the appointments table exists.
ALL_TOOLS = [
    get_financial_summary,
    get_stylist_metrics,
    calculate_commissions,
    get_service_analytics,
    get_staff_service_breakdown,
    get_customer_insights,
    get_catalog_pricing,
    remember_preference,
    recall_preferences,
    forget_preference,
]

__all__ = [
    "ALL_TOOLS",
    "get_financial_summary",
    "get_stylist_metrics",
    "calculate_commissions",
    "get_service_analytics",
    "get_staff_service_breakdown",
    "get_customer_insights",
    "get_catalog_pricing",
    "remember_preference",
    "recall_preferences",
    "forget_preference",
]
