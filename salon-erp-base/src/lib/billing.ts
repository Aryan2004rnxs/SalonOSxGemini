/**
 * Bill arithmetic, as pure functions.
 *
 * ── WHY THIS IS A COPY AND NOT AN EXTRACTION ──────────────────────────────────────────────
 *
 * The equivalent logic exists in NewWalkInPage.tsx as closures over that component's state
 * (`autoDiscountAmount` at :999, `buildPaymentRows` at :1104, the totals at :1020-1027). Pulling
 * them out would be the tidier change and it is the right eventual one — but that file is 3,444
 * lines and under concurrent edit, so touching it now to serve a new screen trades a small
 * duplication for a merge conflict in the busiest file in the product.
 *
 * The duplication is bounded on purpose: only the parts the Counter POS needs are here. The
 * offer/campaign discount logic is NOT copied, because Counter has no offers — so this file is
 * strictly simpler than its origin rather than a second copy of the same complexity.
 *
 * Wave 7 of the plan migrates NewWalkInPage onto these functions and deletes its copies.
 *
 * ── ROUNDING ──────────────────────────────────────────────────────────────────────────────
 *
 * Every money value is rounded to 2dp at each step, matching what the existing screen does
 * (`Math.round(x * 100) / 100`). The server recomputes all of it anyway — create_walkin_bill
 * derives subtotal and total from the lines it is given and refuses the bill if the payments
 * don't balance — so these functions exist to make the UI agree with the server, not to be
 * the authority.
 */

export type PaymentMethod = 'CASH' | 'UPI' | 'CARD' | 'WALLET';

/** A service on the bill. Mirrors NewWalkInPage's `SelectedService` shape so the two screens
 *  describe a line the same way. */
export interface BillLine {
  /** Row identity in the UI only — never sent to the server. */
  id: string;
  name: string;
  price: number;
  quantity: number;
  /** null for an ad-hoc service typed at the counter. */
  catalogItemId: string | null;
  /** Who performed it. Defaults to whoever is billing. */
  staffId: string;
  /** From catalog_items.default_commission_percent, for the preview only — the server
   *  recomputes it from the catalog so a tampered client cannot inflate a payout. */
  commissionPercent?: number;
}

export interface PaymentRow {
  payment_method: PaymentMethod;
  amount: number;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface BillTotals {
  subtotal: number;
  discount: number;
  total: number;
}

/**
 * Subtotal, discount and total for a set of lines.
 *
 * `discount` is clamped to the subtotal: a discount larger than the bill would otherwise
 * produce a negative total, and create_walkin_bill rejects that outright — better to show the
 * clamp in the UI than to have the charge fail at the last tap.
 */
export function computeTotals(lines: BillLine[], discountInput: number | string): BillTotals {
  const subtotal = round2(lines.reduce((sum, l) => sum + l.price * Math.max(1, l.quantity), 0));
  const requested = typeof discountInput === 'number' ? discountInput : parseFloat(discountInput) || 0;
  const discount = round2(Math.min(Math.max(requested, 0), subtotal));
  return { subtotal, discount, total: round2(Math.max(0, subtotal - discount)) };
}

/**
 * One payment row per method, or a single row for the whole total.
 *
 * Zero-amount rows are dropped — an unused split row would otherwise be stored as a ₹0 CASH
 * payment and show up in Finance's payment-method split as a cash transaction that never
 * happened.
 */
export function buildPaymentRows(
  total: number,
  method: PaymentMethod,
  split: { method: PaymentMethod; amount: number }[] | null
): PaymentRow[] {
  if (split && split.length > 0) {
    return split
      .filter(p => p.amount > 0)
      .map(p => ({ payment_method: p.method, amount: round2(p.amount) }));
  }
  return [{ payment_method: method, amount: round2(total) }];
}

/** Do the split rows add up to the bill? Compared in paise to sidestep float noise —
 *  0.1 + 0.2 !== 0.3 would otherwise make a correctly-split bill unchargeable. */
export function splitIsBalanced(split: { amount: number }[], total: number): boolean {
  const paid = split.reduce((s, p) => s + Math.round(p.amount * 100), 0);
  return paid === Math.round(total * 100);
}

export function splitTotal(split: { amount: number }[]): number {
  return round2(split.reduce((s, p) => s + p.amount, 0));
}

/**
 * What a line earns its stylist, from the catalog's percentage.
 *
 * PREVIEW ONLY. create_walkin_bill recomputes this server-side from catalog_items, because a
 * commission the client could set is a payout the client could inflate. The two use the same
 * formula — line net of its own discount, times the catalog percent, rounded half-up — so the
 * number shown at the counter is the number stored.
 *
 * Worth knowing: this returns 0 for every service in every existing salon, because
 * `default_commission_percent` has no UI yet and is 0.00 everywhere. That is a real gap, not a
 * bug here — and it is also why salary is computed from rules × recorded services rather than
 * from the stored commission column.
 */
export function computeLineCommission(line: BillLine): number {
  const percent = line.commissionPercent ?? 0;
  if (percent <= 0) return 0;
  const net = line.price * Math.max(1, line.quantity);
  return round2((net * percent) / 100);
}

/** The `p_lines` payload for create_walkin_bill (migration 029). */
export function buildLinePayload(lines: BillLine[], fallbackStaffId: string) {
  return lines.map(l => ({
    catalog_item_id: l.catalogItemId,
    item_name: l.name,
    staff_user_id: l.staffId || fallbackStaffId,
    unit_price: round2(l.price),
    quantity: Math.max(1, l.quantity),
    line_discount_amount: 0,
    // Deliberately omitted for catalog services so the server derives it. Sent only for ad-hoc
    // lines, which have no catalog row and therefore no percentage to derive from.
    ...(l.catalogItemId ? {} : { commission_earned: 0 }),
  }));
}
