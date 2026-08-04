import 'server-only';

import { getServiceClient } from './supabase-server';

/**
 * The customer's bill — booking.hivance.app/r/{token}
 *
 * The token IS the authorisation, exactly as with manage tokens and preview tokens. It resolves
 * to one invoice and nothing else: no customer record, no other bill, no way to enumerate.
 *
 * Unlike a manage token this one never expires, deliberately. A customer may open a bill weeks
 * later to settle an expense claim, and a dead receipt is a support call. It authorises no
 * writes, so the blast radius stays "one bill's contents" no matter how long it lives.
 */

export interface ReceiptLineItem {
  item_name: string;
  quantity: number;
  unit_price: number;
  line_discount_amount: number;
  /** First name only — the customer needs to know who cut their hair, not a legal name. */
  staff_name: string | null;
}

export interface ReceiptPayment {
  method: 'CASH' | 'UPI' | 'CARD' | 'WALLET';
  amount: number;
}

export interface Receipt {
  invoice_id: string;
  public_token: string;
  slug: string;
  salon_name: string;
  where_label: string | null;
  contact_phone: string | null;
  google_maps_url: string | null;
  customer_name: string | null;
  status: 'COMPLETED' | 'CANCELLED' | 'REFUNDED';
  subtotal_amount: number;
  discount_amount: number;
  tax_amount: number;
  total_amount: number;
  created_at: string;
  line_items: ReceiptLineItem[];
  payments: ReceiptPayment[];
  offer_title: string | null;
}

/**
 * Resolve a bill, or null.
 *
 * DRAFT invoices deliberately do not resolve — resolve_receipt_token() filters them out. A draft
 * is a bill still being assembled at the counter, and showing a customer a half-built total they
 * were never quoted is worse than showing them nothing.
 */
export async function getReceipt(token: string): Promise<Receipt | null> {
  const supabase = getServiceClient();
  const { data, error } = await supabase.rpc('resolve_receipt_token', { p_token: token });

  if (error) {
    // No token in the log line — it is the credential itself, and logs get read later.
    const e = error as { message?: string; code?: string };
    console.error('[getReceipt] rpc failed', { code: e?.code, message: e?.message });
    return null;
  }

  const rows = (data ?? []) as Receipt[];
  const row = rows[0];
  if (!row) return null;

  // Postgres NUMERIC arrives as a string through supabase-js. Coercing here means no consumer
  // has to remember that, and no template ever prints "1200.00" where "1,200" belongs.
  return {
    ...row,
    subtotal_amount: Number(row.subtotal_amount ?? 0),
    discount_amount: Number(row.discount_amount ?? 0),
    tax_amount: Number(row.tax_amount ?? 0),
    total_amount: Number(row.total_amount ?? 0),
    line_items: (row.line_items ?? []).map((li) => ({
      ...li,
      quantity: Number(li.quantity ?? 1),
      unit_price: Number(li.unit_price ?? 0),
      line_discount_amount: Number(li.line_discount_amount ?? 0),
    })),
    payments: (row.payments ?? []).map((p) => ({ ...p, amount: Number(p.amount ?? 0) })),
  };
}

/** Indian digit grouping. Mirrors the bridge's `inr()` so a bill reads the same in both places. */
export function inr(amount: number): string {
  return Number(amount || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

const PAYMENT_LABEL: Record<string, string> = {
  CASH: 'Cash',
  UPI: 'UPI',
  CARD: 'Card',
  WALLET: 'Wallet',
};

/**
 * 'UPI' for one payment, 'Split' for several — never an empty line.
 *
 * DELIBERATELY the bare method, unlike the identically-named function in the two
 * messageFormat modules, which returns the full phrase "Paid via UPI".
 *
 * The difference is grammatical context, not an oversight. Here the page already supplies the
 * verb — the row reads "Paid by {label}" and the split breakdown lists methods as items — so a
 * phrase would render "Paid by Paid via UPI". In the WhatsApp template the variable stands
 * alone inside brackets, `Total: ₹1,000 ({{6}})`, where the bare method reads as a label rather
 * than a statement. Same value, two grammars, so two functions.
 */
export function paymentLabel(payments: ReceiptPayment[]): string {
  if (!payments || payments.length === 0) return 'Cash';
  if (payments.length > 1) return 'Split';
  return PAYMENT_LABEL[payments[0]!.method] ?? 'Cash';
}
