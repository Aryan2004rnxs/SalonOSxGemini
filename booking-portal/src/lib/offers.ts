import type { OfferRow, SelectedService } from './types';

/**
 * Offer arithmetic — shared by the browser wizard and the server route.
 *
 * Deliberately not in salon.ts: that file is `server-only`, and the wizard has to
 * recompute the saving on every tap as the basket changes. Deliberately not in the
 * component either, because api/bookings/route.ts re-derives the same numbers server-side
 * and the two must agree by construction, not by two people editing carefully.
 *
 * Nothing here writes a price. The recorded estimated_total is always the full amount —
 * the portal shows what the offer is worth, staff apply it at the counter.
 */

/**
 * What an offer is worth against a specific basket.
 *
 * Mirrors NewWalkInPage.tsx's autoDiscountAmount exactly: a percentage applies to the
 * eligible subtotal only, a flat amount is flat. The number shown here is a promise the
 * counter has to be able to reproduce — if the two ever diverge, a customer arrives
 * quoting a discount the staff member cannot find, which is worse than showing no offer.
 */
export function offerValue(offer: OfferRow, chosen: SelectedService[]): number {
  const eligibleSubtotal = offer.applies_to_all_services
    ? chosen.reduce((sum, s) => sum + s.default_price, 0)
    : chosen
        .filter((s) => offer.service_ids.includes(s.id))
        .reduce((sum, s) => sum + s.default_price, 0);

  if (eligibleSubtotal <= 0) return 0;

  const raw =
    offer.discount_type === 'PERCENTAGE'
      ? eligibleSubtotal * (offer.discount_value / 100)
      : offer.discount_value;

  // Never more than the eligible services are worth: a ₹500 flat offer on a ₹300 haircut
  // is ₹300 off, not a ₹200 refund.
  return Math.round(Math.min(raw, eligibleSubtotal));
}

/**
 * The one offer to show, or null.
 *
 * Only ever one. A list of offers turns a booking page into a coupon hunt, and the
 * customer cannot combine them anyway — staff apply a single offer at billing. So this
 * picks what the counter would pick: the largest real saving on this basket, with a
 * personal offer winning a tie, because being addressed by name is the whole point of one.
 */
export function bestOffer(
  offers: OfferRow[],
  chosen: SelectedService[]
): { offer: OfferRow; amount: number } | null {
  let best: { offer: OfferRow; amount: number } | null = null;

  for (const offer of offers) {
    const amount = offerValue(offer, chosen);
    if (amount <= 0) continue;
    if (
      !best ||
      amount > best.amount ||
      (amount === best.amount && offer.is_personal && !best.offer.is_personal)
    ) {
      best = { offer, amount };
    }
  }

  return best;
}
