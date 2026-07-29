'use client';

import { useEffect } from 'react';

import Garland from '@/components/Garland';

/**
 * Unexpected failure boundary — a database timeout, a bad RPC response, anything the
 * happy paths did not anticipate.
 *
 * The reset() retry matters here: most real causes are transient, and one tap is far
 * better than asking someone to start their booking again. We never surface the raw
 * error text, which can leak internals.
 */
export default function Error({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error('[booking-portal] unhandled error', error);
  }, [error]);

  return (
    <div className="shell" style={{ paddingBottom: '2rem' }}>
      <Garland beads={5} />

      <main className="wrap">
        <div className="home">
          <h1 className="home__title">Something went wrong</h1>
          <p className="home__lede">
            Your booking was not completed. Nothing has been charged and no slot has been
            held.
          </p>

          <div className="home__card">
            <div className="notice notice--error">
              <span className="notice__glyph" aria-hidden="true">
                !
              </span>
              <div>
                <span className="notice__title">Try again</span>
                <p className="notice__text">
                  This is usually a brief connection problem. If it keeps happening, call
                  the salon and they will book you in directly.
                </p>
              </div>
            </div>

            <button
              type="button"
              className="btn btn--primary btn--block"
              onClick={reset}
              style={{ marginTop: '1.25rem' }}
            >
              Try again
            </button>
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
