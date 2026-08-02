import { salonDisplayName, shortAddress } from '@/lib/salon';
import { logoUrl } from '@/lib/media';
import type { Photo } from '@/lib/media';
import type { SalonRow, SalonExtras } from '@/lib/types';

/**
 * The crown — an ink band carrying the salon's name at the largest size on the page.
 *
 * The cover photograph, when there is one, sits behind the type heavily dimmed: it is a
 * ground, not a picture. Photographs are shown as photographs in the gallery below.
 *
 * The geometry does not change when there is no cover. That is the point — most salons
 * on this platform have uploaded nothing, and the version without a photograph has to be
 * a composed page in its own right rather than a page with a hole in it. So the band is
 * always there, always ink, and the image is a layer on top of a design that already
 * worked without it.
 *
 * What appears here is only what a stranger weighs before deciding: the name, the salon's
 * own words, the Google rating, and the facts of getting through the door. Everything
 * else (hours, the full address, the policy) lives below the booking card, because it
 * only matters once they have decided.
 */
export default function SalonHeader({
  salon,
  extras,
  cover,
}: {
  salon: SalonRow;
  extras: SalonExtras | null;
  /** The cover image, already validated. Omit for the ink-only crown. */
  cover?: Photo | null;
}) {
  const name = salonDisplayName(salon);
  const where = [extras?.locality, salon.city].filter(Boolean).join(', ');
  const address = shortAddress(salon);
  const logo = logoUrl(salon);

  const mapsHref =
    salon.google_maps_url ??
    (salon.latitude && salon.longitude
      ? `https://www.google.com/maps/search/?api=1&query=${salon.latitude},${salon.longitude}`
      : address
        ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${name} ${address}`)}`
        : null);

  // Only the amenities a customer would change their plans over. AC and Wi-Fi are
  // assumed at this tier and listing them reads as a salon straining to fill a page.
  const amenities = (salon.amenities ?? [])
    .filter((a) => CONSEQUENTIAL.has(a))
    .slice(0, 3)
    .map(amenityLabel);

  return (
    <header className="crown">
      {cover && (
        <div className="crown__media" aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element -- arbitrary Supabase Storage / Google URL, no remote-pattern config */}
          <img src={cover.url} alt="" />
        </div>
      )}

      <div className="wrap crown__inner">
        {logo && (
          // eslint-disable-next-line @next/next/no-img-element -- arbitrary Supabase Storage URL, no remote-pattern config
          <img
            className="crown__logo rise"
            src={logo}
            alt={`${name} logo`}
            width={52}
            height={52}
          />
        )}

        {where && (
          <p className="crown__eyebrow rise" style={{ '--i': 1 } as React.CSSProperties}>
            {where}
          </p>
        )}

        <h1 className="crown__name rise" style={{ '--i': 2 } as React.CSSProperties}>
          {name}
        </h1>

        {salon.tagline && (
          <p className="crown__tagline rise" style={{ '--i': 3 } as React.CSSProperties}>
            {salon.tagline}
          </p>
        )}

        <div className="crown__facts rise" style={{ '--i': 4 } as React.CSSProperties}>
          {salon.google_rating != null && (
            <span className="crown__fact">
              <span className="crown__rating">★ {salon.google_rating.toFixed(1)}</span>
              {salon.google_review_count ? (
                <span className="crown__rating-count">
                  {salon.google_review_count.toLocaleString('en-IN')} Google reviews
                </span>
              ) : null}
            </span>
          )}

          {salon.salon_type && <span className="crown__fact">{titleCase(salon.salon_type)}</span>}

          {extras?.chair_count ? (
            <span className="crown__fact">
              {extras.chair_count} {extras.chair_count === 1 ? 'station' : 'stations'}
            </span>
          ) : null}
        </div>

        {amenities.length > 0 && (
          <ul className="crown__amenities rise" style={{ '--i': 5 } as React.CSSProperties}>
            {amenities.map((label) => (
              <li className="crown__amenity" key={label}>
                {label}
              </li>
            ))}
          </ul>
        )}

        {(mapsHref || salon.public_phone) && (
          <div className="crown__actions rise" style={{ '--i': 6 } as React.CSSProperties}>
            {mapsHref && (
              <a
                className="btn btn--onInk btn--sm"
                href={mapsHref}
                target="_blank"
                rel="noopener noreferrer"
              >
                Directions
              </a>
            )}

            {salon.public_phone && (
              <a className="btn btn--onInk btn--sm" href={`tel:${salon.public_phone}`}>
                Call the salon
              </a>
            )}
          </div>
        )}
      </div>
    </header>
  );
}

/**
 * Amenities that change a decision: where to park, whether you can get in, whether the
 * space is right for you. The rest (AC, Wi-Fi) are table stakes at this tier.
 */
const CONSEQUENTIAL = new Set([
  'PARKING',
  'WHEELCHAIR_ACCESSIBLE',
  'WOMEN_ONLY_AREA',
  'KIDS_FRIENDLY',
  'CARD_PAYMENT',
]);

function titleCase(value: string): string {
  return value.charAt(0) + value.slice(1).toLowerCase();
}

/** Amenity codes are stored as SCREAMING_SNAKE; render them as words a customer reads. */
export function amenityLabel(code: string): string {
  const known: Record<string, string> = {
    AC: 'Air conditioned',
    PARKING: 'Parking',
    CARD_PAYMENT: 'Card & UPI',
    WHEELCHAIR_ACCESSIBLE: 'Step-free access',
    WIFI: 'Wi-Fi',
    KIDS_FRIENDLY: 'Good with kids',
    WOMEN_ONLY_AREA: 'Women-only area',
  };
  return known[code] ?? titleCase(code.replace(/_/g, ' '));
}
