import type { Metadata } from 'next';

import Garland from '@/components/Garland';

/**
 * Portal home.
 *
 * Deliberately NOT a salon directory. A directory needs a public list of every salon,
 * which means an endpoint that enumerates tenants — and after migration 002d closed the
 * anon read holes, that is exactly the kind of surface we do not want back. Salons share
 * their own link; this page exists to explain what to do if someone lands here bare.
 *
 * If a searchable directory is wanted later, it should be an opt-in flag per salon
 * (`salon_profiles.list_publicly`) rather than an implicit consequence of publishing.
 */
export const metadata: Metadata = {
  title: 'Hivance Bookings',
  description:
    'Book your next salon appointment in under a minute. Ask your salon for their booking link.',
};

export default function HomePage() {
  return (
    <div className="shell" style={{ paddingBottom: '2rem' }}>
      <Garland />

      <main className="wrap">
        <div className="home">
          <h1 className="home__title">Book your salon in under a minute</h1>
          <p className="home__lede">
            Your salon has a Hivance link. Open it to see their menu, pick a time that
            suits you, and get a WhatsApp confirmation straight away.
          </p>

          <div className="home__card">
            <h2 className="block__title" style={{ marginBottom: '1.25rem' }}>
              How it works
            </h2>
            <ol className="home__how">
              <li className="home__step">
                <span className="home__num">1</span>
                <p className="home__step-text">
                  Ask your salon for their booking link, or find it on their WhatsApp or
                  Instagram.
                </p>
              </li>
              <li className="home__step">
                <span className="home__num">2</span>
                <p className="home__step-text">
                  Choose your services. We show the real price and how long it takes.
                </p>
              </li>
              <li className="home__step">
                <span className="home__num">3</span>
                <p className="home__step-text">
                  Pick a time from the slots that are genuinely free, confirm your number,
                  and you’re done.
                </p>
              </li>
            </ol>
          </div>

          <p className="field__help" style={{ marginTop: '1.75rem' }}>
            Run a salon?{' '}
            <a href="https://hivance.app" target="_blank" rel="noopener noreferrer">
              See how Hivance works
            </a>
          </p>
        </div>

        <p className="footer">
          <a href="https://hivance.app" target="_blank" rel="noopener noreferrer">
            Hivance
          </a>
        </p>
      </main>
    </div>
  );
}
