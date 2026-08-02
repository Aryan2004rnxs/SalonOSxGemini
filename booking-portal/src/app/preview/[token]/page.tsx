import { notFound } from 'next/navigation';

import Gallery from '@/components/Gallery';
import SalonHeader from '@/components/SalonHeader';
import VisitDetails from '@/components/VisitDetails';
import { todayInTimezone } from '@/lib/dates';
import { allPhotos, heroPhoto } from '@/lib/media';
import { groupByCategory } from '@/lib/menu';
import { getHours, getSalonByPreviewToken, getServices } from '@/lib/salon';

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
 *
 * Everything that does not submit anything IS shown, though — the crown, the photographs,
 * the grouped menu, the hours, the contact block. The owner is checking their shopfront,
 * and a preview that omits half of it cannot answer the question they came with. Offers
 * are the one exception: get_public_offers() resolves per customer, and there is no
 * customer here.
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

  const branch = salon.primary;

  // resolve_booking_preview_token() always resolves one specific branch — a preview token
  // is minted from Booking Setup for the branch you are editing, never for an org — so
  // this never needs BranchPicker's multi-location case.
  const [services, hours] = await Promise.all([
    getServices(branch.branch_id),
    getHours(branch.branch_id),
  ]);

  const timezone = salon.extras?.timezone ?? 'Asia/Kolkata';

  return (
    <div className="shell" style={{ paddingBottom: 'var(--sp-8)' }}>
      <SalonHeader salon={branch} extras={salon.extras} cover={heroPhoto(branch)} />

      <main>
        <div className="wrap">
          <div className="card card--lifted">
            <section className="section">
              <PreviewBanner />
            </section>

            <PreviewMenu services={services} />
          </div>
        </div>

        <Gallery photos={allPhotos(branch)} />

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
 * The menu as a customer will see it — same grouping, same order — but as text rather
 * than buttons. Nothing here is pressable, so there is no way to mistake it for the live
 * form and no way for a test tap to create an appointment.
 */
function PreviewMenu({ services }: { services: Awaited<ReturnType<typeof getServices>> }) {
  const groups = groupByCategory(services);

  return (
    <section className="section" aria-labelledby="h-preview-services">
      <div className="section__head">
        <h2 className="section__title" id="h-preview-services">
          Your menu
        </h2>
        <span className="section__hint">
          {services.length > 0
            ? `${services.length} ${services.length === 1 ? 'service' : 'services'}`
            : null}
        </span>
      </div>

      {services.length === 0 ? (
        <div className="notice notice--quiet">
          <span className="notice__title">No services published yet</span>
          <p className="notice__text">
            Add services in Settings → Services. Each one needs a price and a duration
            before it can appear here.
          </p>
        </div>
      ) : (
        <div className="menu">
          {groups.map((group) => (
            <div className="menu__group" key={group.key}>
              {groups.length > 1 && <p className="menu__heading">{group.label}</p>}

              <ul className="plain-list">
                {group.services.map((s) => (
                  <li className="line" key={s.id}>
                    <span className="line__body">
                      <span className="line__name">{s.name}</span>
                      <span className="line__meta">{s.duration_minutes} min</span>
                    </span>
                    <span className="line__price">
                      ₹{s.default_price.toLocaleString('en-IN')}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function PreviewBanner() {
  return (
    <div className="notice notice--quiet">
      <span className="notice__title">Preview mode</span>
      <p className="notice__text">
        This is how your page will look to customers. The link expires in 15 minutes and
        isn’t indexed or shared — booking is switched off here, so a test tap can’t create a
        real appointment.
      </p>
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
