import type { Metadata, Viewport } from 'next';
import { Alegreya, Karla } from 'next/font/google';

import './globals.css';

/**
 * Alegreya for display — a Spanish-rooted humanist serif with real calligraphic
 * warmth. Chosen over the usual editorial serifs because its italic is genuinely
 * beautiful and carries the "neighbourhood parlour" register without nostalgia.
 * Karla for body — a grotesque with slightly quirky letterforms that keep numerals
 * and prices legible at small sizes on cheap Android screens.
 */
const alegreya = Alegreya({
  subsets: ['latin'],
  weight: ['400', '500', '700', '800'],
  style: ['normal', 'italic'],
  variable: '--font-alegreya',
  display: 'swap',
});

const karla = Karla({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-karla',
  display: 'swap',
});

function getMetadataBase() {
  try {
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://booking.hivance.app';
    return new URL(siteUrl.startsWith('http') ? siteUrl : `https://${siteUrl}`);
  } catch (e) {
    return new URL('https://booking.hivance.app');
  }
}

export const metadata: Metadata = {
  title: {
    default: 'Hivance Bookings',
    template: '%s · Hivance Bookings',
  },
  description: 'Book your next salon appointment in under a minute.',
  metadataBase: getMetadataBase(),
  openGraph: {
    type: 'website',
    siteName: 'Hivance Bookings',
  },
  robots: {
    index: true,
    follow: true,
  },
};

export const viewport: Viewport = {
  themeColor: '#fff9ef',
  width: 'device-width',
  initialScale: 1,
  // Zoom is left enabled on purpose: locking it out is an accessibility failure,
  // and this audience includes people who need to pinch-zoom prices.
  maximumScale: 5,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  // The font variable classes go on <html>, not <body>. globals.css declares
  // --display/--body on :root (which IS html), so if the font variables were only
  // defined on body they would be out of scope there — --display would resolve to
  // an invalid value and every element would silently fall back to the browser's
  // default serif.
  return (
    <html lang="en-IN" className={`${alegreya.variable} ${karla.variable}`}>
      <body>{children}</body>
    </html>
  );
}
