/**
 * Timezone-safe date helpers.
 *
 * ============================================================================
 * THE BUG THESE EXIST TO PREVENT
 * ============================================================================
 * The old booking page did this:
 *
 *     selectedDate.toISOString().split('T')[0]
 *
 * `toISOString()` converts to UTC. In IST (UTC+5:30), any local time before
 * 05:30 rolls back to the PREVIOUS day. So a customer booking at 01:00 IST got
 * their appointment written to yesterday's date — and the availability query
 * fetched the wrong day's slots too.
 *
 * Every function here formats from LOCAL calendar parts instead, and dates are
 * passed around as plain 'YYYY-MM-DD' strings rather than Date objects. A string
 * has no timezone to get wrong.
 *
 * The database applies the same discipline: migration 003 reads
 * `salon_profiles.timezone` and does `NOW() AT TIME ZONE tz` rather than
 * trusting the server's clock (Supabase runs UTC).
 * ============================================================================
 */

/** Format a Date as 'YYYY-MM-DD' using its LOCAL parts. Never toISOString(). */
export function toDateString(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Today's date in a given IANA timezone, as 'YYYY-MM-DD'. */
export function todayInTimezone(timeZone: string): string {
  // en-CA gives ISO-like YYYY-MM-DD ordering.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

/** Add days to a 'YYYY-MM-DD' string. Pure string/UTC arithmetic — no local drift. */
export function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  // Date.UTC avoids any local-timezone shift during the arithmetic.
  const t = Date.UTC(y!, m! - 1, d!) + days * 86_400_000;
  const dt = new Date(t);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/** Build the next N bookable dates starting from `startDate` inclusive. */
export function dateRange(startDate: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => addDays(startDate, i));
}

/** Day-of-week / day-of-month labels for a 'YYYY-MM-DD', with no timezone involved. */
export function dateLabels(dateStr: string): { weekday: string; dayOfMonth: string; month: string } {
  const [y, m, d] = dateStr.split('-').map(Number);
  // Noon UTC: far enough from either midnight that no timezone can shift the date.
  const dt = new Date(Date.UTC(y!, m! - 1, d!, 12));
  return {
    weekday: dt.toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'UTC' }),
    dayOfMonth: String(d),
    month: dt.toLocaleDateString('en-IN', { month: 'short', timeZone: 'UTC' }),
  };
}

/** Human date, e.g. "Sat, 2 Aug". */
export function formatDateLong(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!, 12));
  return dt.toLocaleDateString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

/** 'HH:MM:SS' or 'HH:MM' → '2:30 pm'. Pure string parsing, no Date construction. */
export function formatTime(timeStr: string): string {
  const parts = timeStr.split(':');
  const h = Number(parts[0] ?? 0);
  const min = parts[1] ?? '00';
  const suffix = h >= 12 ? 'pm' : 'am';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${min} ${suffix}`;
}

/** Is `dateStr` today in the salon's timezone? */
export function isToday(dateStr: string, timeZone: string): boolean {
  return dateStr === todayInTimezone(timeZone);
}

/** Strict 'YYYY-MM-DD' validation, including real-calendar checks (rejects 2026-02-30). */
export function isValidDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (m! < 1 || m! > 12 || d! < 1 || d! > 31) return false;
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return (
    dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d
  );
}

/** 'HH:MM:SS' validation, as accepted by Postgres TIME. */
export function isValidTimeString(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value);
}
