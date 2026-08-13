/**
 * Timezone-safe date helpers for the staff app.
 *
 * ============================================================================
 * THE BUG THESE EXIST TO PREVENT
 * ============================================================================
 * This app was doing, in a dozen places:
 *
 *     new Date().toISOString().split('T')[0]
 *
 * `toISOString()` converts to UTC. In IST (UTC+5:30) any local time before 05:30
 * rolls back to the PREVIOUS day. For a salon still open at 00:30 — normal in
 * India — that meant:
 *
 *   • the Bookings timeline loaded yesterday's appointments and called it "Today"
 *   • the auto-follow timer fought the user, snapping the view back every 30s
 *   • customers.last_visit_date was stamped a day early
 *   • the Dashboard's "booked today" badge counted the wrong day
 *
 * The booking portal already solved this (booking-portal/src/lib/dates.ts) and
 * documents the same failure. This is the staff-side port, so both halves of the
 * product agree on what day it is.
 *
 * The rule: dates travel as plain 'YYYY-MM-DD' strings, formatted from LOCAL
 * calendar parts. A string has no timezone to get wrong.
 * ============================================================================
 */

/** Format a Date as 'YYYY-MM-DD' from its LOCAL parts. Never toISOString(). */
export function toDateString(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Today, as the device's calendar sees it. The replacement for `todayIso()`. */
export function todayString(): string {
  return toDateString(new Date());
}

/**
 * Add days to a 'YYYY-MM-DD'. Pure UTC arithmetic on the parsed parts, so no
 * local-timezone shift can creep in during the addition itself.
 */
export function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = Date.UTC(y!, m! - 1, d!) + days * 86_400_000;
  const dt = new Date(t);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/** Today plus `days`, as 'YYYY-MM-DD'. */
export function todayPlus(days: number): string {
  return addDays(todayString(), days);
}

/** Current wall-clock time as 'HH:MM:SS', for comparing against a TIME column. */
export function nowTimeString(): string {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

/**
 * Labels for a 'YYYY-MM-DD' with no timezone involved.
 *
 * Built at noon UTC deliberately: far enough from either midnight that no
 * timezone offset can shift which day it lands on, which is the same trick the
 * portal uses.
 */
export function dateLabel(dateStr: string): string {
  const today = todayString();
  if (dateStr === today) return 'Today';
  if (dateStr === addDays(today, 1)) return 'Tomorrow';
  if (dateStr === addDays(today, -1)) return 'Yesterday';
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!, 12));
  return dt.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/** Short label for a date strip — "Mon 4". */
export function shortDateLabel(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!, 12));
  return dt.toLocaleDateString('en-US', {
    weekday: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/** Long label for a booking detail line — "Monday, Aug 4". */
export function longDateLabel(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!, 12));
  return dt.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/** Compact label used in WhatsApp copy — "Mon, Aug 4". */
export function messageDateLabel(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!, 12));
  return dt.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * A date split into the two pieces a headline needs — { weekday: 'Tue', dayMonth: '16 Sep' }.
 *
 * Exists because one screen sets the weekday and the date at different sizes: the rebooking
 * suggestion card makes the date the largest thing in the sheet and the weekday a small label
 * above it, so a single pre-joined string like messageDateLabel's "Tue, Sep 16" cannot be used.
 *
 * Lives here rather than in that component so the noon-UTC construction stays in the one file
 * that explains why it matters. Splitting a formatted string in the component would work today
 * and break the first time a locale puts the weekday last.
 */
export function dateHeadlineParts(dateStr: string): { weekday: string; dayMonth: string } {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!, 12));
  return {
    weekday: dt.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
    dayMonth: dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }),
  };
}

/** 'HH:MM:SS' or 'HH:MM' → '2:30 PM'. Pure string parsing, no Date built. */
export function formatTimeLabel(timeStr: string): string {
  const parts = timeStr.split(':');
  const h = Number(parts[0] ?? 0);
  const min = parts[1] ?? '00';
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${min} ${suffix}`;
}

/**
 * Add minutes to an 'HH:MM:SS', clamped to the same day.
 *
 * Clamped rather than wrapped on purpose: appointment_date and start_time are
 * separate columns, so a wrapped time would silently land the end BEFORE the
 * start on the same date rather than on the next one.
 */
export function addMinutesToTime(timeStr: string, minutes: number): string {
  const parts = timeStr.split(':').map(Number);
  const total = (parts[0] ?? 0) * 60 + (parts[1] ?? 0) + minutes;
  const clamped = Math.min(total, 23 * 60 + 59);
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  const ss = String(parts[2] ?? 0).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/** Local Date for a 'YYYY-MM-DD' + 'HH:MM:SS' pair — for comparing against now. */
export function toLocalDateTime(dateStr: string, timeStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = timeStr.split(':').map(Number);
  return new Date(y!, m! - 1, d!, t[0] ?? 0, t[1] ?? 0, t[2] ?? 0);
}
