import { formatTime } from '@/lib/dates';
import { socialLinks } from '@/lib/media';
import { shortAddress } from '@/lib/salon';
import type { HoursRow, SalonExtras, SalonRow } from '@/lib/types';

/**
 * Everything a customer checks after they have decided to book but before they leave the
 * house: the salon's own description, the week's hours, the address, how to reach them,
 * and what happens if they need to cancel.
 *
 * Positioned below the booking card on purpose. These answer second-order questions, and
 * putting them above the menu would make a stranger read a page before they could act on
 * it. Each block renders only if the owner has filled it in.
 */
export default function VisitDetails({
  salon,
  extras,
  hours,
  todayIso,
}: {
  salon: SalonRow;
  extras: SalonExtras | null;
  hours: HoursRow[];
  /** Today in the salon's timezone, so "today" in the hours list is the salon's today. */
  todayIso: string;
}) {
  const address = shortAddress(salon);
  const fullAddress = [
    salon.address_line1,
    salon.address_line2,
    salon.landmark ? `Near ${salon.landmark}` : null,
    [extras?.locality, salon.city].filter(Boolean).join(', ') || null,
    [salon.state, salon.pincode].filter(Boolean).join(' ') || null,
  ]
    .map((p) => p?.trim())
    .filter((p): p is string => Boolean(p));

  const socials = socialLinks(salon);
  const todayDow = dayOfWeek(todayIso);

  const hasAnything =
    Boolean(salon.about?.trim()) ||
    hours.length > 0 ||
    fullAddress.length > 0 ||
    Boolean(salon.public_phone || salon.whatsapp_number) ||
    socials.length > 0 ||
    Boolean(salon.cancellation_policy?.trim());

  if (!hasAnything) return null;

  return (
    <div className="visit">
      {salon.about?.trim() && (
        <section className="visit__block" aria-labelledby="h-about">
          <p className="eyebrow" id="h-about">
            About the salon
          </p>
          {/* The owner's own words, in the guest italic. Their voice, not ours. */}
          <p className="about">{salon.about.trim()}</p>
        </section>
      )}

      {hours.length > 0 && (
        <section className="visit__block" aria-labelledby="h-hours">
          <p className="eyebrow" id="h-hours">
            Opening hours
          </p>
          <dl className="hours">
            {hours.map((row) => {
              const isToday = row.day_of_week === todayDow;
              return (
                <div
                  className={`hours__row${isToday ? ' hours__row--today' : ''}${
                    row.is_closed ? ' hours__row--closed' : ''
                  }`}
                  key={row.day_of_week}
                >
                  <dt className="hours__day">
                    {row.day_label}
                    {isToday ? ' · today' : ''}
                  </dt>
                  <dd className="hours__time">{hoursLabel(row)}</dd>
                </div>
              );
            })}
          </dl>
        </section>
      )}

      {(fullAddress.length > 0 || salon.public_phone || salon.whatsapp_number) && (
        <section className="visit__block" aria-labelledby="h-find">
          <p className="eyebrow" id="h-find">
            Finding the salon
          </p>
          <div className="contact">
            {fullAddress.length > 0 && (
              <p className="contact__line">{fullAddress.join(' · ')}</p>
            )}
            {salon.public_phone && (
              <p className="contact__line">
                <a href={`tel:${salon.public_phone}`}>{salon.public_phone}</a>
              </p>
            )}
            {salon.whatsapp_number && salon.whatsapp_number !== salon.public_phone && (
              <p className="contact__line">
                <a
                  href={`https://wa.me/${salon.whatsapp_number.replace(/\D/g, '')}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  WhatsApp {salon.whatsapp_number}
                </a>
              </p>
            )}
          </div>
          {socials.length > 0 && (
            <ul className="socials">
              {socials.map((link) => (
                <li key={link.href}>
                  <a href={link.href} target="_blank" rel="noopener noreferrer">
                    {link.label}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {salon.cancellation_policy?.trim() && (
        <section className="visit__block" aria-labelledby="h-policy">
          <p className="eyebrow" id="h-policy">
            If your plans change
          </p>
          <p className="policy">{salon.cancellation_policy.trim()}</p>
        </section>
      )}

      {/* Deliberately absent when there is no address: a "Directions" link that searches
          for a salon name in an unknown city sends people to the wrong place. */}
      {address && salon.google_maps_url && (
        <a
          className="btn btn--ghost btn--sm"
          href={salon.google_maps_url}
          target="_blank"
          rel="noopener noreferrer"
          style={{ alignSelf: 'flex-start' }}
        >
          Open in Google Maps
        </a>
      )}
    </div>
  );
}

/**
 * "10:00 am – 8:00 pm", or "Closed".
 *
 * A row can be open with no times recorded — the owner marked the day open but never
 * filled the clock in. Saying "Open" is honest; inventing 9-to-5 is not.
 */
function hoursLabel(row: HoursRow): string {
  if (row.is_closed) return 'Closed';
  if (!row.open_time || !row.close_time) return 'Open';
  return `${formatTime(row.open_time)} – ${formatTime(row.close_time)}`;
}

/**
 * Day-of-week for a 'YYYY-MM-DD', matching Postgres's EXTRACT(DOW) — 0 = Sunday.
 *
 * Noon UTC so no timezone can shift the date across a boundary, per the discipline in
 * lib/dates.ts.
 */
function dayOfWeek(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!, 12)).getUTCDay();
}
