'use client';

import type { OfferRow, SelectedService } from '@/lib/types';

/**
 * The offer, stated plainly.
 *
 * Two things this component refuses to do, both deliberate:
 *
 *  1. It never shows a reduced total as if it were the price. The offer is recorded on the
 *     appointment and applied by staff at the counter (the recorded amount stays the full
 *     price), so promising a number the till has not agreed to would be dishonest. The
 *     copy says "at the salon" every time money is mentioned.
 *
 *  2. It never nudges. No countdown, no "only today", no percentage roundel. A salon at
 *     this tier extends a courtesy; a courtesy stated loudly stops being one.
 *
 * Before a customer has entered their phone number, only offers open to everyone are
 * known. A personal offer appears later, in the details sheet — which is also the only
 * place it can appear, because that is where the number is typed.
 */
export default function OfferNote({
  offer,
  amount,
  chosen,
  rupees,
}: {
  offer: OfferRow | null;
  amount: number;
  chosen: SelectedService[];
  rupees: (n: number | string) => string;
}) {
  if (!offer || amount <= 0) return null;

  const scope = offer.applies_to_all_services
    ? null
    : chosen
        .filter((s) => offer.service_ids.includes(s.id))
        .map((s) => s.name);

  return (
    <div className="offer" role="note">
      <p className="offer__eyebrow">
        {offer.is_personal ? 'Chosen for you' : 'Running at this salon'}
      </p>
      <p className="offer__title">{offer.title}</p>
      <p className="offer__note">
        <span className="offer__amount">{rupees(amount)} off</span>
        {scope && scope.length > 0 ? ` on ${listOf(scope)}` : ' on this booking'}, applied at
        the salon when you pay.
      </p>
    </div>
  );
}

/** "a haircut and a beard trim" — an Oxford-comma-free list, as spoken. */
function listOf(items: string[]): string {
  if (items.length === 1) return items[0]!;
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}
