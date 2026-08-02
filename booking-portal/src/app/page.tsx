import type { Metadata } from 'next';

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
 *
 * Two audiences reach this URL, and the page is written for both: a customer who typed
 * the domain instead of following their salon's link, and an owner sizing Hivance up
 * before they pay for it. The customer needs one instruction; the owner needs to see the
 * product is composed. Neither needs a marketing page.
 */
export const metadata: Metadata = {
  title: 'Hivance Bookings',
  description:
    'Book your next salon appointment in under a minute. Ask your salon for their booking link.',
};

/**
 * Three facts about how a booking link works — a definition list, not numbered steps.
 * There is no sequence to follow here: these are properties of the link, and numbering
 * them would claim an order the content does not have.
 */
const FACTS = [
  {
    term: 'The link',
    desc: 'Every salon on Hivance has its own address. Ask them for it, or find it in their Instagram bio or on WhatsApp.',
  },
  {
    term: 'The menu',
    desc: 'Their real services at their real prices, with how long each one takes. Nothing is an estimate.',
  },
  {
    term: 'The time',
    desc: 'Only slots that are genuinely free. Confirm your number and the salon has your booking.',
  },
];

export default function HomePage() {
  return (
    <div className="shell" style={{ paddingBottom: 'var(--sp-8)' }}>
      <main className="wrap">
        <div className="home">
          <p className="home__eyebrow rise">Hivance Bookings</p>

          <h1 className="home__title rise" style={{ '--i': 1 } as React.CSSProperties}>
            Your salon, one link away
          </h1>

          <p className="home__lede rise" style={{ '--i': 2 } as React.CSSProperties}>
            This is where salons on Hivance take their bookings. Open your salon’s own link
            to see their menu, pick a time that suits you, and get a WhatsApp confirmation
            straight away.
          </p>

          <div className="home__card rise" style={{ '--i': 3 } as React.CSSProperties}>
            <p className="eyebrow">How a booking link works</p>

            <dl className="home__facts">
              {FACTS.map((fact) => (
                <div className="home__fact" key={fact.term}>
                  <dt className="home__fact-term">{fact.term}</dt>
                  <dd className="home__fact-desc">{fact.desc}</dd>
                </div>
              ))}
            </dl>
          </div>

          <p
            className="policy rise"
            style={{ marginTop: 'var(--sp-8)', '--i': 4 } as React.CSSProperties}
          >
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
