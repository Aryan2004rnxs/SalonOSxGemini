import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import BookingFlow from '@/components/BookingFlow';
import BranchPicker from '@/components/BranchPicker';
import Gallery from '@/components/Gallery';
import SalonHeader from '@/components/SalonHeader';
import VisitDetails from '@/components/VisitDetails';
import { todayInTimezone } from '@/lib/dates';
import { allPhotos, heroPhoto } from '@/lib/media';
import { getRememberedPhone } from '@/lib/phone-session';
import {
  getHours,
  getOffers,
  getSalonBySlug,
  getServices,
  salonDisplayName,
  shortAddress,
} from '@/lib/salon';
import type { SalonRow } from '@/lib/types';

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
      // No stub bar on this screen, so the space the shell reserves for it is not needed.
      <div className="shell" style={{ paddingBottom: 'var(--sp-8)' }}>
        <SalonHeader
          salon={chainHeaderRow(salon.primary)}
          extras={null}
          cover={heroPhoto(salon.primary)}
        />
        <main>
          <div className="wrap">
            <BranchPicker branches={salon.branches} />
            <Footer />
          </div>
        </main>
      </div>
    );
  }

  const branch = salon.primary;

  // Read the signed httpOnly verification cookie on the server. The browser cannot see
  // it, so a returning customer's "already verified" state is server-asserted only.
  const rememberedPhone = (await getRememberedPhone()) ?? '';

  /**
   * Offers are resolved with the REMEMBERED phone only — never with the ?phone= query
   * parameter.
   *
   * A personal offer is evidence that a number belongs to a customer of this salon.
   * Resolving offers for any phone in the URL would turn this page into an oracle for
   * "is this number a customer here?", which is exactly what get_public_offers() is
   * written to avoid leaking. The cookie is signed and server-verified, so a personal
   * offer only ever reaches the person who proved the number by SMS.
   */
  const [services, offers, hours] = await Promise.all([
    getServices(branch.branch_id),
    getOffers(branch.branch_id, rememberedPhone || null),
    getHours(branch.branch_id),
  ]);

  const photos = allPhotos(branch);
  const timezone = salon.extras?.timezone ?? 'Asia/Kolkata';

  // Booking closed for a reason the customer should see up front, rather than after
  // they have picked services and hit an empty slot grid.
  const blocked = bookingBlockedReason(salon.extras?.google_business_status, branch.is_booking_enabled, salon.extras?.is_accepting_bookings, salon.extras?.pause_reason);

  return (
    // When booking is blocked there is no stub bar, so the space reserved for it would
    // leave a gap under the footer.
    <div className="shell" style={blocked ? { paddingBottom: 'var(--sp-8)' } : undefined}>
      <SalonHeader salon={branch} extras={salon.extras} cover={heroPhoto(branch)} />

      <main>
        <div className="wrap">
          {blocked ? (
            <div className="card card--lifted">
              <section className="section">
                <div className="notice">
                  <span className="notice__title">{blocked.title}</span>
                  <p className="notice__text">{blocked.text}</p>
                </div>

                {branch.public_phone && (
                  <a
                    className="btn btn--primary btn--block"
                    href={`tel:${branch.public_phone}`}
                    style={{ marginTop: 'var(--sp-5)' }}
                  >
                    Call the salon
                  </a>
                )}
              </section>
            </div>
          ) : (
            <BookingFlow
              slug={slug}
              branch={branch}
              extras={salon.extras}
              services={services}
              offers={offers}
              prefillPhone={phone ?? ''}
              rememberedPhone={rememberedPhone}
            />
          )}
        </div>

        {/* Full-bleed, so the strip can run off the right edge — hence outside .wrap. */}
        <Gallery photos={photos} />

        <div className="wrap">
          <VisitDetails
            salon={branch}
            extras={salon.extras}
            hours={hours}
            todayIso={todayInTimezone(timezone)}
          />
          <Footer />
        </div>
      </main>
    </div>
  );
}

/**
 * A neutral header row for the multi-branch picker screen.
 *
 * get_public_salon_by_slug()'s ORG-slug branch fills `display_name`, `tagline`,
 * `public_phone`, address, amenities and rating with ONE branch's own data — correct for
 * the picker list below, where each row must say "Baner" / "Kothrud" to be useful, but
 * wrong for the crown above it, which represents the whole chain. Passing that row
 * straight to SalonHeader made the banner show whichever branch happened to sort first
 * alphabetically (its name, its tagline, its phone number) as if it belonged to Texture
 * itself.
 *
 * Strips every branch-specific field so the header falls back to the org's own identity
 * (salonDisplayName reads org_name when display_name is null) and shows nothing that
 * would misrepresent one location as the whole salon.
 */
function chainHeaderRow(row: SalonRow): SalonRow {
  return {
    ...row,
    display_name: null,
    tagline: null,
    public_phone: null,
    whatsapp_number: null,
    address_line1: null,
    address_line2: null,
    landmark: null,
    city: null,
    state: null,
    pincode: null,
    latitude: null,
    longitude: null,
    google_maps_url: null,
    google_rating: null,
    google_review_count: null,
    amenities: null,
  };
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
