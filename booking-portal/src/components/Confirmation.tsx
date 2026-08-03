'use client';

import { formatDateLong, formatTime } from '@/lib/dates';
import type { SelectedService } from '@/lib/types';

import { formatDuration, rupees } from './BookingFlow';

/**
 * The confirmation.
 *
 * This screen decides whether someone books again, so it does three jobs rather than one:
 * it reassures, it removes the next friction (calendar, directions, call), and it tells
 * the truth about what happens next.
 *
 * There is no ornament here. The stub the customer has been assembling along the bottom of
 * the screen — brass spine, tabular figures, the same measure — resolves into this ticket
 * with a reference code printed on it. The thing they were building turns out to be the
 * thing they receive, which is a stronger payoff than any animation, and it is the one
 * signature element the whole design spends its boldness on.
 */

type Props = {
  salonName: string;
  /**
   * Where to go, as a customer would describe it — "Kothrud, Pune" or a street address.
   * NOT branches.name, which is an internal label and is literally "Main Branch" for
   * most salons. A ticket that says "Where: Main Branch" tells the customer nothing.
   */
  whereLabel: string;
  date: string;
  time: string | null;
  services: SelectedService[];
  totalPrice: number;
  /** The held offer's title, or null. */
  offerTitle: string | null;
  /** What it is worth on this basket. Staff apply it at the counter. */
  offerAmount: number;
  referenceCode: string | null;
  needsApproval: boolean;
  message: string | null;
  phone: string | null;
  mapsUrl: string | null;
  /** The customer's manage link (migration 014). Null if minting it failed. */
  manageLink?: string | null;
};

export default function Confirmation({
  salonName,
  whereLabel,
  date,
  time,
  services,
  totalPrice,
  offerTitle,
  offerAmount,
  referenceCode,
  needsApproval,
  message,
  phone,
  mapsUrl,
  manageLink,
}: Props) {
  const totalMinutes = services.reduce((s, x) => s + x.duration_minutes, 0);
  const hasOffer = Boolean(offerTitle) && offerAmount > 0;
  const payable = Math.max(0, totalPrice - offerAmount);

  return (
    <div className="done wrap">
      <p className="done__eyebrow">{needsApproval ? 'Awaiting confirmation' : 'Confirmed'}</p>

      <h1 className="done__title">{needsApproval ? 'Request sent' : 'You’re booked'}</h1>

      <p className="done__lede">
        {needsApproval
          ? (message ??
            `${salonName} will confirm your slot shortly. We’ve sent the details on WhatsApp.`)
          : `${salonName} is expecting you. We’ve sent the details on WhatsApp too.`}
      </p>

      <div className="ticket">
        {referenceCode && (
          <div className="ticket__ref">
            <span className="ticket__ref-label">Booking reference</span>
            <span className="ticket__ref-code">{referenceCode}</span>
          </div>
        )}

        <div className="ticket__body">
          <div className="ticket__row">
            <span className="ticket__key">When</span>
            <span className="ticket__val">
              {formatDateLong(date)}
              {time ? `, ${formatTime(time)}` : ''}
            </span>
          </div>
          <div className="ticket__row">
            <span className="ticket__key">Where</span>
            <span className="ticket__val">{whereLabel}</span>
          </div>
          <div className="ticket__row">
            <span className="ticket__key">
              {services.length === 1 ? 'Service' : `Services (${services.length})`}
            </span>
            <span className="ticket__val">{services.map((s) => s.name).join(', ')}</span>
          </div>
          <div className="ticket__row">
            <span className="ticket__key">Time needed</span>
            <span className="ticket__val">{formatDuration(totalMinutes)}</span>
          </div>
          {hasOffer && (
            <div className="ticket__row">
              <span className="ticket__key">{offerTitle}</span>
              <span className="ticket__val ticket__val--offer">−{rupees(offerAmount)}</span>
            </div>
          )}
          <div className="ticket__row">
            <span className="ticket__key">Pay at the salon</span>
            <span className="ticket__val">{rupees(payable)}</span>
          </div>
        </div>
      </div>

      {hasOffer && (
        <p className="policy" style={{ margin: '-0.75rem 0 1.5rem' }}>
          Your offer is on the booking. The salon takes it off when you pay.
        </p>
      )}

      <div className="done__actions">
        {time && (
          <a
            className="btn btn--primary"
            href={calendarUrl({ salonName, whereLabel, date, time, totalMinutes, services })}
            target="_blank"
            rel="noopener noreferrer"
          >
            Add to calendar
          </a>
        )}

        {mapsUrl && (
          <a
            className="btn btn--ghost"
            href={mapsUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            Get directions
          </a>
        )}

        {phone && (
          <a className="btn btn--ghost" href={`tel:${phone}`}>
            Call the salon
          </a>
        )}

        {/* Same link the WhatsApp carries. Offered here too because the moment someone is most
            likely to spot a mistake is right now, looking at the ticket — not later, hunting
            for a message. */}
        {manageLink && (
          <a className="btn btn--ghost" href={manageLink}>
            Change my booking
          </a>
        )}
      </div>

      {/*
        Wording depends on whether they actually have a link. "Call the salon" was the only
        option before this existed, and it stays the fallback — but telling someone to phone
        during opening hours when they are holding a link that works now is worse than useless.
      */}
      <p className="policy" style={{ marginTop: '1.5rem' }}>
        {manageLink ? (
          <>
            Need to change your time? Use the link above — we’ve sent it on WhatsApp too.
            {referenceCode ? <> Your reference is <strong>{referenceCode}</strong>.</> : null}
          </>
        ) : (
          <>
            Need to change or cancel? Call the salon and quote{' '}
            {referenceCode ? <strong>{referenceCode}</strong> : 'your booking'}.
          </>
        )}
      </p>
    </div>
  );
}

/**
 * Google Calendar template URL.
 *
 * Times are built as a floating local timestamp plus an explicit ctz=Asia/Kolkata, so
 * Google resolves the timezone rather than us guessing a UTC offset. Deliberately not
 * using toISOString(), which is exactly how the old app booked appointments a day early.
 */
function calendarUrl(args: {
  salonName: string;
  whereLabel: string;
  date: string;
  time: string;
  totalMinutes: number;
  services: SelectedService[];
}): string {
  const { salonName, whereLabel, date, time, totalMinutes, services } = args;

  const [h, m] = time.split(':').map(Number);
  const startMins = (h ?? 0) * 60 + (m ?? 0);
  const endMins = startMins + totalMinutes;

  const stamp = (mins: number, dayOffset: number) => {
    const d = shiftDate(date, dayOffset);
    const hh = String(Math.floor(mins / 60) % 24).padStart(2, '0');
    const mm = String(mins % 60).padStart(2, '0');
    return `${d.replace(/-/g, '')}T${hh}${mm}00`;
  };

  // A late-evening booking could in principle roll past midnight.
  const endsNextDay = endMins >= 1440;
  const dates = `${stamp(startMins, 0)}/${stamp(endMins, endsNextDay ? 1 : 0)}`;

  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: `${salonName} — ${services.map((s) => s.name).join(', ')}`,
    dates,
    ctz: 'Asia/Kolkata',
    location: `${salonName}, ${whereLabel}`,
    details: 'Booked through Hivance.',
  });

  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function shiftDate(dateStr: string, days: number): string {
  if (days === 0) return dateStr;
  const [y, mo, d] = dateStr.split('-').map(Number);
  const t = Date.UTC(y!, mo! - 1, d!) + days * 86_400_000;
  const dt = new Date(t);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dt.getUTCDate()
  ).padStart(2, '0')}`;
}
