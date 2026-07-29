'use client';

import { formatDateLong, formatTime } from '@/lib/dates';
import type { ServiceRow } from '@/lib/types';

import { formatDuration, rupees } from './BookingFlow';

/**
 * The confirmation.
 *
 * This screen decides whether someone books again, so it does three jobs rather than
 * one: it reassures (the bloom + the reference code), it removes the next friction
 * (add to calendar, directions, call), and it tells the truth about what happens next.
 *
 * The bloom is a marigold opening — the payoff for the garland at the top of the page.
 * It plays once, only on success, and resolves to a static flower under
 * prefers-reduced-motion rather than disappearing.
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
  services: ServiceRow[];
  totalPrice: number;
  referenceCode: string | null;
  needsApproval: boolean;
  message: string | null;
  phone: string | null;
  mapsUrl: string | null;
};

export default function Confirmation({
  salonName,
  whereLabel,
  date,
  time,
  services,
  totalPrice,
  referenceCode,
  needsApproval,
  message,
  phone,
  mapsUrl,
}: Props) {
  const totalMinutes = services.reduce((s, x) => s + x.duration_minutes, 0);

  return (
    <div className="done">
      <div className="bloom" aria-hidden="true">
        {Array.from({ length: 8 }, (_, i) => (
          <span
            key={i}
            className="bloom__petal"
            style={
              {
                '--rot': `${i * 45}deg`,
                animationDelay: `${i * 42}ms`,
              } as React.CSSProperties
            }
          />
        ))}
        <span className="bloom__core">✓</span>
      </div>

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
          <div className="ticket__row">
            <span className="ticket__key">Pay at the salon</span>
            <span className="ticket__val">{rupees(totalPrice)}</span>
          </div>
        </div>
      </div>

      <div className="done__actions">
        {time && (
          <a
            className="btn btn--green btn--block"
            href={calendarUrl({ salonName, whereLabel, date, time, totalMinutes, services })}
            target="_blank"
            rel="noopener noreferrer"
          >
            Add to calendar
          </a>
        )}

        {mapsUrl && (
          <a
            className="btn btn--ghost btn--block"
            href={mapsUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            Get directions
          </a>
        )}

        {phone && (
          <a className="btn btn--ghost btn--block" href={`tel:${phone}`}>
            Call the salon
          </a>
        )}
      </div>

      <p className="field__help" style={{ marginTop: '1.5rem' }}>
        Need to change or cancel? Call the salon and quote{' '}
        {referenceCode ? <strong>{referenceCode}</strong> : 'your booking'}.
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
  services: ServiceRow[];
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
