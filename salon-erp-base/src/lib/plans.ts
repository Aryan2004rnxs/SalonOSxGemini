/**
 * The plans, their prices, and what each one includes.
 *
 * One module because two screens quote these numbers — the signup chooser
 * (components/onboarding/ConfigPlanStep) and the in-app upgrade screen
 * (pages/pure-billing/UpgradeScreen) — and a price that differs between "what I was shown
 * when I signed up" and "what the app says now" is the kind of discrepancy that ends in a
 * refund request.
 *
 * ── THE PUBLISHED PRICE LIVES ON THE LANDING SITE ─────────────────────────────────────────
 *
 * hivance-landing/pricing.html is the authority customers can point at. These figures mirror
 * it (₹800/month Founding Salon Price, exclusive of 18% GST) and must be updated together.
 * The app is not the place to change a price.
 *
 * ── NO PAYMENT HAPPENS HERE ───────────────────────────────────────────────────────────────
 *
 * There is no Razorpay integration in this app — only the legal pages on the landing site.
 * Picking a plan at signup sets branches.plan_code and grants access immediately; the ₹199 is
 * collected out of band. So every string in this file says "₹199/month" and none of them says
 * "Pay now": a button that looks like checkout and isn't is worse than no button. That is also
 * why `priceMonthly` is presentational and nothing reads it to authorise anything.
 */

import type { PlanCode } from './capabilities';

/** Indian GST on SaaS. Prices are quoted exclusive, matching the landing site's convention. */
export const GST_PERCENT = 18;

export interface Plan {
  code: PlanCode;
  /** What we call it to the customer. The DB stores BILLING_ONLY; nobody wants to read that. */
  name: string;
  tagline: string;
  priceMonthly: number;
  /** Shown as a ribbon. Undefined for plans with no promotion. */
  badge?: string;
  includes: string[];
  /** Only worth listing where the omissions are the point — i.e. on the cheap plan. */
  excludes?: string[];
}

export const PLANS: Plan[] = [
  {
    code: 'BILLING_ONLY',
    name: 'Counter',
    tagline: 'Just billing. Nothing to learn.',
    priceMonthly: 199,
    includes: [
      'Billing — services, payment, done',
      'Cash, UPI, card and split payments',
      'Finance: daily collections and history',
      'Staff and salaries',
      // NOT "for every staff member". That is what this line used to say, and it was a promise
      // the product refuses to keep: capabilities.ts gates canUseAI on isOwnerOrManager, and
      // live.py's _ALLOWED_ROLES gates voice the same way — a stylist tapping the mic gets a 403
      // that redirects them to "My pay". Per this file's own header, a discrepancy between what
      // someone was shown at signup and what the app does is how refund requests start.
      // Staff are not left out of the thing they actually care about: their own pay and its full
      // derivation is a deterministic screen (More → My pay), no AI and no per-second bill.
      'AI assistant with voice for owners and managers — in Hindi, Marathi or English',
    ],
    excludes: [
      'Customer history and profiles',
      'Online bookings',
      'WhatsApp reminders and campaigns',
      'Offers and AI marketing',
    ],
  },
  {
    code: 'FULL',
    name: 'Full',
    tagline: 'The whole salon, not just the counter.',
    priceMonthly: 800,
    badge: 'Founding Salon Price',
    includes: [
      'Everything in Counter',
      'Customer history and profiles',
      'Online booking portal',
      'WhatsApp reminders and campaigns',
      'Offers and AI marketing',
      'Prepaid wallets',
    ],
  },
];

/** Rounded to the rupee — nobody prices a salon plan in paise. */
export function withGst(amount: number): number {
  return Math.round(amount * (1 + GST_PERCENT / 100));
}

export function planByCode(code: PlanCode | string | null | undefined): Plan | undefined {
  return PLANS.find(p => p.code === code);
}

/** "₹199" — grouped the Indian way, no decimals. */
export function formatPrice(amount: number): string {
  return `₹${amount.toLocaleString('en-IN')}`;
}
