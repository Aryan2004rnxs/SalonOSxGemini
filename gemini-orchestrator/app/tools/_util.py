"""Shared helpers for the salon tools: date ranges (IST) and ₹ formatting."""
from __future__ import annotations

from datetime import datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

IST = ZoneInfo("Asia/Kolkata")


def period_range(period: str) -> tuple[str, str, str]:
    """Map a period keyword to (start_utc_iso, end_utc_iso, human_label).

    Ranges are computed in salon-local time (IST) then converted to UTC for the
    timestamptz comparisons Supabase stores.
    """
    now = datetime.now(IST)
    start_today = datetime.combine(now.date(), time.min, tzinfo=IST)
    end = now
    p = (period or "today").lower().strip()

    if p in ("today", "day", ""):
        start, label = start_today, "Today"
    elif p == "yesterday":
        start, end, label = start_today - timedelta(days=1), start_today, "Yesterday"
    elif p in ("week", "this_week"):
        start, label = start_today - timedelta(days=now.weekday()), "This week"
    elif p in ("month", "this_month"):
        start, label = start_today.replace(day=1), "This month"
    elif p in ("last_7_days", "7d", "last7"):
        start, label = start_today - timedelta(days=7), "Last 7 days"
    elif p in ("last_30_days", "30d", "last30"):
        start, label = start_today - timedelta(days=30), "Last 30 days"
    else:
        start, label = start_today, "Today"

    return start.astimezone(timezone.utc).isoformat(), end.astimezone(timezone.utc).isoformat(), label


def today_ist() -> datetime:
    """Current moment in salon-local time (IST)."""
    return datetime.now(IST)


def ist_date_iso(offset_days: int = 0) -> str:
    """Today's IST calendar date (optionally shifted) as 'YYYY-MM-DD'.

    Used to compare against Postgres DATE columns (last_visit_date,
    next_callback_date), which store a bare date with no timezone.
    """
    return (datetime.now(IST).date() + timedelta(days=offset_days)).isoformat()


def month_start_utc_iso() -> str:
    """Start of the current IST month as a UTC ISO timestamp.

    Used to compare against timestamptz columns (e.g. customers.created_at).
    """
    now = datetime.now(IST)
    start = datetime(now.year, now.month, 1, tzinfo=IST)
    return start.astimezone(timezone.utc).isoformat()


def month_range(month: str) -> tuple[str, str, str]:
    """Map "YYYY-MM" (or empty=current) to (start_utc_iso, next_month_utc_iso, label)."""
    now = datetime.now(IST)
    year, mon = now.year, now.month
    if month:
        try:
            parts = month.split("-")
            year, mon = int(parts[0]), int(parts[1])
        except (ValueError, IndexError):
            year, mon = now.year, now.month

    start = datetime(year, mon, 1, tzinfo=IST)
    # First day of the following month (handles December rollover).
    nxt = datetime(year + (mon // 12), (mon % 12) + 1, 1, tzinfo=IST)
    return start.astimezone(timezone.utc).isoformat(), nxt.astimezone(timezone.utc).isoformat(), start.strftime("%B %Y")


def inr(amount: float) -> str:
    """Format a number as Indian rupees with lakh/crore digit grouping (₹1,23,456)."""
    n = int(round(amount or 0))
    sign = "-" if n < 0 else ""
    s = str(abs(n))
    if len(s) > 3:
        head, tail = s[:-3], s[-3:]
        groups = []
        while len(head) > 2:
            groups.insert(0, head[-2:])
            head = head[:-2]
        groups.insert(0, head)
        s = ",".join(groups) + "," + tail
    return f"₹{sign}{s}"
