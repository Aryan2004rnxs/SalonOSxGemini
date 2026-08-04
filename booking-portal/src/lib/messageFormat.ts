/**
 * Formatters for WhatsApp template variables, portal side.
 *
 * ============================================================================
 * WHY THIS EXISTS AS A THIRD COPY
 * ============================================================================
 * The same rules already live in two other places:
 *
 *   services/whatsapp-bridge/utils/messageFormat.js   (CommonJS, Node)
 *   salon-erp-base/src/lib/messageFormat.ts           (ESM, browser bundle)
 *
 * Three runtimes, no shared package, no build step that could link them. The honest options
 * were a third copy or inline logic at each call site — and inline is what produced the
 * problem this file closes: `sendConfirmation` had three multi-line IIFEs doing first-name,
 * service-summary and phone formatting inside a `templateVariables` array, which made the one
 * thing that MUST be read at a glance (variable order) unreadable.
 *
 * If you change a rule in one, change it in all three. The exported names match deliberately.
 *
 * ============================================================================
 * THE RULES
 * ============================================================================
 *   • A variable may NEVER be empty. WhatsApp renders one as a blank line and Meta may reject
 *     the send outright, surfacing as an opaque provider error rather than "variable 5 was
 *     blank". Every function returns non-empty content for every input, including null.
 *   • Variables are truncated to 100 chars by the bridge's sanitizer, so a long service list
 *     is shortened on a word boundary HERE rather than chopped mid-word THERE.
 *   • Templates have no conditionals, so any variation is pre-composed into a variable.
 *
 * See WHATSAPP_MESSAGE_DESIGN.md §7.3.
 */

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

  const first = clean[0];
  if (!first) return 'Salon service';

  const out: string[] = [];
  let len = 0;
  for (const n of clean) {
    if (len + n.length + 2 > budget) break;
    out.push(n);
    len += n.length + 2;
  }

  // The first name alone busts the budget: keep it hard-truncated rather than returning only
  // "+4 more" and naming nothing at all.
  if (out.length === 0) {
    const rest = clean.length - 1;
    const head = first.slice(0, budget);
    return rest > 0 ? `${head} +${rest} more` : head;
  }

  const rest = clean.length - out.length;
  return rest > 0 ? `${out.join(', ')} +${rest} more` : out.join(', ');
}

/**
 * A customer's given name, for T1's "Booked for {{2}}".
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
 * Last-resort guard applied to every variable before dispatch.
 *
 * A visible dash is an imperfection the customer can ignore; a rejected send is invisible and
 * they get nothing at all.
 */
export function nonEmpty(value: unknown, fallback = '-'): string {
  const s = String(value ?? '').trim();
  return s.length > 0 ? s : fallback;
}
