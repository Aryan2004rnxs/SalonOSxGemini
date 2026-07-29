import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import BookingFlow from '@/components/BookingFlow';
import BranchPicker from '@/components/BranchPicker';
import Garland from '@/components/Garland';
import SalonHeader from '@/components/SalonHeader';
import { getRememberedPhone } from '@/lib/phone-session';
import { getSalonBySlug, getServices, salonDisplayName, shortAddress } from '@/lib/salon';

/**
 * The salon page — booking.hivance.app/[slug]
 *
 * A Server Component: the salon profile and service menu are fetched on the server with
 * the service role key, so the first paint already has real content and the browser
 * never holds a Supabase credential.
 *
 * Slug resolution (migration 002c): a BRANCH slug renders the booking wizard directly.
 * An ORG slug for a multi-branch salon renders a branch picker instead. Single-branch
 * salons deliberately share one slug between org and branch, and the branch wins — so
 * /hair-lounge goes straight to booking rather than through a pointless picker.
 */

type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ phone?: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const salon = await getSalonBySlug(slug);

  if (!salon) {
    return { title: 'Salon not found' };
  }

  const name = salonDisplayName(salon.primary);
  const where = shortAddress(salon.primary);
  const description =
    salon.primary.tagline ??
    `Book an appointment at ${name}${where ? ` in ${where}` : ''}. Choose your services and pick a time that suits you.`;

  return {
    title: name,
    description,
    alternates: { canonical: `/${slug}` },
    openGraph: {
      title: `${name} · Book an appointment`,
      description,
      images: salon.primary.cover_image_url ? [salon.primary.cover_image_url] : undefined,
    },
  };
}

export default async function SalonPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const { phone } = await searchParams;

  const salon = await getSalonBySlug(slug);
  if (!salon) notFound();

  // An ORG slug with several branches: let the customer choose a location first.
  if (salon.kind === 'ORG' && salon.branches.length > 1) {
    return (
      <div className="shell" style={{ paddingBottom: '2rem' }}>
        <Garland />
        <main className="wrap">
          <SalonHeader salon={salon.primary} extras={salon.extras} />
          <BranchPicker branches={salon.branches} />
          <Footer />
        </main>
      </div>
    );
  }

  const branch = salon.primary;
  const services = await getServices(branch.branch_id);

  // Read the signed httpOnly verification cookie on the server. The browser cannot see
  // it, so a returning customer's "already verified" state is server-asserted only.
  const rememberedPhone = (await getRememberedPhone()) ?? '';

  // Booking closed for a reason the customer should see up front, rather than after
  // they have picked services and hit an empty slot grid.
  const blocked = bookingBlockedReason(salon.extras?.google_business_status, branch.is_booking_enabled, salon.extras?.is_accepting_bookings, salon.extras?.pause_reason);

  return (
    <div className="shell">
      <Garland />
      <main className="wrap">
        <SalonHeader salon={branch} extras={salon.extras} />

        {blocked ? (
          <div className="sheet">
            <div className="block">
              <div className="notice">
                <span className="notice__glyph" aria-hidden="true">
                  ✻
                </span>
                <div>
                  <span className="notice__title">{blocked.title}</span>
                  <p className="notice__text">{blocked.text}</p>
                </div>
              </div>
              {branch.public_phone && (
                <a
                  className="btn btn--green btn--block"
                  href={`tel:${branch.public_phone}`}
                  style={{ marginTop: '1.25rem' }}
                >
                  Call the salon
                </a>
              )}
            </div>
          </div>
        ) : (
          <BookingFlow
            slug={slug}
            branch={branch}
            extras={salon.extras}
            services={services}
            prefillPhone={phone ?? ''}
            rememberedPhone={rememberedPhone}
          />
        )}

        <Footer />
      </main>
    </div>
  );
}

function bookingBlockedReason(
  googleStatus: string | null | undefined,
  bookingEnabled: boolean,
  accepting: boolean | undefined,
  pauseReason: string | null | undefined
): { title: string; text: string } | null {
  if (googleStatus === 'CLOSED_PERMANENTLY') {
    return {
      title: 'Permanently closed',
      text: 'This salon has closed for good. Try another salon on Hivance.',
    };
  }
  if (!bookingEnabled) {
    return {
      title: 'Online booking is off',
      text: 'This salon takes bookings by phone. Give them a call and they will fit you in.',
    };
  }
  if (accepting === false) {
    return {
      title: 'Bookings paused',
      text: pauseReason ?? 'The salon has paused online bookings for a short while. Please check back soon.',
    };
  }
  return null;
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
