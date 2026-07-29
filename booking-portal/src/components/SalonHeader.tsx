import type { SalonRow, SalonExtras } from '@/lib/types';
import { salonDisplayName, shortAddress } from '@/lib/salon';

/**
 * The salon's identity, centred. Deliberately not a photo hero: most Indian salons have
 * no usable cover image, and a broken or generic stock photo reads worse than confident
 * typography. When the owner does upload a cover, it appears as a slim band rather than
 * a full-bleed hero, so the salon name stays the loudest thing on the page.
 */
export default function SalonHeader({
  salon,
  extras,
}: {
  salon: SalonRow;
  extras: SalonExtras | null;
}) {
  const name = salonDisplayName(salon);
  const where = [extras?.locality, salon.city].filter(Boolean).join(' · ');
  const address = shortAddress(salon);

  const mapsHref =
    salon.google_maps_url ??
    (salon.latitude && salon.longitude
      ? `https://www.google.com/maps/search/?api=1&query=${salon.latitude},${salon.longitude}`
      : address
        ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${name} ${address}`)}`
        : null);

  return (
    <header className="salon">
      {where && <p className="salon__locality">{where}</p>}

      <h1 className="salon__name">{name}</h1>

      {salon.tagline && <p className="salon__tagline">{salon.tagline}</p>}

      <div className="salon__meta">
        {/* Google rating is the single strongest trust signal for a first-time customer,
            so it gets the only filled pill. */}
        {salon.google_rating != null && (
          <span className="pill pill--rating">
            ★ {salon.google_rating.toFixed(1)}
            {salon.google_review_count ? ` · ${salon.google_review_count} reviews` : ''}
          </span>
        )}

        {salon.salon_type && <span className="pill">{titleCase(salon.salon_type)}</span>}

        {extras?.chair_count ? (
          <span className="pill">
            {extras.chair_count} {extras.chair_count === 1 ? 'station' : 'stations'}
          </span>
        ) : null}

        {(salon.amenities ?? []).slice(0, 3).map((a) => (
          <span className="pill" key={a}>
            {amenityLabel(a)}
          </span>
        ))}

        {mapsHref && (
          <a className="pill pill--link" href={mapsHref} target="_blank" rel="noopener noreferrer">
            Directions ↗
          </a>
        )}

        {salon.public_phone && (
          <a className="pill pill--link" href={`tel:${salon.public_phone}`}>
            Call
          </a>
        )}
      </div>
    </header>
  );
}

function titleCase(value: string): string {
  return value.charAt(0) + value.slice(1).toLowerCase();
}

/** Amenity codes are stored as SCREAMING_SNAKE; render them as words a customer reads. */
function amenityLabel(code: string): string {
  const known: Record<string, string> = {
    AC: 'AC',
    PARKING: 'Parking',
    CARD_PAYMENT: 'Card & UPI',
    WHEELCHAIR_ACCESSIBLE: 'Step-free access',
    WIFI: 'Wi-Fi',
    KIDS_FRIENDLY: 'Good with kids',
    WOMEN_ONLY_AREA: 'Women-only area',
  };
  return known[code] ?? titleCase(code.replace(/_/g, ' '));
}
