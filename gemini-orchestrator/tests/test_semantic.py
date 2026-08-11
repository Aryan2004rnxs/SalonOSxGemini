"""A1 — the typed semantic layer: QuerySpec validation + compile_spec.

Reference: docs/architecture/07-analyst-agent.md §3, §9.

No database. `compile_spec` is pure (spec + a literal tz string -> sql text +
params), which is the whole point of splitting it from `compile_and_run` —
every property doc 07 §9 asks for ("no filter combination produces
unparameterised SQL", "COMPLETED enforcement, assert on generated SQL text")
is checkable on every prompt change, not just against a live Postgres.

Run: python -m pytest gemini-orchestrator/tests/test_semantic.py -q
"""
from __future__ import annotations

import sys
from datetime import date
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services.semantic.compiler import compile_spec  # noqa: E402
from app.services.semantic.query_spec import (  # noqa: E402
    MAX_LIMIT,
    Period,
    QuerySpec,
    SpecError,
)

TZ = "Asia/Kolkata"
PERIOD = Period(from_date=date(2026, 8, 1), to_date=date(2026, 8, 15), label="1-15 Aug 2026")


# ── Period ──────────────────────────────────────────────────────────────────


def test_period_rejects_inverted_range():
    with pytest.raises(SpecError):
        Period(from_date=date(2026, 8, 15), to_date=date(2026, 8, 1), label="bad")


# ── QuerySpec construction / allowlists ─────────────────────────────────────


def test_unknown_entity_rejected():
    with pytest.raises(SpecError):
        QuerySpec(entity="staff", metrics=["count"], period=PERIOD)  # type: ignore[arg-type]


def test_empty_metrics_rejected():
    with pytest.raises(SpecError):
        QuerySpec(entity="invoices", metrics=[], period=PERIOD)


def test_metric_not_valid_for_entity_rejected():
    """`quantity` is a line_items metric, not an invoices one."""
    with pytest.raises(SpecError):
        QuerySpec(entity="invoices", metrics=["quantity"], period=PERIOD)  # type: ignore[list-item]


def test_group_by_not_valid_for_entity_rejected():
    """`service`/`staff` groupings only make sense off line_items."""
    with pytest.raises(SpecError):
        QuerySpec(entity="invoices", metrics=["revenue"], period=PERIOD, group_by=["service"])  # type: ignore[list-item]


def test_unknown_filter_key_is_a_typed_error_not_a_silent_drop():
    """doc 07 §3: 'unknown key -> typed error, never silently ignored'."""
    with pytest.raises(SpecError, match="nonexistent_column"):
        QuerySpec(entity="invoices", metrics=["revenue"], period=PERIOD, filters={"nonexistent_column": "x"})


def test_limit_bounds_enforced():
    with pytest.raises(SpecError):
        QuerySpec(entity="invoices", metrics=["count"], period=PERIOD, limit=0)
    with pytest.raises(SpecError):
        QuerySpec(entity="invoices", metrics=["count"], period=PERIOD, limit=MAX_LIMIT + 1)
    # Boundary values are fine.
    QuerySpec(entity="invoices", metrics=["count"], period=PERIOD, limit=MAX_LIMIT)
    QuerySpec(entity="invoices", metrics=["count"], period=PERIOD, limit=1)


# ── Compiler safety (doc 07 §9.2) — every filter/metric/entity combination ──


ALL_SPECS = [
    QuerySpec(entity="invoices", metrics=["count", "revenue", "avg_ticket", "distinct_customers"], period=PERIOD),
    QuerySpec(entity="invoices", metrics=["revenue"], period=PERIOD, group_by=["day"]),
    QuerySpec(entity="invoices", metrics=["revenue"], period=PERIOD, group_by=["payment_method"], filters={"branch_id": "b1"}),
    QuerySpec(entity="invoices", metrics=["count"], period=PERIOD, filters={"customer_id": "c1", "payment_method": "UPI"}),
    QuerySpec(entity="line_items", metrics=["revenue", "quantity"], period=PERIOD, group_by=["service", "staff"]),
    QuerySpec(entity="line_items", metrics=["count"], period=PERIOD, group_by=["category"]),
    QuerySpec(entity="line_items", metrics=["quantity"], period=PERIOD, filters={"service_name_contains": "facial"}),
    QuerySpec(entity="line_items", metrics=["distinct_customers"], period=PERIOD, filters={"branch_id": "b1"}),
    QuerySpec(entity="customers", metrics=["count"], period=PERIOD, group_by=["month"]),
    QuerySpec(entity="customers", metrics=["count"], period=PERIOD, filters={"branch_id": "b1"}),
    QuerySpec(entity="appointments", metrics=["count"], period=PERIOD, filters={"status": "COMPLETED"}),
    QuerySpec(entity="catalog_items", metrics=["count"], period=PERIOD, group_by=["category"]),
]


@pytest.mark.parametrize("spec", ALL_SPECS, ids=lambda s: f"{s.entity}:{','.join(s.metrics)}")
def test_compile_never_embeds_a_bare_value(spec):
    """Fuzz across the allowlist: every filter/metric value must arrive as a
    bind parameter ($n), never spliced into the SQL text. We can't prove a
    negative for arbitrary text, but every VALUE used across these fixtures
    (branch ids, customer ids, 'UPI', 'facial', 'COMPLETED') must appear only
    in `params`, never in `sql`."""
    sql, params = compile_spec(spec, TZ)
    assert sql.strip().upper().startswith("SELECT")
    for key, value in spec.filters.items():
        if isinstance(value, str):
            assert value not in sql, f"filter value {value!r} for {key!r} leaked into SQL text"


@pytest.mark.parametrize("spec", ALL_SPECS, ids=lambda s: f"{s.entity}:{','.join(s.metrics)}")
def test_compile_produces_only_positional_placeholders(spec):
    """Every `$n` in the SQL text has a corresponding entry in params, and
    vice versa — a mismatch means a value was forgotten or double-counted."""
    sql, params = compile_spec(spec, TZ)
    import re

    placeholders = {int(m) for m in re.findall(r"\$(\d+)", sql)}
    assert placeholders == set(range(1, len(params) + 1)), (placeholders, len(params))


# ── COMPLETED enforcement (doc 07 §9.3) — assert on generated SQL text ─────


@pytest.mark.parametrize(
    "spec",
    [
        QuerySpec(entity="invoices", metrics=["revenue"], period=PERIOD),
        QuerySpec(entity="invoices", metrics=["avg_ticket"], period=PERIOD),
        QuerySpec(entity="invoices", metrics=["revenue", "count"], period=PERIOD),
        QuerySpec(entity="line_items", metrics=["revenue"], period=PERIOD),
    ],
)
def test_completed_filter_present_for_every_revenue_metric(spec):
    sql, _ = compile_spec(spec, TZ)
    assert "status = 'COMPLETED'" in sql


@pytest.mark.parametrize(
    "spec",
    [
        QuerySpec(entity="invoices", metrics=["count"], period=PERIOD),
        QuerySpec(entity="line_items", metrics=["quantity"], period=PERIOD),
    ],
)
def test_completed_filter_absent_when_no_revenue_metric_requested(spec):
    """Not a requirement doc 07 states explicitly, but the inverse of the
    positive assertion above: COMPLETED is metric-triggered, not blanket —
    a pure count of line items legitimately includes cancelled/draft rows if
    the caller asked for "how many line items", not "how much revenue"."""
    sql, _ = compile_spec(spec, TZ)
    assert "status = 'COMPLETED'" not in sql


def test_customers_branch_filter_never_touches_customers_dot_branch_id():
    """R2 / D-050: customers.branch_id is a first-seen-at cache, never the
    right column. The compiler must derive branch presence from invoices."""
    spec = QuerySpec(entity="customers", metrics=["count"], period=PERIOD, filters={"branch_id": "b1"})
    sql, _ = compile_spec(spec, TZ)
    assert "c.branch_id" not in sql
    assert "inv.branch_id" in sql
    assert "inv.status = 'COMPLETED'" in sql


def test_group_by_columns_get_a_stable_predictable_alias():
    """Row dicts must have a consistent key per dimension regardless of
    which raw column or date_trunc expression produced it — a caller reading
    QueryResult.rows should never have to guess between `item_name` and
    `staff_user_id` and a bare date_trunc column name."""
    spec = QuerySpec(entity="line_items", metrics=["revenue"], period=PERIOD, group_by=["service", "staff"])
    sql, _ = compile_spec(spec, TZ)
    assert "AS group_service" in sql
    assert "AS group_staff" in sql

    spec2 = QuerySpec(entity="invoices", metrics=["revenue"], period=PERIOD, group_by=["day"])
    sql2, _ = compile_spec(spec2, TZ)
    assert "AS group_day" in sql2


# ── Timezone (doc 07 §9.6) ──────────────────────────────────────────────────


def test_period_resolved_through_tz_not_naked_current_date():
    """A period for an IST branch must bind the tz name as a parameter and
    use it in the bucket expression — never a bare CURRENT_DATE (00-principles R5)."""
    spec = QuerySpec(entity="invoices", metrics=["revenue"], period=PERIOD, group_by=["day"])
    sql, params = compile_spec(spec, "Asia/Kolkata")
    assert "CURRENT_DATE" not in sql.upper()
    assert "AT TIME ZONE" in sql
    assert "Asia/Kolkata" in params


def test_different_tz_names_change_only_the_parameter_not_the_sql_shape():
    spec = QuerySpec(entity="invoices", metrics=["revenue"], period=PERIOD, group_by=["day"])
    sql_ist, params_ist = compile_spec(spec, "Asia/Kolkata")
    sql_utc, params_utc = compile_spec(spec, "UTC")
    assert sql_ist == sql_utc
    assert params_ist != params_utc


if __name__ == "__main__":  # allow running without pytest installed
    import traceback

    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn) and not hasattr(fn, "pytestmark"):
            try:
                fn()
                print(f"  [PASS] {name}")
            except Exception:  # noqa: BLE001
                failures += 1
                print(f"  [FAIL] {name}")
                traceback.print_exc()
    print(f"\n{'FAILED' if failures else 'OK'} — {failures} failure(s)")
    sys.exit(1 if failures else 0)
