import type { MetadataRoute } from 'next';

/**
 * Salon pages should be indexable — a customer googling "Trance Salon booking" landing
 * on the real booking page is exactly the point, and it is free local SEO for the salon.
 *
 * API routes are disallowed: they are POST-only and there is nothing to crawl.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/'],
      },
    ],
  };
}
