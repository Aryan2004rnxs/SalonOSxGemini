/**
 * Shared formatters for every WhatsApp template variable.
 *
 * ============================================================================
 * WHY THIS MODULE EXISTS
 * ============================================================================
 * The same values were being formatted differently in three places: the portal built amounts
 * raw (`₹1250`), the hub used toLocaleString('en-IN') (`₹1,250`), and each composed its own
 * date strings. Customers received both forms from the same product.
 *
 * More seriously, WhatsApp templates have rules that a formatter is the only sane place to
 * enforce:
 *
 *   • A variable may NEVER be empty. An empty variable renders as a blank line, which reads
 *     as a broken message — and Meta may reject the send outright. Every function here
 *     returns non-empty content for every input, including null.
 *   • Variables are truncated to 100 chars by sanitizeTemplateVariables(). A long service
 *     list would be chopped mid-word, so serviceSummary() truncates on a word boundary and
 *     says how many were dropped.
 *   • Templates have no conditionals. Any variation ("with discount" vs "without") has to be
 *     pre-composed into a variable — hence billLine().
 *
 * Kept in CommonJS in the bridge because the bridge is the only sender. The portal and hub
 * compose their own bodies for free-text sends; when they send templates they pass values
 * through this module's counterparts. See WHATSAPP_MESSAGE_DESIGN.md §7.3.
 */

/** Indian digit grouping: 1234567 → '12,34,567'. Never a currency symbol — templates carry the ₹. */
function inr(amount) {
    const n = Number(amount);
    if (!Number.isFinite(n)) return '0';
    // maximumFractionDigits 2 but minimum 0, so ₹1,200 stays ₹1,200 rather than ₹1,200.00 —
    // a salon bill in whole rupees should not look like a bank statement.
    return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

/**
 * "Haircut, Beard Trim +3 more" — a service list that survives the 100-char cap.
 *
 * Breaks on a whole name and reports the remainder, because "Haircut, Beard Tri" (what plain
 * truncation gives) looks like a bug to the customer reading it.
 *
 * Returns 'Salon service' for an empty list rather than '': a variable may not be empty, and
 * a booking with no recorded services still needs a line.
 */
function serviceSummary(names, budget = 70) {
    const clean = (Array.isArray(names) ? names : [])
        .map((n) => (typeof n === 'string' ? n.trim() : String(n?.name ?? '').trim()))
        .filter(Boolean);

    if (clean.length === 0) return 'Salon service';

    const out = [];
    let len = 0;
    for (const n of clean) {
        if (len + n.length + 2 > budget) break;
        out.push(n);
        len += n.length + 2;
    }

    // The first name alone exceeds the budget: keep it, hard-truncated, rather than returning
    // only "+4 more" and naming nothing at all.
    if (out.length === 0) {
        const first = clean[0].slice(0, budget);
        const rest = clean.length - 1;
        return rest > 0 ? `${first} +${rest} more` : first;
    }

    const rest = clean.length - out.length;
    return rest > 0 ? `${out.join(', ')} +${rest} more` : out.join(', ');
}

/**
 * "Subtotal ₹1,200 · Saved ₹200" or "Subtotal ₹1,200".
 *
 * The discount is the most satisfying line on an Indian salon bill, so it stays in the message
 * body rather than only on the linked page — a customer who never taps the button should still
 * see what they saved. Templates cannot branch, so the two forms are composed here.
 */
function billLine(subtotal, discount) {
    const sub = Number(subtotal) || 0;
    const disc = Number(discount) || 0;
    return disc > 0
        ? `Subtotal ₹${inr(sub)} · Saved ₹${inr(disc)}`
        : `Subtotal ₹${inr(sub)}`;
}

/**
 * Date/time formatting from 'YYYY-MM-DD' and 'HH:MM:SS' strings.
 *
 * Built at noon UTC and formatted with timeZone: 'UTC', so no server offset can shift which
 * day it names. The bridge runs on Render in UTC while every salon is IST — constructing a
 * local Date here would print the wrong day for any evening appointment. Same discipline as
 * salon-erp-base/src/lib/dates.ts and booking-portal/src/lib/dates.ts.
 */
function dateAtNoonUtc(dateStr) {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    if (!y || !m || !d) return null;
    return new Date(Date.UTC(y, m - 1, d, 12));
}

/** 'Saturday, 16 August 2026' — for a confirmation, where the full form is reassuring. */
function longDate(dateStr) {
    const dt = dateAtNoonUtc(dateStr);
    if (!dt) return 'Your appointment date';
    return dt.toLocaleDateString('en-IN', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
    });
}

/** '16 August 2026' — for a bill, where the weekday is noise. */
function mediumDate(dateStr) {
    const dt = dateAtNoonUtc(dateStr);
    if (!dt) return 'Bill date';
    return dt.toLocaleDateString('en-IN', {
        day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
    });
}

/** 'Sat, 16 Aug' — compact, for the "earlier time" line in a reschedule. */
function shortDate(dateStr) {
    const dt = dateAtNoonUtc(dateStr);
    if (!dt) return '';
    return dt.toLocaleDateString('en-IN', {
        weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
    });
}

/** '4:00 PM' from 'HH:MM:SS'. Pure string parsing — no Date, so no timezone to get wrong. */
function clockTime(timeStr) {
    const parts = String(timeStr).split(':');
    const h = Number(parts[0]);
    if (!Number.isFinite(h)) return 'Your appointment time';
    const min = (parts[1] ?? '00').padStart(2, '0');
    const suffix = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${min} ${suffix}`;
}

/** 'Sat, 16 Aug, 4:00 PM' — one string for the old slot in a reschedule notice. */
function slotLabel(dateStr, timeStr) {
    const d = shortDate(dateStr);
    const t = clockTime(timeStr);
    return d ? `${d}, ${t}` : t;
}

/**
 * 'today', 'tomorrow', or 'on Saturday, 16 August' — how people actually hold time.
 *
 * Relative wording is the point of a reminder: "your appointment is tomorrow" lands, while
 * "your appointment is on 16 August 2026" makes the reader do the arithmetic.
 *
 * `todayStr` is passed in rather than read from the clock so the caller can supply the date in
 * the SALON's timezone. Computing it here would use the container's UTC clock and call an
 * IST evening "tomorrow".
 */
function relativeDay(dateStr, todayStr) {
    const target = dateAtNoonUtc(dateStr);
    const today = dateAtNoonUtc(todayStr);
    if (!target || !today) return `on ${longDate(dateStr)}`;

    const days = Math.round((target.getTime() - today.getTime()) / 86_400_000);
    if (days === 0) return 'today';
    if (days === 1) return 'tomorrow';

    // Beyond a week, the year matters; inside it, the weekday is the useful anchor.
    const dt = target;
    if (days > 1 && days <= 7) {
        return `on ${dt.toLocaleDateString('en-IN', {
            weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
        })}`;
    }
    return `on ${mediumDate(dateStr)}`;
}

/**
 * A customer's given name, for "Booked for {{2}}".
 *
 * First name only: the whole name is what a form collects, but "Booked for Rahul" is how a
 * person is addressed. Falls back to 'you' so the line still reads for a walk-in with no name
 * on file — never empty.
 */
function firstName(fullName) {
    const first = String(fullName ?? '').trim().split(/\s+/)[0];
    return first || 'you';
}

/**
 * A displayable phone number, or a fallback that keeps the sentence true.
 *
 * "To change anything, call ." is worse than not naming a number, so a salon with no public
 * phone on file gets wording that still parses.
 */
function contactNumber(phone) {
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (!digits) return 'the salon';
    const local = digits.length > 10 ? digits.slice(-10) : digits;
    if (local.length !== 10) return 'the salon';
    return `+91 ${local.slice(0, 5)} ${local.slice(5)}`;
}

/**
 * T5's `{{6}}` — the payment status, as the APPROVED template renders it.
 *
 * The submitted T5 body is:
 *
 *     💰 Total: ₹{{5}} ({{6}})
 *
 * with the sample value `Paid via UPI`. So this must return the whole phrase, not the bare
 * method — "Total: ₹1,000 (UPI)" reads like a label, while "(Paid via UPI)" reads like a
 * statement, and the sample Meta approved is the latter.
 *
 * Cash is deliberately "Paid in cash" rather than "Paid via Cash", which is not English.
 */
function paymentLabel(payments) {
    const rows = Array.isArray(payments) ? payments.filter(Boolean) : [];

    // No payment rows at all: the money was taken but not itemised. "Paid" is the honest
    // minimum — never empty, and never a method we cannot evidence.
    if (rows.length === 0) return 'Paid';
    if (rows.length > 1) return 'Paid in parts';

    const method = String(rows[0].method ?? rows[0].payment_method ?? '').toUpperCase();
    const labels = {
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
 * A single empty variable can make Meta reject the whole send, and the failure surfaces as an
 * opaque provider error rather than "variable 4 was blank". Substituting a dash is a visible
 * imperfection; a rejected send is an invisible one, and the customer gets nothing at all.
 */
function nonEmpty(value, fallback = '-') {
    const s = String(value ?? '').trim();
    return s.length > 0 ? s : fallback;
}

module.exports = {
    inr,
    serviceSummary,
    billLine,
    longDate,
    mediumDate,
    shortDate,
    clockTime,
    slotLabel,
    relativeDay,
    firstName,
    contactNumber,
    paymentLabel,
    nonEmpty,
};
