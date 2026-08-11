"""The compiler — QuerySpec -> parameterised SQL. The model never writes SQL (D-004).

Reference: docs/architecture/07-analyst-agent.md §3.

Split deliberately into two halves:

  compile_spec()      pure, sync, no I/O. spec + a resolved IANA tz name in,
                       (sql_text, params) out. Testable with no database --
                       doc 07 §9.2/§9.3 ask for "no filter combination
                       produces unparameterised SQL" and "COMPLETED
                       enforcement, assert on generated SQL text" as
                       properties, and a property you can't check without a
                       live Postgres isn't a property you can check on every
                       prompt change.
  compile_and_run()   async. Resolves the branch's timezone via
                       public.org_timezone() (never naked CURRENT_DATE --
                       00-principles.md R5), then calls compile_spec() and
                       executes.

Column names embedded via f-string below are NEVER the model's text -- they
come only from query_spec.py's fixed per-entity dictionaries, which this
module's SpecError guard trusts because QuerySpec.__post_init__ already
rejected anything not in them. Every VALUE (the customer's input, a filter's
right-hand side, period bounds) goes through `_Params.add()` and reaches
Postgres as a bind parameter, never as text spliced into the query.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, time, timedelta, timezone
from typing import Any, Callable
from zoneinfo import ZoneInfo

from .query_spec import REVENUE_METRICS, Entity, GroupBy, Period, QueryResult, QuerySpec, SpecError


@dataclass
class _Params:
    """Accumulates bind values, handing back the `$n` placeholder for each."""

    values: list[Any] = field(default_factory=list)
    _tz_placeholder: str | None = field(default=None, init=False, repr=False)

    def add(self, value: Any) -> str:
        self.values.append(value)
        return f"${len(self.values)}"

    def tz_placeholder(self, tz_name: str) -> str:
        """Binds `tz_name` on first call only; every later call within the
        same compile returns the same placeholder. Lazy on purpose: a spec
        with no day/week/month grouping never touches AT TIME ZONE, and an
        eagerly-bound tz parameter that no SQL text ever references would
        leave a placeholder gap ($1 added, only $2.. used in the query)."""
        if self._tz_placeholder is None:
            self._tz_placeholder = self.add(tz_name)
        return self._tz_placeholder


def _period_bounds_utc(tz_name: str, period: Period) -> tuple[datetime, datetime]:
    """IST-calendar-date period -> [start, end) as UTC instants, for binding
    against a timestamptz column. `end` is exclusive (to_date + 1 day) so a
    single-day period still catches every row created up to 23:59:59.999 in
    the branch's own timezone, not the server's UTC clock (00-principles R5)."""
    tz = ZoneInfo(tz_name)
    start = datetime.combine(period.from_date, time.min, tzinfo=tz)
    end = datetime.combine(period.to_date + timedelta(days=1), time.min, tzinfo=tz)
    return start.astimezone(timezone.utc), end.astimezone(timezone.utc)


def _bucket_expr(column: str, group: GroupBy, tz_placeholder: str) -> str:
    """SQL for grouping a timestamptz column into day/week/month buckets, in
    the branch's own timezone (not the server's UTC). `unit` is drawn from a
    fixed 3-entry dict, never from model text, so the f-string below embeds
    no untrusted content."""
    unit = {"day": "day", "week": "week", "month": "month"}[group]
    return f"date_trunc('{unit}', {column} AT TIME ZONE {tz_placeholder})"


def _assemble(
    select_exprs: list[str],
    from_clause: str,
    joins: list[str],
    where: list[str],
    group_exprs: list[str],
    group_dims: list[str],
) -> str:
    """SELECT ... FROM ... [JOIN ...] [WHERE ...] [GROUP BY ... ORDER BY ...],
    with no LIMIT -- callers append that themselves (compile_and_run needs the
    un-limited text twice: once with LIMIT for the page, once wrapped for the
    truncation count).

    Each group_by dimension is aliased `AS group_<dimension>` (e.g.
    `group_service`, `group_day`) so the row dicts compile_and_run returns
    have a STABLE, predictable key regardless of which raw column or
    date_trunc expression produced it -- `analyst_tool.py` (A5) reads these
    keys directly and must not guess whether a grouped column came back as
    `item_name` or `staff_user_id` or a bare `date_trunc(...)` alias.
    """
    aliased_group_exprs = [f"{expr} AS group_{dim}" for expr, dim in zip(group_exprs, group_dims)]
    columns = aliased_group_exprs + list(select_exprs)
    sql = f"SELECT {', '.join(columns)} FROM {from_clause}"
    if joins:
        sql += " " + " ".join(joins)
    if where:
        sql += " WHERE " + " AND ".join(where)
    if group_exprs:
        # Positional references (1, 2, ...) rather than repeating each bucket
        # expression -- keeps GROUP BY/ORDER BY in lock-step with SELECT
        # regardless of how many dimensions were requested.
        positions = ", ".join(str(i + 1) for i in range(len(group_exprs)))
        sql += f" GROUP BY {positions} ORDER BY {positions}"
    return sql


# ---------------------------------------------------------------------------
# Per-entity compilers. Each is pure: (QuerySpec, tz_name) -> (sql, params).
# One function per entity rather than one generic builder, matching doc 00's
# "push logic down, one concept one home" -- the join needed to reach
# COMPLETED, or to reach payment_method, differs enough per entity that a
# single generic builder would grow more branches than five small functions.
# ---------------------------------------------------------------------------


def _compile_invoices(spec: QuerySpec, tz_name: str) -> tuple[str, list[Any]]:
    p = _Params()
    start_utc, end_utc = _period_bounds_utc(tz_name, spec.period)
    where = [f"i.created_at >= {p.add(start_utc)}", f"i.created_at < {p.add(end_utc)}"]
    joins: list[str] = []

    # D-004 / invariant I1: the compiler applies this, never the caller.
    if REVENUE_METRICS & set(spec.metrics):
        where.append("i.status = 'COMPLETED'")

    needs_payment_join = "payment_method" in spec.filters or "payment_method" in spec.group_by
    if needs_payment_join:
        joins.append("JOIN public.invoice_payments ip ON ip.invoice_id = i.id")

    for key, value in spec.filters.items():
        column = spec.filter_column(key)
        if key == "payment_method":
            where.append(f"ip.{column} = {p.add(value)}")
        else:
            where.append(f"i.{column} = {p.add(value)}")

    select_exprs: list[str] = []
    for m in spec.metrics:
        if m == "count":
            select_exprs.append("COUNT(*) AS count")
        elif m == "revenue":
            select_exprs.append("COALESCE(SUM(i.total_amount), 0) AS revenue")
        elif m == "avg_ticket":
            select_exprs.append("COALESCE(AVG(i.total_amount), 0) AS avg_ticket")
        elif m == "distinct_customers":
            select_exprs.append("COUNT(DISTINCT i.customer_id) AS distinct_customers")

    group_exprs = [
        "ip.payment_method" if g == "payment_method" else _bucket_expr("i.created_at", g, p.tz_placeholder(tz_name))
        for g in spec.group_by
    ]

    sql = _assemble(select_exprs, "public.invoices i", joins, where, group_exprs, list(spec.group_by))
    return sql, p.values


def _compile_line_items(spec: QuerySpec, tz_name: str) -> tuple[str, list[Any]]:
    p = _Params()
    start_utc, end_utc = _period_bounds_utc(tz_name, spec.period)
    where = [f"li.created_at >= {p.add(start_utc)}", f"li.created_at < {p.add(end_utc)}"]
    joins: list[str] = []

    metrics = set(spec.metrics)
    needs_invoice_join = bool(REVENUE_METRICS & metrics) or "distinct_customers" in metrics or "branch_id" in spec.filters
    if needs_invoice_join:
        joins.append("JOIN public.invoices inv ON inv.id = li.invoice_id")
        if REVENUE_METRICS & metrics:
            where.append("inv.status = 'COMPLETED'")

    if "category" in spec.group_by:
        joins.append("LEFT JOIN public.catalog_items ci ON ci.id = li.catalog_item_id")

    for key, value in spec.filters.items():
        column = spec.filter_column(key)
        if key == "branch_id":
            where.append(f"inv.{column} = {p.add(value)}")
        elif key == "service_name_contains":
            # ILIKE wildcard is baked into the bound VALUE, not the SQL text --
            # still a parameter, still not string-interpolated.
            where.append(f"li.{column} ILIKE {p.add(f'%{value}%')}")
        else:
            where.append(f"li.{column} = {p.add(value)}")

    select_exprs: list[str] = []
    for m in spec.metrics:
        if m == "count":
            select_exprs.append("COUNT(*) AS count")
        elif m == "revenue":
            select_exprs.append(
                "COALESCE(SUM(li.quantity * li.unit_price - li.line_discount_amount), 0) AS revenue"
            )
        elif m == "quantity":
            select_exprs.append("COALESCE(SUM(li.quantity), 0) AS quantity")
        elif m == "distinct_customers":
            select_exprs.append("COUNT(DISTINCT inv.customer_id) AS distinct_customers")

    group_exprs = []
    for g in spec.group_by:
        if g == "service":
            group_exprs.append("li.item_name")
        elif g == "staff":
            group_exprs.append("li.staff_user_id")
        elif g == "category":
            group_exprs.append("ci.category")
        else:
            group_exprs.append(_bucket_expr("li.created_at", g, p.tz_placeholder(tz_name)))

    sql = _assemble(select_exprs, "public.invoice_line_items li", joins, where, group_exprs, list(spec.group_by))
    return sql, p.values


def _compile_customers(spec: QuerySpec, tz_name: str) -> tuple[str, list[Any]]:
    p = _Params()
    start_utc, end_utc = _period_bounds_utc(tz_name, spec.period)
    where = [f"c.created_at >= {p.add(start_utc)}", f"c.created_at < {p.add(end_utc)}"]

    if "branch_id" in spec.filters:
        # NOT customers.branch_id (R2: it's a first-seen-at stamp, nullable,
        # never updated -- see data/audience.py's header). "Billed at this
        # branch at least once" via invoices is the honest derivation
        # available to a single ad-hoc query; the opportunity engine's
        # most-recent-branch attribution (data/audience.py) is a separate,
        # stricter concern for campaign targeting, not analyst Q&A.
        where.append(
            "EXISTS (SELECT 1 FROM public.invoices inv WHERE inv.customer_id = c.id "
            f"AND inv.status = 'COMPLETED' AND inv.branch_id = {p.add(spec.filters['branch_id'])})"
        )

    select_exprs = ["COUNT(*) AS count"]
    group_exprs = [_bucket_expr("c.created_at", g, p.tz_placeholder(tz_name)) for g in spec.group_by]

    sql = _assemble(select_exprs, "public.customers c", [], where, group_exprs, list(spec.group_by))
    return sql, p.values


def _compile_appointments(spec: QuerySpec, tz_name: str) -> tuple[str, list[Any]]:
    # appointment_date is a bare DATE (salonos_schema.sql:418) -- no timezone
    # conversion needed or wanted; comparing a DATE to a DATE is exact.
    p = _Params()
    where = [
        f"a.appointment_date >= {p.add(spec.period.from_date)}",
        f"a.appointment_date <= {p.add(spec.period.to_date)}",
    ]
    for key, value in spec.filters.items():
        column = spec.filter_column(key)
        where.append(f"a.{column} = {p.add(value)}")

    select_exprs = ["COUNT(*) AS count"]
    unit_by_group = {"day": "day", "week": "week", "month": "month"}
    group_exprs = [
        f"date_trunc('{unit_by_group[g]}', a.appointment_date::timestamp)" for g in spec.group_by
    ]

    sql = _assemble(select_exprs, "public.appointments a", [], where, group_exprs, list(spec.group_by))
    return sql, p.values


def _compile_catalog_items(spec: QuerySpec, tz_name: str) -> tuple[str, list[Any]]:
    p = _Params()
    start_utc, end_utc = _period_bounds_utc(tz_name, spec.period)
    where = [f"ci.created_at >= {p.add(start_utc)}", f"ci.created_at < {p.add(end_utc)}"]

    for key, value in spec.filters.items():
        column = spec.filter_column(key)
        where.append(f"ci.{column} = {p.add(value)}")

    select_exprs = ["COUNT(*) AS count"]
    group_exprs = [
        "ci.category" if g == "category" else _bucket_expr("ci.created_at", g, p.tz_placeholder(tz_name))
        for g in spec.group_by
    ]

    sql = _assemble(select_exprs, "public.catalog_items ci", [], where, group_exprs, list(spec.group_by))
    return sql, p.values


_ENTITY_COMPILERS: dict[Entity, Callable[[QuerySpec, str], tuple[str, list[Any]]]] = {
    "invoices": _compile_invoices,
    "line_items": _compile_line_items,
    "customers": _compile_customers,
    "appointments": _compile_appointments,
    "catalog_items": _compile_catalog_items,
}


def compile_spec(spec: QuerySpec, tz_name: str) -> tuple[str, list[Any]]:
    """Pure compile: QuerySpec + a resolved IANA timezone -> (sql, params).

    No LIMIT clause -- `compile_and_run` appends it, because the truncation
    count needs the un-limited text too. `spec.entity` is guaranteed to be a
    key here because QuerySpec.__post_init__ already validated it against
    the same allowlist query_spec.py defines.
    """
    return _ENTITY_COMPILERS[spec.entity](spec, tz_name)


async def compile_and_run(conn, ctx, spec: QuerySpec) -> QueryResult:
    """The only async half. Resolves the branch's timezone, compiles, runs.

    `conn` is a `db.gateway.TenantConnection`; `ctx` a `db.context.TenantContext`.
    Typed loosely (no import of app.db here) to keep this module's own unit
    tests free of a database — see test_semantic.py, which calls
    `compile_spec` directly with a literal tz string.
    """
    tz_name = await conn.fetchval(
        "SELECT public.org_timezone($1, $2)", ctx.org_id, ctx.branch_id
    )
    sql_no_limit, params = compile_spec(spec, tz_name)

    limit_ph = f"${len(params) + 1}"
    query = f"{sql_no_limit} LIMIT {limit_ph}"
    all_params = [*params, spec.limit + 1]  # +1 detects truncation without a second round trip

    records = await conn.fetch(query, *all_params)
    rows = [dict(r) for r in records]
    truncated = len(rows) > spec.limit
    total_matching = None
    if truncated:
        rows = rows[: spec.limit]
        total_matching = await conn.fetchval(f"SELECT COUNT(*) FROM ({sql_no_limit}) AS _sub", *params)

    return QueryResult(rows=rows, truncated=truncated, total_matching=total_matching, sql=query, params=all_params)
