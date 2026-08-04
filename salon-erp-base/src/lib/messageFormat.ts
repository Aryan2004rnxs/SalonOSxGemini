/**
 * Formatters for WhatsApp template variables, staff-app side.
 *
 * ============================================================================
 * WHY THIS DUPLICATES services/whatsapp-bridge/utils/messageFormat.js
 * ============================================================================
 * It is the same logic in two runtimes that cannot import from each other: this is a browser
 * ESM bundle, that is a CommonJS Node service, and there is no shared package. The alternative
 * — each caller formatting inline — is what produced `₹1250` in one place and `₹1,250` in
 * another, and templates where a variable could arrive empty.
 *
 * If you change a rule here, change it there. The exported names match deliberately so the
 * pairing is obvious to whoever reads one of them next.
 *
 * ============================================================================
 * THE RULES THESE ENFORCE
 * ============================================================================
 *   • A variable may NEVER be empty. WhatsApp renders one as a blank line, which reads as a
 *     broken message, and Meta may reject the send outright — surfacing as an opaque provider
 *     error rather than "variable 4 was blank".
 *   • Variables are truncated to 100 chars by the bridge's sanitizer, so a long service list
 *     must be shortened on a word boundary here rather than chopped mid-word there.
 *   • Templates have no conditionals. Any variation has to be pre-composed into a variable.
 *
 * See WHATSAPP_MESSAGE_DESIGN.md §7.3.
 */

/** Indian digit grouping: 1234567 → '12,34,567'. Never includes ₹ — templates carry the symbol. */
export function inr(amount: number | string | null | undefined): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

/**
 * "Haircut, Beard Trim +3 more" — a service list that survives the 100-char cap.
 *
 * Breaks on a whole name and reports the remainder: plain truncation gives "Haircut, Beard Tri",
 * which reads as a bug to the customer holding the phone.
 */
export function serviceSummary(
  names: (string | { name?: string })[] | null | undefined,
  budget = 70
): string {
  const clean = (names ?? [])
    .map((n) => (typeof n === 'string' ? n : (n?.name ?? '')))
    .map((n) => n.trim())
    .filter(Boolean);

  if (clean.length === 0) return 'Salon service';

  const out: string[] = [];
  let len = 0;
  for (const n of clean) {
    if (len + n.length + 2 > budget) break;
    out.push(n);
    len += n.length + 2;
  }

  // The first name alone busts the budget: keep it hard-truncated rather than naming nothing.
  if (out.length === 0) {
    const first = clean[0]!.slice(0, budget);
    const rest = clean.length - 1;
    return rest > 0 ? `${first} +${rest} more` : first;
  }

  const rest = clean.length - out.length;
  return rest > 0 ? `${out.join(', ')} +${rest} more` : out.join(', ');
}

/**
 * "Subtotal ₹1,200 · Saved ₹200" or "Subtotal ₹1,200".
 *
 * The discount stays in the message body rather than only on the linked bill page: it is the
 * most satisfying line on an Indian salon bill, and a customer who never taps the button should
 * still see what they saved.
 */
export function billLine(subtotal: number, discount: number): string {
  const sub = Number(subtotal) || 0;
  const disc = Number(discount) || 0;
  return disc > 0 ? `Subtotal ₹${inr(sub)} · Saved ₹${inr(disc)}` : `Subtotal ₹${inr(sub)}`;
}

/**
 * Noon UTC for a 'YYYY-MM-DD'.
 *
 * Far enough from either midnight that no timezone offset can shift which day it names — the
 * same discipline lib/dates.ts uses, and the reason a booking never prints as the day before.
 */
function atNoonUtc(dateStr: string): Date | null {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(Date.UTC(y, m - 1, d, 12));
}

/** 'Saturday, 16 August 2026' — the full form, for a confirmation where it reassures. */
export function longDate(dateStr: string): string {
  const dt = atNoonUtc(dateStr);
  if (!dt) return 'Your appointment date';
  return dt.toLocaleDateString('en-IN', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
}

/** '16 August 2026' — for a bill, where the weekday is noise. */
export function mediumDate(dateStr: string): string {
  const dt = atNoonUtc(dateStr);
  if (!dt) return 'Bill date';
  return dt.toLocaleDateString('en-IN', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
}

/** 'Sat, 16 Aug' — compact, for the "earlier time" line in a reschedule notice. */
export function shortDate(dateStr: string): string {
  const dt = atNoonUtc(dateStr);
  if (!dt) return '';
  return dt.toLocaleDateString('en-IN', {
    weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
  });
}

/** '4:00 PM' from 'HH:MM:SS'. Pure string parsing — no Date, so no timezone to get wrong. */
export function clockTime(timeStr: string): string {
  const parts = String(timeStr).split(':');
  const h = Number(parts[0]);
  if (!Number.isFinite(h)) return 'Your appointment time';
  const min = (parts[1] ?? '00').padStart(2, '0');
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${min} ${suffix}`;
}

/**
 * 'Sat, 16 Aug, 4:00 PM' — one string for the OLD slot in a reschedule notice.
 *
 * Both times are mandatory in T2: a message carrying only the new time leaves the customer
 * unsure whether they misread the original, and some will turn up at the old slot anyway.
 */
export function slotLabel(dateStr: string, timeStr: string): string {
  const d = shortDate(dateStr);
  const t = clockTime(timeStr);
  return d ? `${d}, ${t}` : t;
}

/**
 * A customer's given name, for "Booked for {{2}}".
 *
 * First name only, and 'you' when there is none — never empty. That line earns its place in
 * India specifically: one number often serves a whole family, so naming the person is the
 * difference between a useful message and a confusing one.
 */
export function firstName(fullName: string | null | undefined): string {
  const first = String(fullName ?? '').trim().split(/\s+/)[0];
  return first || 'you';
}

/**
 * '+91 94227 67020', or 'the salon' when none is on file.
 *
 * "To change anything, call ." is worse than not naming a number, so the fallback keeps the
 * sentence grammatical.
 */
export function contactNumber(phone: string | null | undefined): string {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (!digits) return 'the salon';
  const local = digits.length > 10 ? digits.slice(-10) : digits;
  if (local.length !== 10) return 'the salon';
  return `+91 ${local.slice(0, 5)} ${local.slice(5)}`;
}

/**
 * T5's `{{6}}` — the payment status, as the APPROVED template renders it.
 *
 * The submitted T5 body is `💰 Total: ₹{{5}} ({{6}})` with the sample value `Paid via UPI`, so
 * this returns the whole phrase rather than the bare method: "(UPI)" reads like a label,
 * "(Paid via UPI)" reads like a statement, and the latter is what Meta approved.
 *
 * Must stay in step with services/whatsapp-bridge/utils/messageFormat.js.
 */
export function paymentLabel(
  payments: { method?: string; payment_method?: string }[] | null | undefined
): string {
  const rows = (payments ?? []).filter(Boolean);

  // No payment rows: money was taken but not itemised. "Paid" is the honest minimum — never
  // empty, and never a method we cannot evidence.
  if (rows.length === 0) return 'Paid';
  if (rows.length > 1) return 'Paid in parts';

  const method = String(rows[0]!.method ?? rows[0]!.payment_method ?? '').toUpperCase();
  const labels: Record<string, string> = {
    CASH: 'Paid in cash',
    UPI: 'Paid via UPI',
    CARD: 'Paid by card',
    WALLET: 'Paid from wallet',
  };
  return labels[method] ?? 'Paid';
}

/**
 * Last-resort guard applied to every variable before dispatch.
 *
 * A visible dash is an imperfection the customer can ignore; a rejected send is invisible and
 * they get nothing at all.
 */
export function nonEmpty(value: unknown, fallback = '-'): string {
  const s = String(value ?? '').trim();
  return s.length > 0 ? s : fallback;
}
