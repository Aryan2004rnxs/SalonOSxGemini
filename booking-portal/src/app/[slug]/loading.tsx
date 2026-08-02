/**
 * Skeleton for the salon page.
 *
 * Mirrors the real geometry so nothing jumps when content lands: the ink crown is real —
 * it is flat ink whether or not the salon has a cover photograph, so it can be drawn
 * before any data arrives — and the card below it holds placeholders at the heights the
 * menu will occupy.
 *
 * There is no stub bar here. The bar only exists once a customer has chosen something,
 * and a fixed bar that appears empty and then fills would draw the eye to the one part
 * of the page that has nothing in it yet.
 */
export default function Loading() {
  return (
    <div className="shell" style={{ paddingBottom: 'var(--sp-8)' }}>
      <header className="crown">
        <div className="wrap crown__inner">
          <div
            className="skeleton skeleton--onInk"
            style={{ height: '0.6875rem', width: '6rem', marginBottom: 'var(--sp-3)' }}
          />
          <div
            className="skeleton skeleton--onInk"
            style={{ height: '2.75rem', width: '78%', marginBottom: 'var(--sp-4)' }}
          />
          <div
            className="skeleton skeleton--onInk"
            style={{ height: '1.0625rem', width: '58%' }}
          />
          <div
            className="skeleton skeleton--onInk"
            style={{ height: '0.8125rem', width: '11rem', marginTop: 'var(--sp-8)' }}
          />
        </div>
      </header>

      <main>
        <div className="wrap">
          <div className="card card--lifted">
            <section className="section">
              <div
                className="skeleton"
                style={{ height: '1.375rem', width: '11rem', marginBottom: 'var(--sp-5)' }}
              />
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                {Array.from({ length: 4 }, (_, i) => (
                  <div className="skeleton" key={i} style={{ height: '3.5rem' }} />
                ))}
              </div>
            </section>
          </div>
        </div>
      </main>
    </div>
  );
}
