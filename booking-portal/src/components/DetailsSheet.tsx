'use client';

import { useEffect, useRef, useState } from 'react';

import { formatDateLong, formatTime } from '@/lib/dates';
import {
  clearRecaptcha,
  initRecaptcha,
  isFirebaseConfigured,
  sendSmsCode,
  verifySmsCode,
} from '@/lib/firebase-client';
import type { SelectedService } from '@/lib/types';

import { formatDuration, rupees } from './BookingFlow';

/**
 * The final step: who you are, prove the number is yours, done.
 *
 * ============================================================================
 * THREE PATHS THROUGH THIS SHEET
 * ============================================================================
 *   1. Returning customer (remembered)  → number pre-filled and already verified,
 *                                          one tap to book. No SMS, no cost.
 *   2. New customer                      → enter number → SMS code → book.
 *   3. Salon has require_otp = false     → enter number → book.
 *
 * Path 1 is the point of the 30-day cookie: a salon customer returns every 3–6 weeks,
 * and making them re-verify each time adds an SMS charge and ~30 seconds of friction to
 * exactly the behaviour we want to encourage.
 *
 * The cookie is httpOnly, so this component cannot read it — the server tells us the
 * remembered number via props, and /api/bookings re-checks it independently. A client
 * claiming "already verified" gets nowhere.
 */

type Props = {
  slug: string;
  branchId: string;
  salonName: string;
  date: string;
  time: string;
  services: SelectedService[];
  totalPrice: number;
  /** The held offer's title, or null. Display only. */
  offerTitle: string | null;
  /** What the offer is worth on this basket, in whole rupees. 0 when there is none. */
  offerAmount: number;
  /**
   * The offer id to record on the appointment so staff can apply it at billing.
   *
   * Sent to the server, where create_booking() re-checks eligibility and stores NULL if
   * the check fails. It never reduces the recorded total.
   */
  intendedOfferId: string | null;
  requireOtp: boolean;
  cancellationPolicy: string | null;
  prefillPhone: string;
  /** Non-empty when a valid 30-day verification cookie exists for this browser. */
  rememberedPhone: string;
  onClose: () => void;
  onBooked: (r: {
    referenceCode: string | null;
    needsApproval: boolean;
    /** True only if the offer survived create_booking()'s re-check and is on the row. */
    offerHeld: boolean;
    message: string | null;
  }) => void;
};

type Stage = 'details' | 'code';

const RECAPTCHA_ID = 'hv-recaptcha';

export default function DetailsSheet(props: Props) {
  const {
    slug,
    branchId,
    salonName,
    date,
    time,
    services,
    totalPrice,
    offerTitle,
    offerAmount,
    intendedOfferId,
    requireOtp,
    cancellationPolicy,
    prefillPhone,
    rememberedPhone,
    onClose,
    onBooked,
  } = props;

  const initialPhone = (rememberedPhone || prefillPhone).replace(/\D/g, '').slice(-10);

  const [stage, setStage] = useState<Stage>('details');
  const [phone, setPhone] = useState(initialPhone);
  const [name, setName] = useState('');
  const [notes, setNotes] = useState('');
  const [code, setCode] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const firstFieldRef = useRef<HTMLInputElement>(null);
  const codeFieldRef = useRef<HTMLInputElement>(null);
  const restoreFocusTo = useRef<HTMLElement | null>(null);

  const totalMinutes = services.reduce((s, x) => s + x.duration_minutes, 0);
  const phoneValid = /^[6-9]\d{9}$/.test(phone);

  /**
   * Is this number already proven for this browser? Only true while the customer has
   * not edited the field — typing a different number invalidates it.
   */
  const alreadyVerified = Boolean(rememberedPhone) && phone === rememberedPhone;

  /** Whether an SMS round trip is needed before we can book. */
  const needsSms = requireOtp && !alreadyVerified;

  /* Remember what had focus, so closing returns the customer where they were. */
  useEffect(() => {
    restoreFocusTo.current = document.activeElement as HTMLElement | null;
    const t = window.setTimeout(() => firstFieldRef.current?.focus(), 120);
    return () => {
      window.clearTimeout(t);
      restoreFocusTo.current?.focus?.();
    };
  }, []);

  /* Pre-render the invisible reCAPTCHA so the first tap has no visible delay. */
  useEffect(() => {
    if (!needsSms || !isFirebaseConfigured()) return;
    const t = window.setTimeout(() => {
      try {
        initRecaptcha(RECAPTCHA_ID);
      } catch {
        // Surfaced on the send attempt instead.
      }
    }, 200);
    return () => {
      window.clearTimeout(t);
      clearRecaptcha();
    };
  }, [needsSms]);

  useEffect(() => {
    if (stage === 'code') {
      const t = window.setTimeout(() => codeFieldRef.current?.focus(), 120);
      return () => window.clearTimeout(t);
    }
  }, [stage]);

  /* Escape closes; Tab is trapped inside the dialog. */
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !busy) {
        onClose();
        return;
      }
      if (e.key !== 'Tab' || !dialogRef.current) return;

      const focusables = dialogRef.current.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href]'
      );
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;

      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  /* Lock the page behind the sheet. */
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  async function createBooking(firebaseIdToken?: string) {
    const res = await fetch('/api/bookings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        branchId,
        date,
        startTime: time,
        phone,
        customerName: name,
        serviceIds: services.map((s) => s.id),
        customerNotes: notes,
        ...(intendedOfferId ? { intendedOfferId } : {}),
        ...(firebaseIdToken ? { firebaseIdToken } : {}),
      }),
    });
    const data = await res.json();

    if (!res.ok) {
      if (data.code === 'SLOT_UNAVAILABLE') {
        setError('That time was just taken. Close this and pick another.');
      } else {
        setError(data.error ?? 'Could not complete the booking.');
      }
      return;
    }

    onBooked({
      referenceCode: data.referenceCode ?? null,
      needsApproval: Boolean(data.needsApproval),
      offerHeld: Boolean(data.offerHeld),
      message: data.message ?? null,
    });
  }

  async function submitDetails() {
    if (!phoneValid) {
      setError('Enter a valid 10-digit mobile number.');
      return;
    }

    setError(null);
    setBusy(true);
    try {
      if (!needsSms) {
        // Path 1 or 3: the cookie proves the number, or the salon does not require it.
        await createBooking();
        return;
      }

      if (!isFirebaseConfigured()) {
        setError('Phone verification is unavailable. Please call the salon to book.');
        return;
      }

      const result = await sendSmsCode(phone, RECAPTCHA_ID);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setStage('code');
    } catch {
      setError('No connection. Check your network and try again.');
    } finally {
      setBusy(false);
    }
  }

  async function verifyAndBook() {
    setError(null);
    setBusy(true);
    try {
      const verified = await verifySmsCode(code);
      if (!verified.ok) {
        setError(verified.message);
        return;
      }
      // The token both authorises this booking and refreshes the 30-day window.
      await createBooking(verified.idToken);
    } catch {
      setError('No connection. Check your network and try again.');
    } finally {
      setBusy(false);
    }
  }

  const primaryLabel = needsSms ? 'Send code by SMS' : 'Confirm booking';
  const busyLabel = needsSms ? 'Sending…' : 'Booking…';

  return (
    <>
      <div className="scrim" onClick={() => !busy && onClose()} />

      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sheet-title"
        ref={dialogRef}
      >
        <div className="modal__grip" aria-hidden="true" />

        {/* Firebase renders the invisible reCAPTCHA here. */}
        <div id={RECAPTCHA_ID} />

        {stage === 'details' ? (
          <>
            <h2 className="modal__title" id="sheet-title">
              {alreadyVerified ? `Welcome back` : 'Almost done'}
            </h2>
            <p className="modal__lede">
              {alreadyVerified
                ? 'Your number is already verified. One tap and you’re booked.'
                : 'We need your number so the salon can reach you about this booking.'}
            </p>

            <div className="recap">
              {services.map((s) => (
                <div className="recap__row" key={s.id}>
                  <span className="recap__label">{s.name}</span>
                  <span className="recap__value">{rupees(s.default_price)}</span>
                </div>
              ))}
              <div className="recap__row">
                <span className="recap__label">
                  {formatDateLong(date)} at {formatTime(time)}
                </span>
                <span className="recap__value">{formatDuration(totalMinutes)}</span>
              </div>

              {/* The offer, as a line the customer can read against the total — not as a
                  new price. The total below is what they pay after staff apply it, and the
                  footnote says who applies it, because the appointment itself records the
                  full amount until the counter does. */}
              {offerTitle && offerAmount > 0 && (
                <div className="recap__row recap__row--offer">
                  <span className="recap__label">{offerTitle}</span>
                  <span className="recap__value">−{rupees(offerAmount)}</span>
                </div>
              )}

              <div className="recap__row recap__row--total">
                <span>Pay at the salon</span>
                <span className="recap__value">
                  {rupees(Math.max(0, totalPrice - offerAmount))}
                </span>
              </div>

              {offerTitle && offerAmount > 0 && (
                <p className="recap__foot">
                  The salon applies your offer when you pay. Show this booking at reception.
                </p>
              )}
            </div>

            <div className="field">
              <label className="field__label" htmlFor="f-phone">
                Mobile number
                {alreadyVerified && (
                  <span className="field__verified"> · verified</span>
                )}
              </label>
              <div className="field__control">
                <span className="field__prefix" aria-hidden="true">
                  +91
                </span>
                <input
                  id="f-phone"
                  ref={firstFieldRef}
                  className="field__input"
                  type="tel"
                  inputMode="numeric"
                  autoComplete="tel-national"
                  maxLength={10}
                  placeholder="98765 43210"
                  value={phone}
                  aria-describedby="f-phone-help"
                  onChange={(e) => {
                    setPhone(e.target.value.replace(/\D/g, '').slice(0, 10));
                    setError(null);
                  }}
                />
              </div>
              <p className="field__help" id="f-phone-help">
                {alreadyVerified
                  ? 'Not you? Change the number and we’ll send a fresh code.'
                  : requireOtp
                    ? 'We’ll text you a 6-digit code to confirm it’s you.'
                    : 'Used only for this booking.'}
              </p>
            </div>

            <div className="field">
              <label className="field__label" htmlFor="f-name">
                Your name <span className="field__optional">(optional)</span>
              </label>
              <div className="field__control">
                <input
                  id="f-name"
                  className="field__input"
                  type="text"
                  autoComplete="name"
                  maxLength={120}
                  placeholder="So they can greet you"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
            </div>

            <div className="field">
              <label className="field__label" htmlFor="f-notes">
                Anything they should know? <span className="field__optional">(optional)</span>
              </label>
              <div className="field__control">
                <input
                  id="f-notes"
                  className="field__input"
                  type="text"
                  maxLength={500}
                  placeholder="Allergies, a stylist you like…"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </div>
            </div>

            {error && (
              <div className="notice notice--error" role="alert" style={{ marginBottom: '1rem' }}>
                <p className="notice__text">{error}</p>
              </div>
            )}

            {cancellationPolicy && (
              <p className="field__help" style={{ marginBottom: '1rem' }}>
                {cancellationPolicy}
              </p>
            )}

            <button
              type="button"
              className="btn btn--primary btn--block"
              disabled={busy || !phoneValid}
              onClick={submitDetails}
            >
              {busy ? (
                <>
                  <span className="btn__spinner" aria-hidden="true" />
                  {busyLabel}
                </>
              ) : (
                primaryLabel
              )}
            </button>

            <button
              type="button"
              className="btn btn--ghost btn--block"
              style={{ marginTop: '0.625rem' }}
              onClick={onClose}
              disabled={busy}
            >
              Back
            </button>
          </>
        ) : (
          <>
            <h2 className="modal__title" id="sheet-title">
              Enter the code
            </h2>
            <p className="modal__lede">
              Texted to +91 {phone}. It arrives in a few seconds.
            </p>

            <div className="field">
              <label className="field__label sr" htmlFor="f-code">
                6-digit code
              </label>
              <input
                id="f-code"
                ref={codeFieldRef}
                className="otp"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                placeholder="······"
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                  setError(null);
                }}
              />
            </div>

            {error && (
              <div className="notice notice--error" role="alert" style={{ marginBottom: '1rem' }}>
                <p className="notice__text">{error}</p>
              </div>
            )}

            <button
              type="button"
              className="btn btn--primary btn--block"
              disabled={busy || code.length !== 6}
              onClick={verifyAndBook}
            >
              {busy ? (
                <>
                  <span className="btn__spinner" aria-hidden="true" />
                  Confirming…
                </>
              ) : (
                'Confirm booking'
              )}
            </button>

            <button
              type="button"
              className="btn btn--ghost btn--block"
              style={{ marginTop: '0.625rem' }}
              disabled={busy}
              onClick={() => {
                setCode('');
                setError(null);
                clearRecaptcha();
                setStage('details');
              }}
            >
              Change number
            </button>

            <p className="field__help" style={{ marginTop: '1rem', textAlign: 'center' }}>
              Verified once, remembered for 30 days on this device.
            </p>
          </>
        )}
      </div>
    </>
  );
}
