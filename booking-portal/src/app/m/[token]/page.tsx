import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import ManageBooking from '@/components/ManageBooking';
import { formatDateLong, formatTime } from '@/lib/dates';
import { getManagedBooking } from '@/lib/manage';

/**
 * booking.hivance.app/m/{token} — the customer's own booking.
 *
 * ============================================================================
 * WHY A TOKEN IN A URL, AND NOT A LOGIN
 * ============================================================================
 * A salon customer will not create an account to move a haircut. The link arrives in the
 * WhatsApp confirmation they already have, so managing the booking costs them one tap from a
 * message that is already in front of them.
 *
 * The security case rests on scope rather than secrecy-in-depth: this token resolves to exactly
 * one appointment. It cannot list anything, cannot reach another customer, cannot tell you
 * whether some other number is a customer here, and expires a day after the booking. Compare
 * the 30-day `hv_phone` cookie, which authorises nothing at all — and deliberately still does,
 * because history (a far more revealing read) demands a fresh SMS instead. See migration 014.
 *
 * ============================================================================
 * WHY THE SERVER RESOLVES EVERYTHING
 * ============================================================================
 * `can_reschedule` and `can_cancel` come from the database, computed from the branch's own
 * settings and the clock in the salon's timezone. The page never infers policy — so it cannot
 * offer an action the server would then refuse, which is the failure mode that makes a
 * self-service screen feel broken.
 *
 * Never indexed: a manage URL in a search result would be a live credential in a search result.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Your booking — Hivance',
  robots: { index: false, follow: false },
};

type Props = {
  params: Promise<{ token: string }>;
};

export default async function ManagePage({ params }: Props) {
  const { token } = await params;

  // Shape-check before touching the database. The RPC is safe either way, but a 64-hex guard
  // means a scanner probing /m/foo never reaches it.
  if (!/^[a-f0-9]{64}$/.test(token)) notFound();

  const booking = await getManagedBooking(token);
  if (!booking) notFound();

  return (
    <div className="shell" style={{ paddingBottom: 'var(--sp-8)' }}>
      <main>
        <div className="wrap">
          <header className="manage__head">
            <p className="eyebrow">{booking.salon_name}</p>
            <h1 className="manage__title">{statusHeadline(booking.status)}</h1>
            <p className="manage__lede">{statusLede(booking)}</p>
          </header>

          {/*
            The same ticket the confirmation screen prints — same brass spine, same tabular
            figures, same measure. The object the customer was handed is the object they come
            back to, rather than a different-looking "account page" for the same booking.
          */}
          <div className="ticket">
            {booking.reference_code && (
              <div className="ticket__ref">
                <span className="ticket__ref-label">Booking reference</span>
                <span className="ticket__ref-code">{booking.reference_code}</span>
              </div>
            )}

            <div className="ticket__body">
              <div className="ticket__row">
                <span className="ticket__key">When</span>
                <span className="ticket__val">
                  {formatDateLong(booking.appointment_date)}, {formatTime(booking.start_time)}
                </span>
              </div>
              {booking.where_label && (
                <div className="ticket__row">
                  <span className="ticket__key">Where</span>
                  <span className="ticket__val">{booking.where_label}</span>
                </div>
              )}
              <div className="ticket__row">
                <span className="ticket__key">
                  {booking.services.length === 1 ? 'Service' : `Services (${booking.services.length})`}
                </span>
                <span className="ticket__val">
                  {booking.services.length > 0
                    ? booking.services.map((s) => s.name).join(', ')
                    : '—'}
                </span>
              </div>
              {booking.customer_name && (
                <div className="ticket__row">
                  <span className="ticket__key">Name</span>
                  <span className="ticket__val">{booking.customer_name}</span>
                </div>
              )}
              <div className="ticket__row">
                <span className="ticket__key">Mobile</span>
                <span className="ticket__val">{booking.phone_masked}</span>
              </div>
            </div>
          </div>

          <ManageBooking token={token} booking={booking} />
        </div>
      </main>
    </div>
  );
}

/**
 * The headline states the booking's state plainly.
 *
 * A cancelled booking must not be greeted with "You're booked" — the single most damaging thing
 * this page could do is leave someone believing they have an appointment they do not have.
 */
function statusHeadline(status: string): string {
  switch (status) {
    case 'CANCELLED':
      return 'This booking is cancelled';
    case 'COMPLETED':
      return 'Thanks for visiting';
    case 'NO_SHOW':
      return 'This booking was missed';
    case 'ARRIVED':
      return 'You’re checked in';
    default:
      return 'Your booking';
  }
}

function statusLede(booking: Awaited<ReturnType<typeof getManagedBooking>>): string {
  if (!booking) return '';

  switch (booking.status) {
    case 'CANCELLED':
      return booking.contact_phone
        ? `If you'd like to book again, call ${booking.contact_phone} or visit the salon page.`
        : 'If you’d like to book again, visit the salon page.';
    case 'COMPLETED':
      return 'We hope you enjoyed it. Book again whenever you’re ready.';
    case 'NO_SHOW':
      return booking.contact_phone
        ? `Give us a call on ${booking.contact_phone} to rebook.`
        : 'Contact the salon to rebook.';
    case 'ARRIVED':
      return 'The salon has you marked as here. Enjoy your visit.';
    default:
      return 'You can change the time below, or get in touch with the salon.';
  }
}
