import type { Metadata } from 'next';

import BookingHistory from '@/components/BookingHistory';

/**
 * booking.hivance.app/bookings — "my bookings", gated behind a fresh SMS verification.
 *
 * ============================================================================
 * WHY THIS COSTS AN SMS EVERY TIME
 * ============================================================================
 * The 30-day `hv_phone` cookie already knows this visitor's number. Using it here would make
 * the page instant and free. It is deliberately not used, and the reason is a difference in
 * what is being handed over:
 *
 *   Booking      is a write on the holder's own behalf. If the wrong person holds the phone,
 *                the harm is a spurious appointment — annoying, and bounded.
 *   This listing is a read of someone's pattern of visits: which salons, how often, what they
 *                spent. On a shared handset, a resold SIM, or a phone left on a counter, the
 *                cookie would hand that history to whoever is holding the device.
 *
 * phone-session.ts justifies a 30-day window on the grounds that the cookie "grants no
 * privileges; it only pre-fills the verified state". That claim has to stay true, so the
 * capability that would break it is put behind a fresh attestation instead.
 *
 * This is also why the page is a client island with no server-rendered data: there is nothing
 * to render until identity is proved on this visit.
 *
 * Never indexed — there is nothing here for a crawler, and the URL implies personal content.
 */

export const metadata: Metadata = {
  title: 'Your bookings — Hivance',
  robots: { index: false, follow: false },
};

export default function BookingsPage() {
  return (
    <div className="shell" style={{ paddingBottom: 'var(--sp-8)' }}>
      <main>
        <div className="wrap">
          <BookingHistory />
        </div>
      </main>
    </div>
  );
}
