'use client';

import { useEffect } from 'react';

/**
 * Unexpected failure boundary — a database timeout, a bad RPC response, anything the
 * happy paths did not anticipate.
 *
 * The reset() retry matters here: most real causes are transient, and one tap is far
 * better than asking someone to start their booking again. We never surface the raw
 * error text, which can leak internals.
 */
export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[booking-portal] unhandled error', error);
  }, [error]);

  return (
    <div className="shell" style={{ paddingBottom: 'var(--sp-8)' }}>
      <main className="wrap">
        <div className="home">
          <p className="home__eyebrow rise">Not completed</p>

          <h1 className="home__title rise" style={{ '--i': 1 } as React.CSSProperties}>
            Something went wrong
          </h1>

          <p className="home__lede rise" style={{ '--i': 2 } as React.CSSProperties}>
            Your booking was not completed. Nothing has been charged and no slot has been
            held.
          </p>

          <div className="home__card rise" style={{ '--i': 3 } as React.CSSProperties}>
            <div className="notice notice--error">
              <span className="notice__title">What happened</span>
              <p className="notice__text">
                This is usually a brief connection problem. If it keeps happening, call the
                salon and they will book you in directly.
              </p>
            </div>

            <button
              type="button"
              className="btn btn--primary btn--block"
              onClick={reset}
              style={{ marginTop: 'var(--sp-5)' }}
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
