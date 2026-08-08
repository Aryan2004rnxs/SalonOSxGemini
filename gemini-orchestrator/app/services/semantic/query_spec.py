"""QuerySpec — the typed shape the analyst emits instead of SQL.

Reference: docs/architecture/07-analyst-agent.md §3, DECISIONS.md D-004.

D-004 is explicit that this is the one place an owner request was pushed back
on ("give the AI direct read-only DB access"): a model writing its own SQL
will eventually omit `status = 'COMPLETED'` and report cancelled invoices as
revenue, with correct-looking arithmetic and no error. This module is the
compiler's *input contract* — every filter key, every metric, every group_by
dimension is drawn from a closed, per-entity allowlist, so an unknown key is
a typed `SpecError` rather than a silently ignored (and therefore wrong)
filter.

This module does no I/O and knows nothing about asyncpg. `compiler.py` is the
only thing that turns a QuerySpec into SQL; keeping the two apart is what
lets query_spec's validation be tested without a database (doc 07 §9.2).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from typing import Literal, Optional

Entity = Literal["invoices", "line_items", "customers", "appointments", "catalog_items"]
Metric = Literal["count", "revenue", "avg_ticket", "distinct_customers", "quantity"]
GroupBy = Literal["service", "staff", "day", "week", "month", "category", "payment_method"]

# doc 07 §3: hard limit. Results exceeding it come back TRUNCATED with the
# real count, so the model can never quietly answer from a partial set.
MAX_LIMIT = 500
DEFAULT_LIMIT = 500


class SpecError(Exception):
    """Raised when a QuerySpec references something outside its contract.

    Never caught and silently downgraded — an unknown filter key must fail
    loudly (doc 07 §3: "unknown key -> typed error, never silently ignored").
    """


# ---------------------------------------------------------------------------
# Per-entity filter allowlist
#
# Each entry maps a filter key the analyst may pass to the *column* the
# compiler binds it against. Restricting to an explicit allowlist (rather
# than accepting any column name) is what makes "no filter combination
# produces unparameterised SQL" a checkable property (doc 07 §9.2) instead
# of a hope.
# ---------------------------------------------------------------------------

_FILTER_ALLOWLIST: dict[Entity, dict[str, str]] = {
    "invoices": {
        "branch_id": "branch_id",
        "customer_id": "customer_id",
        "payment_method": "payment_method",  # via invoice_payments join, see compiler
    },
    "line_items": {
        "staff_user_id": "staff_user_id",
        "catalog_item_id": "catalog_item_id",
        "service_name_contains": "item_name",  # ILIKE, never string-interpolated
        "branch_id": "branch_id",  # via invoices join
    },
    "customers": {
        "branch_id": "branch_id",  # via invoices attribution join (D-050), never customers.branch_id (R2)
    },
    "appointments": {
        "branch_id": "branch_id",
        "status": "status",
    },
    "catalog_items": {
        "type": "type",
        "category": "category",
        "is_active": "is_active",
    },
}

# Metrics that are meaningless, or dangerous to compute, on an entity. Kept
# as an allowlist rather than a denylist for the same reason as filters: a
# new metric added to the Literal above must be wired here explicitly before
# it can run against any entity, rather than silently working everywhere.
_METRIC_ALLOWLIST: dict[Entity, set[Metric]] = {
    "invoices": {"count", "revenue", "avg_ticket", "distinct_customers"},
    "line_items": {"count", "revenue", "quantity", "distinct_customers"},
    "customers": {"count"},
    "appointments": {"count"},
    "catalog_items": {"count"},
}

# group_by dimensions each entity actually has a column (or a one-hop join)
# for. "service"/"category" only make sense off line_items or catalog_items;
# "payment_method" only off invoices (via invoice_payments).
_GROUP_BY_ALLOWLIST: dict[Entity, set[GroupBy]] = {
    "invoices": {"day", "week", "month", "payment_method"},
    "line_items": {"service", "staff", "day", "week", "month", "category"},
    "customers": {"day", "week", "month"},
    "appointments": {"day", "week", "month"},
    "catalog_items": {"category"},
}

# Metrics for which the compiler MUST apply status = 'COMPLETED' (doc 07 §3,
# invariant I1). Not something the caller can pass or omit — see compiler.py.
REVENUE_METRICS: set[Metric] = {"revenue", "avg_ticket"}


@dataclass(frozen=True)
class Period:
    """A resolved date window. Exactly one of (from_/to) or `named` is set at
    construction; `plan.py` is the only place a raw "this_month" string from
    the model is turned into one of these, via `org_timezone` (doc 07 §3:
    "period resolved through org_timezone, never naked CURRENT_DATE")."""

    from_date: date
    to_date: date
    label: str  # owner-facing, e.g. "2 - 15 August 2026" — always stated (07 §5 rule 3)

    def __post_init__(self) -> None:
        if self.from_date > self.to_date:
            raise SpecError(f"Period.from_date ({self.from_date}) is after to_date ({self.to_date})")


@dataclass(frozen=True)
class QuerySpec:
    """The model's ONLY way to ask for data. Validated at construction, not
    at compile time — a bad spec must fail before it ever reaches SQL."""

    entity: Entity
    metrics: list[Metric]
    period: Period
    group_by: list[GroupBy] = field(default_factory=list)
    filters: dict[str, object] = field(default_factory=dict)
    limit: int = DEFAULT_LIMIT

    def __post_init__(self) -> None:
        if self.entity not in _FILTER_ALLOWLIST:
            raise SpecError(f"Unknown entity: {self.entity!r}")
        if not self.metrics:
            raise SpecError("QuerySpec.metrics must not be empty")

        allowed_metrics = _METRIC_ALLOWLIST[self.entity]
        for m in self.metrics:
            if m not in allowed_metrics:
                raise SpecError(f"Metric {m!r} is not valid for entity {self.entity!r} (allowed: {sorted(allowed_metrics)})")

        allowed_groups = _GROUP_BY_ALLOWLIST[self.entity]
        for g in self.group_by:
            if g not in allowed_groups:
                raise SpecError(f"group_by {g!r} is not valid for entity {self.entity!r} (allowed: {sorted(allowed_groups)})")

        allowed_filters = _FILTER_ALLOWLIST[self.entity]
        for key in self.filters:
            if key not in allowed_filters:
                raise SpecError(
                    f"Unknown filter key {key!r} for entity {self.entity!r} "
                    f"(allowed: {sorted(allowed_filters)}). Refusing rather than "
                    "silently ignoring it — a dropped filter is a wrong answer "
                    "that looks right (doc 07 §3)."
                )

        if not (1 <= self.limit <= MAX_LIMIT):
            raise SpecError(f"limit must be between 1 and {MAX_LIMIT}, got {self.limit}")

    def filter_column(self, key: str) -> str:
        """The real column a filter key binds to. Only ever called by the
        compiler, after `key` has already passed __post_init__'s allowlist
        check — so a call here with an unknown key is the compiler's bug,
        not a possible user input, and is allowed to raise KeyError."""
        return _FILTER_ALLOWLIST[self.entity][key]


@dataclass(frozen=True)
class QueryResult:
    """What `compiler.compile_and_run` returns. `truncated` is set instead of
    silently returning a partial set (doc 07 §3)."""

    rows: list[dict]
    truncated: bool
    total_matching: Optional[int]  # only computed when truncated; None otherwise
    sql: str  # for F6 debugging (doc 07 §3: "every compiled query is logged")
    params: list
