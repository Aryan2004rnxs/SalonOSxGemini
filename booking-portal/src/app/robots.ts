import type { MetadataRoute } from 'next';

/**
 * Salon pages should be indexable — a customer googling "Trance Salon booking" landing
 * on the real booking page is exactly the point, and it is free local SEO for the salon.
 *
 * Everything else here is disallowed:
 *
 *   /api/      POST-only; nothing to crawl.
 *   /m/        a manage token IS a credential (migration 014). A crawled URL becomes a
 *              cached URL, and a cached URL is a live capability sitting in an index. The
 *              pages also carry robots: noindex individually — belt and braces, because
 *              these two mechanisms fail differently.
 *   /r/        a receipt token (migration 015). Weaker than a manage token — read-only, one
 *              bill — but an indexed bill is somebody's spending in a search result.
 *   /preview/  the owner's unpublished-page preview (migration 007), same reasoning.
 *   /bookings  personal visit history behind an SMS gate; a crawler sees only the form,
 *              but the URL should not advertise itself either.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/', '/m/', '/r/', '/preview/', '/bookings'],
      },
    ],
  };
}
