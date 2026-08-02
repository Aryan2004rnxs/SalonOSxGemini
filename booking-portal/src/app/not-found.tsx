import Link from 'next/link';

/**
 * 404 — most often reached by a mistyped or outdated salon link, or a salon whose
 * profile is still in DRAFT (get_public_salon_by_slug filters on is_published, so an
 * unpublished salon is indistinguishable from a missing one, by design).
 *
 * The copy therefore does not claim the salon does not exist — it says we could not
 * open this link, and offers the two things that actually help.
 */
export default function NotFound() {
  return (
    <div className="shell" style={{ paddingBottom: 'var(--sp-8)' }}>
      <main className="wrap">
        <div className="home">
          <p className="home__eyebrow rise">Link not found</p>

          <h1 className="home__title rise" style={{ '--i': 1 } as React.CSSProperties}>
            We couldn’t open this link
          </h1>

          <p className="home__lede rise" style={{ '--i': 2 } as React.CSSProperties}>
            The link may be mistyped, or the salon may not be taking online bookings yet.
          </p>

          <div className="home__card rise" style={{ '--i': 3 } as React.CSSProperties}>
            <div className="notice notice--quiet">
              <span className="notice__title">What to try</span>
              <p className="notice__text">
                Check the link against the one your salon sent you — a single wrong
                character is enough. If it still won’t open, call the salon and book
                directly; they can also resend their link on WhatsApp.
              </p>
            </div>

            <Link
              className="btn btn--primary btn--block"
              href="/"
              style={{ marginTop: 'var(--sp-5)' }}
            >
              Go to Hivance Bookings
            </Link>
          </div>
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
