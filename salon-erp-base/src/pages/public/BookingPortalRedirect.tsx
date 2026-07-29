import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { supabase } from '../../lib/supabase';

const BOOKING_PORTAL_URL =
  import.meta.env.VITE_BOOKING_PORTAL_URL || 'https://booking.hivance.app';

/**
 * Legacy redirect. Customer booking now lives at booking.hivance.app (Next.js).
 *
 * Old links already sent to customers via WhatsApp look like:
 *   hub.hivance.app/booking                      → directory
 *   hub.hivance.app/book/<branch-uuid>?phone=... → a specific branch
 *
 * The new portal is slug-addressed, so a branch UUID has to be resolved to its slug
 * before we can forward. That lookup needs anon read access on `branches`, which
 * migration 002d deliberately revoked — so it will fail, and we fall back to sending
 * the customer to the portal's directory rather than a dead end.
 */
export default function BookingPortalRedirect() {
  const { branchId } = useParams();
  const [searchParams] = useSearchParams();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function redirect() {
      const phone = searchParams.get('phone');
      const query = phone ? `?phone=${encodeURIComponent(phone)}` : '';

      // No branch in the URL → straight to the portal home.
      if (!branchId) {
        window.location.replace(`${BOOKING_PORTAL_URL}/${query}`);
        return;
      }

      try {
        const { data, error } = await supabase
          .from('branches')
          .select('slug')
          .eq('id', branchId)
          .single();

        if (cancelled) return;

        if (!error && data?.slug) {
          window.location.replace(`${BOOKING_PORTAL_URL}/${data.slug}${query}`);
          return;
        }
      } catch {
        // Swallow — handled by the fallback below.
      }

      if (cancelled) return;
      // Could not resolve the slug (expected once anon access is revoked).
      // Send them to the portal home so they can find the salon themselves.
      window.location.replace(`${BOOKING_PORTAL_URL}/${query}`);
      setFailed(true);
    }

    redirect();
    return () => {
      cancelled = true;
    };
  }, [branchId, searchParams]);

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '0.75rem',
        padding: '2rem',
        textAlign: 'center',
        fontFamily: 'system-ui, sans-serif',
        color: '#111827',
      }}
    >
      <p style={{ margin: 0, fontWeight: 600 }}>Taking you to Hivance Bookings…</p>
      <p style={{ margin: 0, fontSize: '0.875rem', color: '#78716c' }}>
        {failed ? 'Redirecting to the salon directory.' : 'One moment.'}
      </p>
      <a
        href={BOOKING_PORTAL_URL}
        style={{ fontSize: '0.875rem', color: '#111827', fontWeight: 600 }}
      >
        Continue manually
      </a>
    </div>
  );
}
