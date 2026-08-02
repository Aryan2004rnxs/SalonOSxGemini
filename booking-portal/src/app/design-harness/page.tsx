import { notFound } from 'next/navigation';

import BookingFlow from '@/components/BookingFlow';
import Gallery from '@/components/Gallery';
import SalonHeader from '@/components/SalonHeader';
import VisitDetails from '@/components/VisitDetails';
import type { Photo } from '@/lib/media';
import type { HoursRow, OfferRow, SalonExtras, SalonRow, ServiceRow } from '@/lib/types';

/**
 * DESIGN HARNESS — development only.
 *
 * Renders the real page components against fixture data, so the layout, the offer note,
 * the stub bar and the grouped menu can be reviewed and screenshotted without a database.
 * scripts/shoot.mjs and scripts/check-a11y.mjs both drive this route.
 *
 * 404s outside development. The fixtures name a salon that does not exist at an address
 * that is not real; served publicly it would be a fake shopfront on the booking domain,
 * indexable and indistinguishable from a genuine one. `notFound()` is used rather than a
 * robots rule because "please do not look" is not the same as "not there".
 */

export const metadata = {
  title: 'Design harness',
  robots: { index: false, follow: false },
};

const SALON: SalonRow = {
  kind: 'BRANCH',
  branch_id: '11111111-1111-1111-1111-111111111111',
  org_id: '22222222-2222-2222-2222-222222222222',
  slug: 'the-mirror-room',
  org_name: 'The Mirror Room',
  branch_name: 'Main Branch',
  display_name: 'The Mirror Room',
  tagline: 'A quiet room, good light, and forty years of scissors between us.',
  about:
    'We opened on Law College Road in 1998 with two chairs and one dryer. Everything since has been the same idea done more carefully: unhurried appointments, colour mixed for your hair and not for a chart, and a cup of chai while you wait.',
  salon_type: 'UNISEX',
  public_phone: '9876543210',
  whatsapp_number: '9876543210',
  address_line1: '4 Sunbeam Chambers, Law College Road',
  address_line2: 'Above the bookshop',
  landmark: 'Roopali Corner',
  city: 'Pune',
  state: 'Maharashtra',
  pincode: '411004',
  latitude: 18.5145,
  longitude: 73.8305,
  google_maps_url: null,
  google_rating: 4.8,
  google_review_count: 1247,
  logo_url: null,
  cover_image_url: 'https://images.unsplash.com/photo-1560066984-138dadb4c035?w=1200&q=70',
  gallery_urls: [
    'https://images.unsplash.com/photo-1522337360788-8b13dee7a37e?w=800&q=70',
    'https://images.unsplash.com/photo-1521590832167-7bcbfaa6381f?w=800&q=70',
    'https://images.unsplash.com/photo-1600948836101-f9ffda59d250?w=800&q=70',
  ],
  google_photos: null,
  instagram_url: 'https://instagram.com/themirrorroom',
  facebook_url: null,
  website_url: null,
  amenities: ['AC', 'PARKING', 'CARD_PAYMENT', 'WHEELCHAIR_ACCESSIBLE', 'WIFI'],
  is_booking_enabled: true,
  require_otp: true,
  cancellation_policy:
    'Please give us four hours’ notice if you need to cancel. Colour appointments hold a chair for two hours, so late cancellations cost us the slot.',
} as SalonRow;

const EXTRAS: SalonExtras = {
  locality: 'Law College Road',
  timezone: 'Asia/Kolkata',
  chair_count: 6,
  is_accepting_bookings: true,
  pause_reason: null,
  google_business_status: 'OPERATIONAL',
} as SalonExtras;

const SERVICES: ServiceRow[] = [
  { id: 's1', name: 'Haircut & finish', default_price: 900, duration_minutes: 45, category: 'HAIR' },
  { id: 's2', name: 'Wash, cut & blow-dry', default_price: 1400, duration_minutes: 75, category: 'HAIR' },
  { id: 's3', name: 'Fringe trim', default_price: 250, duration_minutes: 15, category: 'HAIR' },
  { id: 's4', name: 'Global colour', default_price: 4200, duration_minutes: 150, category: 'COLOUR' },
  { id: 's5', name: 'Root touch-up', default_price: 1800, duration_minutes: 75, category: 'COLOUR' },
  { id: 's6', name: 'Balayage', default_price: 6500, duration_minutes: 210, category: 'COLOUR' },
  { id: 's7', name: 'Hydrating facial', default_price: 2400, duration_minutes: 60, category: 'SKIN' },
  { id: 's8', name: 'Threading — brows', default_price: 150, duration_minutes: 15, category: 'SKIN' },
  { id: 's9', name: 'Gel manicure', default_price: 1200, duration_minutes: 60, category: 'NAILS' },
  { id: 's10', name: 'Beard sculpt', default_price: 500, duration_minutes: 30, category: 'GROOMING' },
  { id: 's11', name: 'Head massage', default_price: 700, duration_minutes: 30, category: null },
];

const OFFERS: OfferRow[] = [
  {
    offer_id: 'o1',
    campaign_id: 'c1',
    title: 'Monsoon colour offer',
    discount_type: 'PERCENTAGE',
    discount_value: 20,
    applies_to_all_services: false,
    service_ids: ['s4', 's5', 's6'],
    is_personal: false,
  },
  {
    offer_id: 'o2',
    campaign_id: 'c2',
    title: 'Thank you for six visits',
    discount_type: 'FLAT',
    discount_value: 300,
    applies_to_all_services: true,
    service_ids: [],
    is_personal: true,
  },
];

const HOURS: HoursRow[] = [
  { day_of_week: 1, day_label: 'Monday', open_time: null, close_time: null, is_closed: true },
  { day_of_week: 2, day_label: 'Tuesday', open_time: '10:00:00', close_time: '20:00:00', is_closed: false },
  { day_of_week: 3, day_label: 'Wednesday', open_time: '10:00:00', close_time: '20:00:00', is_closed: false },
  { day_of_week: 4, day_label: 'Thursday', open_time: '10:00:00', close_time: '20:00:00', is_closed: false },
  { day_of_week: 5, day_label: 'Friday', open_time: '10:00:00', close_time: '21:00:00', is_closed: false },
  { day_of_week: 6, day_label: 'Saturday', open_time: '09:00:00', close_time: '21:00:00', is_closed: false },
  { day_of_week: 0, day_label: 'Sunday', open_time: '09:00:00', close_time: '18:00:00', is_closed: false },
];

const PHOTOS: Photo[] = [
  { url: SALON.cover_image_url!, attribution: null },
  { url: 'https://images.unsplash.com/photo-1522337360788-8b13dee7a37e?w=800&q=70', attribution: null },
  { url: 'https://images.unsplash.com/photo-1521590832167-7bcbfaa6381f?w=800&q=70', attribution: null },
  { url: 'https://images.unsplash.com/photo-1600948836101-f9ffda59d250?w=800&q=70', attribution: 'Ananya R' },
];

export default function DesignHarness() {
  if (process.env.NODE_ENV === 'production') notFound();

  return (
    <div className="shell">
      <SalonHeader salon={SALON} extras={EXTRAS} cover={PHOTOS[0]} />

      <main>
        <div className="wrap">
          <BookingFlow
            slug="the-mirror-room"
            branch={SALON}
            extras={EXTRAS}
            services={SERVICES}
            offers={OFFERS}
            prefillPhone=""
            rememberedPhone=""
          />
        </div>

        <Gallery photos={PHOTOS} />

        <div className="wrap">
          <VisitDetails salon={SALON} extras={EXTRAS} hours={HOURS} todayIso="2026-08-03" />
          <p className="footer">
            Booked with{' '}
            <a href="https://hivance.app" target="_blank" rel="noopener noreferrer">
              Hivance
            </a>
          </p>
        </div>
      </main>
    </div>
  );
}
