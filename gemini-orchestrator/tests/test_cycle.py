"""Pay-cycle proration — the AI-side mirror of migration 039's SQL and salary.ts.

Reference: salon-erp-base/docs/migrations/039_salary_rule_intervals_and_cycles.sql;
salon-erp-base/src/lib/salary.ts's prorateFlatBasePaise/splitByCalendarMonth.

Every fixture here was verified live against the real database this session (a rolled-back
transaction, never committed) and against salary.ts's own dev self-check — so these numbers are
not just internally consistent, they are the same numbers SQL and TypeScript both produce for
the identical inputs. A disagreement here is a fourth implementation drifting from the other
three, exactly what migration 039's header warns about.

Run: python -m pytest gemini-orchestrator/tests/test_cycle.py -q
"""
from __future__ import annotations

import sys
from datetime import date
from decimal import Decimal
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services.compute.cycle import (  # noqa: E402
    prorate_flat_base,
    split_by_calendar_month,
)
from app.services.compute.money import ComputeError  # noqa: E402


def test_none_returns_the_amount_unchanged():
    """The only behaviour that existed before migration 039, and what every pre-existing rule
    was backfilled to — must be a no-op regardless of how long the period is."""
    assert prorate_flat_base(Decimal(6000), date(2026, 8, 1), date(2026, 8, 15), "NONE", None) == Decimal("6000.00")
    assert prorate_flat_base(Decimal(6000), date(2026, 1, 1), date(2026, 12, 31), "NONE", None) == Decimal("6000.00")


def test_fixed_days_exact_half_cycle():
    """Migration 039's own verification #2, and the same fixture salary.ts's self-check
    asserts: a ₹6,000 base on a 30-day cycle, computed over an exact 15-day segment, must come
    out to exactly half."""
    result = prorate_flat_base(Decimal(6000), date(2026, 8, 1), date(2026, 8, 15), "FIXED_DAYS", 30)
    assert result == Decimal("3000.00")


def test_fixed_days_requires_a_positive_cycle_length():
    with pytest.raises(ComputeError):
        prorate_flat_base(Decimal(6000), date(2026, 8, 1), date(2026, 8, 15), "FIXED_DAYS", None)
    with pytest.raises(ComputeError):
        prorate_flat_base(Decimal(6000), date(2026, 8, 1), date(2026, 8, 15), "FIXED_DAYS", 0)


def test_calendar_month_split_across_a_boundary():
    """20 Jul to 10 Aug is 12/31 of July plus 10/31 of August — not "20 days of a 31-day
    month". Migration 039's own verification #3, and the same fixture salary.ts's self-check
    asserts: round(6000×12/31, 2) + round(6000×10/31, 2) = 4258.06."""
    result = prorate_flat_base(Decimal(6000), date(2026, 7, 20), date(2026, 8, 10), "CALENDAR_MONTH", None)
    assert result == Decimal("4258.06")


def test_calendar_month_within_one_month_is_the_full_piece():
    """A segment that never crosses a boundary is one piece whose days equal the month's days
    — the ratio is 1, so this must reproduce the unprorated amount exactly."""
    result = prorate_flat_base(Decimal(6000), date(2026, 8, 1), date(2026, 8, 31), "CALENDAR_MONTH", None)
    assert result == Decimal("6000.00")


def test_split_by_calendar_month_pieces():
    pieces = split_by_calendar_month(date(2026, 7, 20), date(2026, 8, 10))
    assert len(pieces) == 2
    assert pieces[0].piece_from == date(2026, 7, 20)
    assert pieces[0].piece_to == date(2026, 7, 31)
    assert pieces[0].month_days == 31
    assert pieces[1].piece_from == date(2026, 8, 1)
    assert pieces[1].piece_to == date(2026, 8, 10)
    assert pieces[1].month_days == 31


def test_split_by_calendar_month_single_month():
    pieces = split_by_calendar_month(date(2026, 8, 1), date(2026, 8, 15))
    assert len(pieces) == 1
    assert pieces[0].month_days == 31


def test_unsupported_cycle_type_is_a_typed_error():
    with pytest.raises(ComputeError):
        prorate_flat_base(Decimal(6000), date(2026, 8, 1), date(2026, 8, 15), "WEEKLY", None)


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))
