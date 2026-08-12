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
  /**
   * Who PERFORMED the service. Empty string until somebody picks — deliberately NOT defaulted
   * to whoever is billing.
   *
   * It used to default to the biller, and both layers did it: this file fell back to
   * `fallbackStaffId`, and create_walkin_bill did `COALESCE(x.staff_user_id, v_user_id)`. On a
   * counter where one person rings up while others work the chairs that silently credits every
   * service to the till — the performer is under-paid and the biller over-paid, with no error
   * either way. Sayali's two staff show ZERO recorded work month-to-date for exactly this
   * reason, while the org has seven billed lines.
   *
   * Migration 032 closed the server half (an unattributed line is now refused). This is the
   * client half.
   */
  staffId: string;
  /**
   * Rupees off THIS line. The only channel by which a line may deviate from the rate card.
   *
   * Before this existed, `price` was an editable input and a discount was expressed by typing a
   * lower number — which meant the same economic fact had two encodings ("₹100" vs "₹150 less
   * ₹50") and nothing downstream could tell a bespoke price from a discount. Worse, under the
   * SALON_ABSORBS pay policy commission is computed on the rate card, so typing a HIGHER price
   * and discounting it back inflated the commission base while the customer paid the same.
   *
   * So: catalog prices are now a snapshot the counter cannot edit, and every rupee of deviation
   * is a discount with a sign. Ad-hoc lines still take a typed price — they have no rate card to
   * deviate from.
   */
  discount: number;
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
  // Deliberately the same shape as create_walkin_bill's SUM (migration 029:184-187):
  // qty * unit_price - line_discount_amount, per line, then the bill discount off the total.
  // A line discount is clamped to that line so a typo cannot make a line negative and drag the
  // subtotal down — the RPC would reject the bill and the counter would see a failure at the
  // last tap instead of a clamp while they type.
  const subtotal = round2(lines.reduce((sum, l) => {
    const gross = l.price * Math.max(1, l.quantity);
    return sum + gross - Math.min(Math.max(l.discount || 0, 0), gross);
  }, 0));
  const requested = typeof discountInput === 'number' ? discountInput : parseFloat(discountInput) || 0;
  const discount = round2(Math.min(Math.max(requested, 0), subtotal));
  return { subtotal, discount, total: round2(Math.max(0, subtotal - discount)) };
}

/** Total given away across the bill — per-line discounts plus the bill-level one. Shown so the
 *  counter can see what was discounted, which is also what the AI has to disclose when it works
 *  out pay (a discount the owner cannot see is one they cannot argue with). */
export function totalGivenAway(lines: BillLine[], billDiscount: number): number {
  const perLine = lines.reduce((sum, l) => {
    const gross = l.price * Math.max(1, l.quantity);
    return sum + Math.min(Math.max(l.discount || 0, 0), gross);
  }, 0);
  return round2(perLine + Math.max(billDiscount, 0));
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

/*
 * computeLineCommission() used to live here — it multiplied a line by
 * catalog_items.default_commission_percent to preview what a stylist would earn.
 *
 * Deleted in migration 032's wave, not merely unused: `default_commission_percent` is 0.00 on
 * all 153 catalog items in production and has no UI that writes it, so the function returned 0
 * for every line in every salon that has ever existed. Its output was displayed nowhere and
 * `commission_earned` is no longer written at all. Pay comes from staff_salary_rules, computed
 * by services/compute/commission_calc.py and previewed by src/lib/salary.ts's computeSalary().
 *
 * Keeping a plausible-looking commission helper around invites the next person to wire it up
 * and reintroduce the second source of truth this whole change exists to remove.
 */

/** Lines still missing a stylist. The charge button is blocked on this being empty. */
export function unattributedLines(lines: BillLine[]): BillLine[] {
  return lines.filter(l => !l.staffId);
}

/**
 * The `p_lines` payload for create_walkin_bill (migrations 029, 032).
 *
 * Takes NO fallback staff id, on purpose. It used to accept one and substitute it for any line
 * without a stylist, which meant the server's own guard could never fire — the payload always
 * looked complete. Both halves now refuse: the UI blocks the charge and the RPC raises.
 *
 * commission_earned is no longer sent at all. Migration 032 stopped the RPC writing it (the
 * column is 0.00 on every line ever created and is now marked deprecated), so passing it would
 * be sending a value nothing consumes.
 */
export function buildLinePayload(lines: BillLine[]) {
  return lines.map(l => {
    const gross = round2(l.price * Math.max(1, l.quantity));
    return {
      catalog_item_id: l.catalogItemId,
      item_name: l.name,
      staff_user_id: l.staffId,
      unit_price: round2(l.price),
      quantity: Math.max(1, l.quantity),
      // Clamped to the line, matching computeTotals — the RPC rejects a bill whose discount
      // exceeds it, and the two must agree or the button lies about what will happen.
      line_discount_amount: round2(Math.min(Math.max(l.discount || 0, 0), gross)),
    };
  });
}
