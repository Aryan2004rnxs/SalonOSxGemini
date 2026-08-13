"""Pay-cycle proration for flat_base — the AI-side mirror of migration 039's SQL.

Reference: salon-erp-base/docs/migrations/039_salary_rule_intervals_and_cycles.sql
(`prorate_flat_base`, `split_by_calendar_month`); salon-erp-base/src/lib/salary.ts
(`prorateFlatBasePaise`, `splitByCalendarMonth`).

Migration 039 gave a salary rule an optional pay cycle — NONE (pay flat_base in full regardless
of how long the requested period is, the only behaviour that existed before 039, and what every
pre-existing rule was backfilled to), CALENDAR_MONTH, or FIXED_DAYS — because a flat_base amount
is meaningless without knowing how long a period it's meant to cover. This module is the THIRD
independent implementation of that exact formula (SQL, TypeScript, now this), and it is
deliberately verified against the same fixtures as the other two rather than trusting that
"looks the same" means "is the same": a fourth implementation quietly disagreeing with the other
three is exactly the failure class migration 039 exists to close.

Only flat_base is affected. per_item/percent_of_value already derive purely from recorded
invoice lines inside the exact requested period, so there is nothing to prorate — commission is
never prorated, not in SQL, not in the owner's preview, and not here.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta
from decimal import Decimal
from typing import Optional

from .money import ComputeError, round_money, to_decimal

PAY_CYCLE_TYPES = ("NONE", "CALENDAR_MONTH", "FIXED_DAYS")


@dataclass(frozen=True)
class MonthPiece:
    piece_from: date
    piece_to: date
    month_days: int


def split_by_calendar_month(period_from: date, period_to: date) -> list[MonthPiece]:
    """A date range split at every calendar-month boundary it crosses, each piece carrying its
    own month's day count — a segment spanning 20 Jul to 10 Aug is 12/31 of July plus 10/31 of
    August, not "20 days of a 31-day month". Mirrors `split_by_calendar_month()` (migration 039)
    and `salary.ts`'s `splitByCalendarMonth()` exactly.
    """
    if period_to < period_from:
        raise ComputeError(f"period_to ({period_to}) is before period_from ({period_from})")

    pieces: list[MonthPiece] = []
    year, month = period_from.year, period_from.month
    while (year, month) <= (period_to.year, period_to.month):
        month_start = date(year, month, 1)
        next_month = date(year + (month // 12), (month % 12) + 1, 1)
        month_end = next_month - timedelta(days=1)
        pieces.append(MonthPiece(
            piece_from=max(month_start, period_from),
            piece_to=min(month_end, period_to),
            month_days=(month_end - month_start).days + 1,
        ))
        year, month = next_month.year, next_month.month
    return pieces


def prorate_flat_base(
    amount: Decimal,
    period_from: date,
    period_to: date,
    pay_cycle_type: Optional[str],
    pay_cycle_days: Optional[int],
) -> Decimal:
    """A flat_base amount, prorated to how much of one pay cycle `[period_from, period_to]`
    actually covers.

    Mirrors `prorate_flat_base()` (migration 039) exactly, including its rounding: each
    calendar-month piece is rounded to the paisa before summing — the same "round each step, sum
    the rounded steps" discipline this package's `commission_calc.py` already uses everywhere
    else. `NONE` (or an absent cycle) returns the amount unchanged — byte-identical to every
    salary rule's behaviour before migration 039 existed.
    """
    amount = to_decimal(amount)
    kind = pay_cycle_type or "NONE"

    if kind == "NONE":
        return round_money(amount)

    if kind == "FIXED_DAYS":
        if not pay_cycle_days or pay_cycle_days <= 0:
            raise ComputeError(
                f"FIXED_DAYS pay cycle needs a positive pay_cycle_days, got {pay_cycle_days!r}"
            )
        days = (period_to - period_from).days + 1
        return round_money(amount * Decimal(days) / Decimal(pay_cycle_days))

    if kind == "CALENDAR_MONTH":
        total = Decimal(0)
        for piece in split_by_calendar_month(period_from, period_to):
            piece_days = (piece.piece_to - piece.piece_from).days + 1
            total += round_money(amount * Decimal(piece_days) / Decimal(piece.month_days))
        return total

    raise ComputeError(f"Unsupported pay cycle type {kind!r}. Supported: {PAY_CYCLE_TYPES}")
