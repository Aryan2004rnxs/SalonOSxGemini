"""Audience scope — org-wide vs branch-only customer selection.

Reference: docs/architecture/DECISIONS.md D-050,
           docs/architecture/09-data-contracts.md §8,
           docs/architecture/08-opportunity-finder.md §5

A filter and nothing more. It answers one question: *of this org's customers, which
ones may THIS branch contact this week?* It does not rank, score, suppress for
consent, or touch the contact budget — those are S1 and S2 and they stay there.

Two things live here:

  * `AudienceScope`  — the org-level switch (`BRANCH_ONLY` default | `ORG_WIDE`)
  * `attribute_branches` / `filter_to_branch` — the derivation and the filter

WHY A SWITCH AT ALL
-------------------
A single-branch salon and a two-branch chain want different behaviour, and neither
is wrong. One branch: attribution is a no-op, and `ORG_WIDE` costs nothing. Two
branches: `BRANCH_ONLY` is the only defensible default, because a customer who has
gone to Kothrud for a year should not get a "we miss you" from Baner — and should
certainly not get two.

The switch is ORG-level, not branch-level, on purpose. If branch A said `ORG_WIDE`
and branch B said `BRANCH_ONLY`, A would target B's customers while B did not
reciprocate: a one-way raid, from two settings that each look reasonable alone.
Whether branches share an audience is a property of how the business is run, so it
is one decision made once by the owner.

WHY NOT `customers.branch_id`
-----------------------------
It is a first-seen-at stamp, nullable, never updated. See the header of
`queries/branch_attribution.sql` for the three reasons in full.

NOT A SECURITY BOUNDARY
-----------------------
`customers` RLS is org-scoped (`salonos_rls.sql:351-355`), so an OWNER can already
read every customer in their org. This module changes who gets MESSAGED, not who
can be READ. Tenant isolation is `org_id` + RLS and is untouched.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from pathlib import Path

_SQL_DIR = Path(__file__).parent / "queries"
_ATTRIBUTION_SQL = (_SQL_DIR / "branch_attribution.sql").read_text(encoding="utf-8")


class AudienceScope(str, Enum):
    """Who a branch's campaigns may reach. Stored on `ai.salon_rulebook`.

    `BRANCH_ONLY` is the default because it is the safe direction of error: a
    customer who is not contacted is a missed opportunity, while a customer
    contacted by the wrong branch of the same salon is an experience the owner
    hears about.
    """

    BRANCH_ONLY = "BRANCH_ONLY"
    ORG_WIDE = "ORG_WIDE"


DEFAULT_SCOPE = AudienceScope.BRANCH_ONLY

# Recorded on the candidate, surfaced in the funnel. Not an error.
NO_ATTRIBUTION = "NO_BRANCH_ATTRIBUTION"
OTHER_BRANCH = "OTHER_BRANCH_CUSTOMER"


@dataclass(frozen=True)
class BranchAttribution:
    """Where a customer was last actually served."""

    customer_id: str
    attributed_branch_id: str
    visits_at_branch: int
    last_seen_at_branch: object  # datetime; typed loosely to avoid a tz import here


async def attribute_branches(conn, org_id: str) -> dict[str, BranchAttribution]:
    """Map customer_id → the branch of their most recent COMPLETED invoice.

    One query for the whole org, not one per customer: a per-customer lookup over
    ~300 customers is 300 round trips inside a stage that has a latency budget.

    Customers with no COMPLETED invoice are **absent from the result**, not mapped
    to a fallback. The caller suppresses them with `NO_BRANCH_ATTRIBUTION`.
    Defaulting them to the scanning branch would hand every never-billed customer
    to whichever branch happened to scan first — which is the exact bug this
    module exists to prevent, reintroduced as a convenience.
    """
    rows = await conn.fetch(_ATTRIBUTION_SQL, org_id)
    return {
        str(r["customer_id"]): BranchAttribution(
            customer_id=str(r["customer_id"]),
            attributed_branch_id=str(r["attributed_branch_id"]),
            visits_at_branch=r["visits_at_branch"],
            last_seen_at_branch=r["last_seen_at_branch"],
        )
        for r in rows
    }


def filter_to_branch(
    customer_ids: list[str],
    attribution: dict[str, BranchAttribution],
    *,
    branch_id: str,
    scope: AudienceScope,
) -> tuple[list[str], dict[str, str]]:
    """Split candidates into (kept, {dropped_customer_id: reason_code}).

    Pure, so every branch of it is unit-testable without a database — which is the
    point of separating the derivation (async, SQL) from the decision (sync, here).

    Under `ORG_WIDE` nothing is dropped, **including customers with no
    attribution**: the owner has said the branches share an audience, so "we don't
    know where they were served" is not a reason to skip them.

    Order is preserved. The caller has already ranked; a filter must not reshuffle.
    """
    if scope is AudienceScope.ORG_WIDE:
        return list(customer_ids), {}

    kept: list[str] = []
    dropped: dict[str, str] = {}
    for cid in customer_ids:
        attr = attribution.get(cid)
        if attr is None:
            dropped[cid] = NO_ATTRIBUTION
        elif attr.attributed_branch_id != branch_id:
            dropped[cid] = OTHER_BRANCH
        else:
            kept.append(cid)
    return kept, dropped
