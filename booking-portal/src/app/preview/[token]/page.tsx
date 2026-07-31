import { notFound } from 'next/navigation';

import Garland from '@/components/Garland';
import SalonHeader from '@/components/SalonHeader';
import { getSalonByPreviewToken, getServices } from '@/lib/salon';

/**
 * booking.hivance.app/preview/{token} — lets an owner/manager see their booking page
 * before publishing it.
 *
 * The token comes from create_booking_preview_token() (migration 007), minted from
 * Booking Setup in the staff app. It resolves the same branch data
 * get_public_salon_by_slug() would, minus the is_published check, and expires after
 * 15 minutes. Never indexed (see robots meta below) and never linked from anywhere
 * public — only the staff app hands this URL out, and only to its own owner/manager.
 *
 * Deliberately read-only: this route never renders the booking wizard, even for a
 * branch that has bookings enabled. Preview is for checking how the page LOOKS: a real
 * submission from here would create a genuine appointment against test data, which is
 * a footgun a "just checking my page" flow should not have.
 */

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Preview — Hivance Bookings',
  robots: { index: false, follow: false },
};

type Props = {
  params: Promise<{ token: string }>;
};

export default async function PreviewPage({ params }: Props) {
  const { token } = await params;

  const salon = await getSalonByPreviewToken(token);
  if (!salon) notFound();

  return (
    <div className="shell" style={{ paddingBottom: '2rem' }}>
      <Garland />
      <main className="wrap">
        <PreviewBanner />

        <SalonHeader salon={salon.primary} extras={salon.extras} />

        {/* resolve_booking_preview_token() always resolves one specific branch — a
            preview token is minted from Booking Setup for the branch you're editing,
            never for an org — so this never needs BranchPicker's multi-location case. */}
        <PreviewServicesList branchId={salon.primary.branch_id} />

        <Footer />
      </main>
    </div>
  );
}

async function PreviewServicesList({ branchId }: { branchId: string }) {
  const services = await getServices(branchId);
  // Reuses BookingFlow purely for its service-list rendering by passing no-op booking
  // affordances would be more code than it saves — a plain read-only list is clearer
  // here and cannot be mistaken for a live booking form.
  return (
    <div className="sheet" style={{ marginTop: '1.5rem' }}>
      <div className="block">
        <h2 style={{ margin: '0 0 0.75rem', fontSize: '1rem', fontWeight: 700 }}>Services</h2>
        {services.length === 0 ? (
          <p className="notice__text">No services published yet.</p>
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '0.625rem' }}>
            {services.map((s) => (
              <li key={s.id} style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem' }}>
                <span>{s.name}</span>
                <span style={{ color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                  {s.duration_minutes} min · ₹{s.default_price}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function PreviewBanner() {
  return (
    <div className="notice notice--quiet" style={{ marginBottom: '1.25rem' }}>
      <span className="notice__glyph" aria-hidden="true">
        ✻
      </span>
      <div>
        <span className="notice__title">Preview mode</span>
        <p className="notice__text">
          This is how your page will look to customers. This link expires in 15 minutes and
          isn’t indexed or shared — booking is disabled here so a test click can’t create a
          real appointment.
        </p>
      </div>
    </div>
  );
}

function Footer() {
  return (
    <p className="footer">
      Booked with{' '}
      <a href="https://hivance.app" target="_blank" rel="noopener noreferrer">
        Hivance
      </a>
    </p>
  );
}
