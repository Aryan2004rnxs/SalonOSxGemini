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
      {salon.logo_url && (
        // eslint-disable-next-line @next/next/no-img-element -- arbitrary Supabase Storage URL, no remote-pattern config
        <img className="salon__logo" src={salon.logo_url} alt={`${name} logo`} width={64} height={64} />
      )}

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
      </div>

      {/* Amenities get their own highlighted style — they're a reason to choose this
          salon, not a neutral fact, so they should read as distinct from the info pills
          above and the action buttons below. */}
      {(salon.amenities ?? []).length > 0 && (
        <div className="salon__amenities">
          {(salon.amenities ?? []).slice(0, 3).map((a) => (
            <span className="amenity-pill" key={a}>
              <span className="amenity-pill__tick" aria-hidden="true">
                ✓
              </span>
              {amenityLabel(a)}
            </span>
          ))}
        </div>
      )}

      {(mapsHref || salon.public_phone) && (
        <div className="salon__actions">
          {mapsHref && (
            <a className="btn btn--ghost btn--sm" href={mapsHref} target="_blank" rel="noopener noreferrer">
              Directions ↗
            </a>
          )}

          {salon.public_phone && (
            <a className="btn btn--ghost btn--sm" href={`tel:${salon.public_phone}`}>
              ☎ Call
            </a>
          )}
        </div>
      )}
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
