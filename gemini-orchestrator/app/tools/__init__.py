"""Salon tools exposed to the agent. Each is RLS-scoped via the caller's JWT."""
from .commission import calculate_commissions
from .financial import get_financial_summary
from .stylist import get_stylist_metrics

# Phase 1 toolset. Phase 2 adds marketing/Imagen, callback and festival tools,
# plus a ScheduleTool once the appointments table exists.
ALL_TOOLS = [get_financial_summary, get_stylist_metrics, calculate_commissions]

__all__ = ["ALL_TOOLS", "get_financial_summary", "get_stylist_metrics", "calculate_commissions"]
