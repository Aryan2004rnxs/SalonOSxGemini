'use client';

import { useEffect, useMemo, useState } from 'react';

import {
  clearRecaptcha,
  initRecaptcha,
  isFirebaseConfigured,
  sendSmsCode,
  verifySmsCode,
} from '@/lib/firebase-client';
import { formatDateLong, formatTime } from '@/lib/dates';
import type { CustomerBooking } from '@/lib/manage';

/**
 * "My bookings" — verify, then list.
 *
 * Three states and no more: enter number → enter code → see bookings. Anything else on this
 * screen is friction between a customer and the one thing they came for.
 *
 * The SMS gate is the whole point of the design rather than an obstacle in it: see page.tsx for
 * why a visit history demands a fresh attestation while booking accepts the remembered cookie.
 */

const RECAPTCHA_ID = 'history-recaptcha';

type Step = 'phone' | 'code' | 'list';

export default function BookingHistory() {
  const [step, setStep] = useState<Step>('phone');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bookings, setBookings] = useState<CustomerBooking[]>([]);

  const configured = isFirebaseConfigured();

  // Rendered ahead of the first tap so sending has no visible delay, and torn down on unmount
  // because a stale verifier rejects the next send.
  useEffect(() => {
    if (!configured) return;
    initRecaptcha(RECAPTCHA_ID);
    return () => clearRecaptcha();
  }, [configured]);

  const cleanPhone = useMemo(() => phone.replace(/\D/g, '').slice(0, 10), [phone]);
  const phoneValid = /^[6-9]\d{9}$/.test(cleanPhone);

  async function handleSend() {
    if (!phoneValid || busy) return;
    setBusy(true);
    setError(null);

    const result = await sendSmsCode(cleanPhone, RECAPTCHA_ID);
    if (!result.ok) {
      setError(result.message);
      setBusy(false);
      return;
    }

    setStep('code');
    setBusy(false);
  }

  async function handleVerify() {
    if (code.trim().length < 6 || busy) return;
    setBusy(true);
    setError(null);

    const verified = await verifySmsCode(code.trim());
    if (!verified.ok) {
      setError(verified.message);
      setBusy(false);
      return;
    }

    try {
      // The server reads the phone from the token itself — this request never says which number
      // to look up, so a tampered body cannot ask for someone else's history.
      const res = await fetch('/api/bookings/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: verified.idToken }),
      });

      const data = await res.json();

      if (!res.ok) {
        setError(data?.error ?? 'Could not load your bookings.');
        return;
      }

      setBookings(data.bookings ?? []);
      setStep('list');
    } catch {
      setError('Could not load your bookings. Please check your connection.');
    } finally {
      setBusy(false);
    }
  }

  const upcoming = bookings.filter((b) => b.is_upcoming);
  const past = bookings.filter((b) => !b.is_upcoming);

  // ---- Not configured ------------------------------------------------------------------

  if (!configured) {
    return (
      <section className="section">
        <div className="notice notice--quiet">
          <span className="notice__title">Not available right now</span>
          <p className="notice__text">
            Please contact your salon to check your bookings.
          </p>
        </div>
      </section>
    );
  }

  // ---- The list -------------------------------------------------------------------------

  if (step === 'list') {
    return (
      <>
        <header className="manage__head">
          <p className="eyebrow">Your bookings</p>
          <h1 className="manage__title">
            {upcoming.length > 0
              ? upcoming.length === 1
                ? 'One booking coming up'
                : `${upcoming.length} bookings coming up`
              : 'Nothing booked right now'}
          </h1>
        </header>

        {upcoming.length === 0 && past.length === 0 && (
          <section className="section">
            <div className="notice notice--quiet">
              <span className="notice__title">No bookings on this number</span>
              <p className="notice__text">
                If you booked using a different mobile number, try that one instead.
              </p>
            </div>
          </section>
        )}

        {upcoming.length > 0 && (
          <section className="section">
            <div className="section__head">
              <h2 className="section__title">Coming up</h2>
            </div>
            <div className="hist">
              {upcoming.map((b) => (
                <BookingRow key={b.appointment_id} booking={b} />
              ))}
            </div>
          </section>
        )}

        {past.length > 0 && (
          <section className="section">
            <div className="section__head">
              <h2 className="section__title">Earlier visits</h2>
            </div>
            <div className="hist">
              {past.map((b) => (
                <BookingRow key={b.appointment_id} booking={b} />
              ))}
            </div>
          </section>
        )}
      </>
    );
  }

  // ---- Verify ---------------------------------------------------------------------------

  return (
    <>
      <header className="manage__head">
        <p className="eyebrow">Your bookings</p>
        <h1 className="manage__title">
          {step === 'phone' ? 'Check your appointments' : 'Enter the code'}
        </h1>
        <p className="manage__lede">
          {step === 'phone'
            ? 'We’ll text you a code to confirm it’s you. Your bookings are personal, so we check every time.'
            : `We sent a 6-digit code to ${cleanPhone}.`}
        </p>
      </header>

      <section className="section">
        {step === 'phone' ? (
          <div className="field">
            <label className="field__label" htmlFor="hist-phone">
              Mobile number
            </label>
            <div className="field__control">
              <span className="field__prefix">+91</span>
              <input
                id="hist-phone"
                className="field__input"
                type="tel"
                inputMode="numeric"
                autoComplete="tel-national"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleSend(); }}
                placeholder="98765 43210"
                maxLength={11}
              />
            </div>
            <p className="field__help">The number you booked with.</p>
          </div>
        ) : (
          <div className="field">
            <label className="field__label" htmlFor="hist-code">
              6-digit code
            </label>
            <div className="field__control">
              <input
                id="hist-code"
                className="field__input"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                onKeyDown={(e) => { if (e.key === 'Enter') handleVerify(); }}
                placeholder="123456"
                maxLength={6}
                autoFocus
              />
            </div>
          </div>
        )}

        {error && (
          <div className="notice notice--error" style={{ marginTop: 'var(--sp-4)' }}>
            <p className="notice__text">{error}</p>
          </div>
        )}

        <div className="manage__actions">
          {step === 'phone' ? (
            <button
              className="btn btn--primary btn--block"
              onClick={handleSend}
              disabled={!phoneValid || busy}
            >
              {busy ? 'Sending…' : 'Send me a code'}
            </button>
          ) : (
            <>
              <button
                className="btn btn--primary btn--block"
                onClick={handleVerify}
                disabled={code.trim().length < 6 || busy}
              >
                {busy ? 'Checking…' : 'See my bookings'}
              </button>
              <button
                className="btn btn--ghost btn--block"
                onClick={() => { setStep('phone'); setCode(''); setError(null); }}
                disabled={busy}
              >
                Use a different number
              </button>
            </>
          )}
        </div>
      </section>

      {/* Firebase renders the invisible reCAPTCHA into this node. */}
      <div id={RECAPTCHA_ID} />
    </>
  );
}

/**
 * One booking in the list.
 *
 * `manage_token` is present only for still-changeable bookings — the RPC returns NULL for
 * anything finished — so "Change or cancel" appears exactly when it can actually work rather
 * than being shown and then refused.
 */
function BookingRow({ booking }: { booking: CustomerBooking }) {
  return (
    <article className={`hist__row ${booking.is_upcoming ? '' : 'hist__row--past'}`}>
      <div className="hist__main">
        <span className="hist__salon">{booking.salon_name}</span>
        <span className="hist__when">
          {formatDateLong(booking.appointment_date)} · {formatTime(booking.start_time)}
        </span>
        {booking.services?.length > 0 && (
          <span className="hist__services">
            {booking.services.map((s) => s.name).join(', ')}
          </span>
        )}
        {booking.where_label && <span className="hist__where">{booking.where_label}</span>}
      </div>

      <div className="hist__side">
        <span className={`hist__status hist__status--${booking.status.toLowerCase()}`}>
          {STATUS_LABEL[booking.status] ?? booking.status}
        </span>
        {booking.manage_token && (
          <a className="hist__manage" href={`/m/${booking.manage_token}`}>
            Change or cancel
          </a>
        )}
      </div>
    </article>
  );
}

const STATUS_LABEL: Record<string, string> = {
  SCHEDULED: 'Booked',
  ARRIVED: 'In salon',
  COMPLETED: 'Visited',
  CANCELLED: 'Cancelled',
  NO_SHOW: 'Missed',
};
