"""Feature 7 — Catalog & Pricing facts (the salon's service/product menu).

Reads `catalog_items`, RLS-scoped to the caller's org ("Strict Org Isolation via
JWT" — readable by every role). Answers "what's our facial price?", "list our
services", "what's the margin on hair color?".

Notes:
- default_price / cost_price / default_commission_percent are DECIMAL; cost_price
  may be NULL (margin then unknown, reported as such — never guessed).
- `query` does a case-insensitive name filter so a single item can be looked up
  without listing the whole menu.
"""
from __future__ import annotations

from google.adk.tools import ToolContext

from ..supa import client_from_state
from ._util import inr

_MAX_CARD_ROWS = 12
_QUERY_LIMIT = 500


def get_catalog_pricing(kind: str, query: str, tool_context: ToolContext) -> dict:
    """The salon's service/product menu with prices (and margin if cost is set).

    Use this for factual price/menu questions — NOT for sales figures (use
    get_service_analytics for what actually sold). RLS-scoped to the caller's org.

    Args:
        kind: "service", "product", or "all". Use "service" for haircut/facial
            etc., "product" for retail goods, "all" if unsure.
        query: Case-insensitive name filter (e.g. "facial", "color"). Empty
            string = the whole menu of the chosen kind.
    """
    client = client_from_state(tool_context.state)
    k = (kind or "all").strip().lower()

    q = (
        client.table("catalog_items")
        .select(
            "name, type, default_price, cost_price, duration_minutes, "
            "default_commission_percent, is_active"
        )
        .eq("is_active", True)
    )
    if k == "service":
        q = q.eq("type", "SERVICE")
    elif k == "product":
        q = q.eq("type", "PRODUCT")

    term = (query or "").strip()
    if term:
        # PostgREST ilike; % wildcards for a contains-match. Commas/parens in the
        # term would break the filter grammar, so strip them defensively.
        safe = term.replace("%", "").replace(",", " ").replace("(", " ").replace(")", " ").strip()
        if safe:
            q = q.ilike("name", f"%{safe}%")

    res = q.order("name", desc=False).limit(_QUERY_LIMIT).execute()
    rows = res.data or []

    items = []
    for r in rows:
        price = float(r.get("default_price") or 0)
        cost = r.get("cost_price")
        cost_val = float(cost) if cost is not None else None
        margin = round(price - cost_val, 2) if cost_val is not None else None
        margin_pct = (
            round((price - cost_val) / price * 100, 1)
            if (cost_val is not None and price > 0)
            else None
        )
        items.append(
            {
                "name": (r.get("name") or "Unnamed").strip(),
                "type": r.get("type"),
                "price": round(price, 2),
                "cost_price": cost_val,
                "margin": margin,
                "margin_percent": margin_pct,
                "duration_minutes": r.get("duration_minutes"),
                "commission_percent": float(r.get("default_commission_percent") or 0),
            }
        )

    if term and items:
        title = f"Pricing · “{term}”"
    elif k == "service":
        title = "Service menu"
    elif k == "product":
        title = "Product list"
    else:
        title = "Catalog"

    if items:
        card_rows = [{"label": it["name"], "value": inr(it["price"])} for it in items[:_MAX_CARD_ROWS]]
        if len(items) > _MAX_CARD_ROWS:
            card_rows.append(
                {"label": f"+{len(items) - _MAX_CARD_ROWS} more", "value": "", "emphasis": True}
            )
    else:
        card_rows = [{"label": f"No matching {k if k != 'all' else 'catalog'} items", "value": term or "—"}]

    return {
        "kind": k,
        "query": term,
        "count": len(items),
        "items": items,
        "ui_card": {"title": title, "rows": card_rows},
    }
