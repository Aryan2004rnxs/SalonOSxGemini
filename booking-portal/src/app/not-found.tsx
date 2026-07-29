import Link from 'next/link';

import Garland from '@/components/Garland';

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
    <div className="shell" style={{ paddingBottom: '2rem' }}>
      <Garland beads={5} />

      <main className="wrap">
        <div className="home">
          <h1 className="home__title">We couldn’t open this link</h1>
          <p className="home__lede">
            The link may be mistyped, or the salon may not be taking online bookings yet.
          </p>

          <div className="home__card">
            <div className="notice notice--quiet">
              <span className="notice__glyph" aria-hidden="true">
                ✻
              </span>
              <div>
                <span className="notice__title">What to try</span>
                <p className="notice__text">
                  Check the link against the one your salon sent you — a single wrong
                  character is enough. If it still won’t open, call the salon and book
                  directly; they can also resend their link on WhatsApp.
                </p>
              </div>
            </div>

            <Link className="btn btn--primary btn--block" href="/" style={{ marginTop: '1.25rem' }}>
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
