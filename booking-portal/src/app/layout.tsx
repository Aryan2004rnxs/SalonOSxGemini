import type { Metadata, Viewport } from 'next';
import { Bricolage_Grotesque, Inter_Tight, Newsreader } from 'next/font/google';

import './globals.css';

/**
 * Three faces, three jobs.
 *
 * Bricolage Grotesque — display. Used for the salon's name and section titles only, at
 * large optical sizes with tight tracking. It has enough width variation and enough
 * character in the terminals to feel drawn rather than defaulted, which is what a salon
 *'s own signage would be. Deliberately not a high-contrast editorial serif: that pairing
 * (cream ground, serif display, terracotta accent) is the current house style of every
 * generated booking page, and this one is meant to look like a studio made it.
 *
 * Inter Tight — everything a customer has to read accurately: prices, durations, times,
 * buttons, the wide-tracked caps eyebrows. Chosen over Inter proper for its tighter
 * default fit, which keeps ₹ amounts and tabular figures compact on a 320px screen.
 *
 * Newsreader italic — a guest, invited exactly twice: the tagline in the crown and the
 * owner's "about" pull-quote. Both are the salon speaking in its own voice, so they get
 * a different voice typographically. Anywhere else it would become decoration.
 */
/**
 * Requested as a variable font rather than as three static cuts. next/font rejects `axes`
 * alongside an explicit weight list, and the optical-size axis is the reason this face was
 * chosen: the salon's name renders at up to 60px and section titles at 22px, and `opsz`
 * is what keeps the large setting from looking like a small one scaled up. Browsers apply
 * it automatically via font-optical-sizing, so nothing downstream has to ask for it.
 */
const bricolage = Bricolage_Grotesque({
  subsets: ['latin'],
  weight: 'variable',
  axes: ['opsz'],
  variable: '--font-bricolage',
  display: 'swap',
});

const interTight = Inter_Tight({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-inter-tight',
  display: 'swap',
});

const newsreader = Newsreader({
  subsets: ['latin'],
  weight: ['400'],
  style: ['italic'],
  variable: '--font-newsreader',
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
  // Matches the crown, which is what sits under the status bar at the top of the page.
  themeColor: '#17130f',
  width: 'device-width',
  initialScale: 1,
  // Zoom is left enabled on purpose: locking it out is an accessibility failure,
  // and this audience includes people who need to pinch-zoom prices.
  maximumScale: 5,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  // The font variable classes go on <html>, not <body>. globals.css declares
  // --display/--body/--quote on :root (which IS html), so if the font variables were
  // only defined on body they would be out of scope there — --display would resolve to
  // an invalid value and every element would silently fall back to the browser's
  // default serif.
  return (
    <html
      lang="en-IN"
      className={`${bricolage.variable} ${interTight.variable} ${newsreader.variable}`}
    >
      <body>{children}</body>
    </html>
  );
}
