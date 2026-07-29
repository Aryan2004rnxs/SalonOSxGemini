import Garland from '@/components/Garland';

/**
 * Skeleton for the salon page. Mirrors the real layout's proportions so the page does
 * not jump when content lands — the garland is real, everything below is a placeholder.
 */
export default function Loading() {
  return (
    <div className="shell">
      <Garland />
      <main className="wrap">
        <div className="salon">
          <div
            className="skeleton"
            style={{ height: '0.75rem', width: '7rem', margin: '0 auto 0.75rem' }}
          />
          <div
            className="skeleton"
            style={{ height: '2.75rem', width: '80%', margin: '0 auto 0.75rem' }}
          />
          <div className="skeleton" style={{ height: '1rem', width: '60%', margin: '0 auto' }} />
          <div
            style={{
              display: 'flex',
              justifyContent: 'center',
              gap: '0.5rem',
              marginTop: '1.25rem',
            }}
          >
            {[7, 5, 6].map((w, i) => (
              <div
                className="skeleton"
                key={i}
                style={{ height: '1.875rem', width: `${w}rem`, borderRadius: '100px' }}
              />
            ))}
          </div>
        </div>

        <div className="sheet">
          <div className="block">
            <div
              className="skeleton"
              style={{ height: '1.375rem', width: '12rem', marginBottom: '1rem' }}
            />
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.625rem' }}>
              {Array.from({ length: 4 }, (_, i) => (
                <div className="skeleton" key={i} style={{ height: '4rem' }} />
              ))}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
