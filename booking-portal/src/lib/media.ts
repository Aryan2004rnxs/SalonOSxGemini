import type { SalonRow } from './types';

/**
 * Photography, safely.
 *
 * salon_profiles.gallery_urls and .google_photos are JSONB columns, so what arrives here
 * is `unknown` — it may be an array of strings, an array of objects, a JSON string that
 * was double-encoded somewhere, or null. A page that renders <img src={x}> straight off a
 * JSONB column breaks the moment one row was written by a different code path, and on a
 * booking page a broken image is worse than no image at all.
 *
 * Everything below therefore treats malformed data as absent. No throwing, no partial
 * rendering — a photo either resolves to a usable https URL or it does not exist.
 */

export type Photo = {
  url: string;
  /** Required by the Google Maps Platform terms when the source is google_photos. */
  attribution: string | null;
};

/**
 * Only http(s) survives. This is the actual security check in this file: these strings
 * come from a database column, and `javascript:` in an <img src> is inert but the same
 * value flows into an <a href> for the lightbox in some designs. Rejecting by scheme up
 * front means no downstream consumer has to remember.
 */
function isSafeUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return false;
  return /^https?:\/\//i.test(trimmed);
}

/** JSONB that may have been stored as a JSON string rather than a real array. */
function toArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function dedupe(photos: Photo[]): Photo[] {
  const seen = new Set<string>();
  return photos.filter((p) => {
    if (seen.has(p.url)) return false;
    seen.add(p.url);
    return true;
  });
}

/**
 * The owner's own gallery — uploaded to the salon-media bucket from Booking Setup.
 *
 * This is the real gallery. It is theirs, it has no usage restrictions, and it is what we
 * show first and largest. Accepts both a bare array of URLs and an array of
 * `{ url }` objects, because ProfileTab has written both shapes over the project's life.
 */
export function galleryPhotos(salon: SalonRow): Photo[] {
  const photos = toArray(salon.gallery_urls).flatMap<Photo>((entry) => {
    if (isSafeUrl(entry)) return [{ url: entry.trim(), attribution: null }];
    if (entry && typeof entry === 'object') {
      const url = (entry as { url?: unknown }).url;
      if (isSafeUrl(url)) return [{ url: url.trim(), attribution: null }];
    }
    return [];
  });
  return dedupe(photos);
}

/**
 * Google Places photos — a TTL-bounded cache of photo references plus attribution
 * (migration 002a), never mirrored files.
 *
 * Supplementary on purpose. Google's terms require the attribution to travel with the
 * image, so a photo whose attribution we cannot produce is dropped rather than shown
 * bare: showing it would be a terms violation, and it is only ever a nice-to-have.
 */
export function googlePhotos(salon: SalonRow): Photo[] {
  const photos = toArray(salon.google_photos).flatMap<Photo>((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const record = entry as { url?: unknown; attribution?: unknown };
    if (!isSafeUrl(record.url)) return [];
    const attribution =
      typeof record.attribution === 'string' && record.attribution.trim().length > 0
        ? record.attribution.trim()
        : null;
    if (!attribution) return [];
    return [{ url: record.url.trim(), attribution }];
  });
  return dedupe(photos);
}

/**
 * Every photo the page can show, best first.
 *
 * Order is a deliberate hierarchy: the cover (the owner's chosen first impression), then
 * their gallery, then Google's. Capped, because a salon that uploaded 30 photos should not
 * cost a customer on a metered connection 30 downloads before they can pick a haircut.
 */
export function allPhotos(salon: SalonRow, limit = 8): Photo[] {
  const cover = isSafeUrl(salon.cover_image_url)
    ? [{ url: salon.cover_image_url.trim(), attribution: null }]
    : [];
  return dedupe([...cover, ...galleryPhotos(salon), ...googlePhotos(salon)]).slice(0, limit);
}

/** The one image for the header band, or null when the salon has uploaded nothing. */
export function heroPhoto(salon: SalonRow): Photo | null {
  return allPhotos(salon, 1)[0] ?? null;
}

/** Logo, only if it is a URL we would actually load. */
export function logoUrl(salon: SalonRow): string | null {
  return isSafeUrl(salon.logo_url) ? salon.logo_url.trim() : null;
}

/**
 * The salon's own links, as a customer would use them.
 *
 * Instagram is first because for an Indian salon it is the portfolio — it is where a
 * customer decides whether they like the work. The website, if any, is usually less
 * current than the Instagram.
 */
export type SocialLink = { label: string; href: string };

export function socialLinks(salon: SalonRow): SocialLink[] {
  return [
    { label: 'Instagram', href: salon.instagram_url },
    { label: 'Facebook', href: salon.facebook_url },
    { label: 'Website', href: salon.website_url },
  ].flatMap<SocialLink>(({ label, href }) =>
    isSafeUrl(href) ? [{ label, href: href.trim() }] : []
  );
}
