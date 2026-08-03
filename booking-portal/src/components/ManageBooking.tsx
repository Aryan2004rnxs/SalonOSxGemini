'use client';

import { useCallback, useState } from 'react';

import { dateLabels, dateRange, formatTime, todayInTimezone } from '@/lib/dates';
import type { ManagedBooking } from '@/lib/manage';

/**
 * The actions on a customer's own booking.
 *
 * ============================================================================
 * WHY EVERY PERMISSION IS A PROP AND NOTHING IS DECIDED HERE
 * ============================================================================
 * `can_reschedule`, `can_cancel` and `cutoff_passed` are resolved by the database from the
 * branch's own settings and the clock in the salon's timezone. This component renders them; it
 * never derives them.
 *
 * That matters because the alternative — a client comparing `new Date()` against the start time
 * — is wrong in two ways at once: the device clock may be off, and the customer's timezone is
 * not necessarily the salon's. A component that offered a button the server then refused would
 * make a working system feel broken.
 *
 * ============================================================================
 * WHY CANCEL LOOKS LIKE THIS
 * ============================================================================
 * Cancel is a text link, not a button, and it asks for confirmation. It is the one irreversible
 * action here: the slot is released immediately and, for a busy salon, may be gone within
 * minutes. Reschedule keeps the customer and is therefore the prominent path — the layout is
 * making a recommendation, not just listing options.
 */

type Props = {
  token: string;
  booking: ManagedBooking;
};

type Mode = 'idle' | 'picking' | 'confirmCancel';

export default function ManageBooking({ token, booking }: Props) {
  const [mode, setMode] = useState<Mode>('idle');
  const [date, setDate] = useState<string>(booking.appointment_date);
  const [slots, setSlots] = useState<string[] | null>(null);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [dayMessage, setDayMessage] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  /** Set after a successful write so the page reflects the change without a reload. */
  const [done, setDone] = useState<'rescheduled' | 'cancelled' | null>(null);

  // "Today" in the SALON's timezone, not the device's — a customer in a different zone must not
  // be offered a day the salon considers past.
  const today = todayInTimezone(booking.timezone);
  const days = dateRange(today, Math.min(booking.max_advance_days, 14));

  const loadSlots = useCallback(
    async (forDate: string) => {
      setLoadingSlots(true);
      setSlots(null);
      setDayMessage(null);
      setChosen(null);
      setError(null);

      try {
        const res = await fetch('/api/manage/availability', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, date: forDate }),
        });

        const data = await res.json();

        if (!res.ok) {
          setError(data?.error ?? 'Could not load times.');
          setSlots([]);
          return;
        }

        setSlots((data.slots ?? []).map((s: { slot_time: string }) => s.slot_time));
        // get_day_status() explains WHY a day is empty — "Closed for Diwali" rather than a bare
        // empty grid, which is indistinguishable from a loading failure.
        if (data.dayStatus && !data.dayStatus.is_open) {
          setDayMessage(data.dayStatus.public_message ?? 'The salon is closed on this day.');
        }
      } catch {
        setError('Could not load times. Please check your connection.');
        setSlots([]);
      } finally {
        setLoadingSlots(false);
      }
    },
    [token]
  );

  /**
   * Slot loading is driven by the two events that change what's being asked for — opening the
   * picker and choosing a day — rather than by an effect watching `mode`/`date`.
   *
   * Deliberate: an effect here would re-fire on every dependency change including ones that
   * shouldn't refetch, and it made the fetch a side effect of render rather than of the
   * customer's action. Handlers keep cause and effect adjacent.
   */
  function openPicker() {
    setMode('picking');
    loadSlots(booking.appointment_date);
  }

  function chooseDay(next: string) {
    setDate(next);
    loadSlots(next);
  }

  async function submitReschedule() {
    if (!chosen || busy) return;
    setBusy(true);
    setError(null);

    try {
      const res = await fetch('/api/manage/reschedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, date, startTime: chosen }),
      });

      const data = await res.json();

      if (!res.ok) {
        setError(data?.error ?? 'Could not change this booking.');
        // Someone took the slot between loading and submitting — reload so the customer sees
        // what is actually free rather than re-trying a time that is gone.
        if (data?.code === 'SLOT_UNAVAILABLE') loadSlots(date);
        return;
      }

      setDone('rescheduled');
    } catch {
      setError('Could not change this booking. Please check your connection.');
    } finally {
      setBusy(false);
    }
  }

  async function submitCancel() {
    if (busy) return;
    setBusy(true);
    setError(null);

    try {
      const res = await fetch('/api/manage/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, reason: cancelReason.trim() || undefined }),
      });

      const data = await res.json();

      if (!res.ok) {
        setError(data?.error ?? 'Could not cancel this booking.');
        return;
      }

      setDone('cancelled');
    } catch {
      setError('Could not cancel this booking. Please check your connection.');
    } finally {
      setBusy(false);
    }
  }

  // ---- Post-action states ----------------------------------------------------------------

  if (done === 'rescheduled') {
    return (
      <section className="section">
        <div className="notice">
          <span className="notice__title">Your booking is moved</span>
          <p className="notice__text">
            You’re now booked for <strong>{formatTime(chosen ?? booking.start_time)}</strong> on{' '}
            <strong>{longLabel(date)}</strong>. We’ve let the salon know, and we’ll send you a
            reminder before your visit.
          </p>
        </div>
      </section>
    );
  }

  if (done === 'cancelled') {
    return (
      <section className="section">
        <div className="notice">
          <span className="notice__title">Your booking is cancelled</span>
          <p className="notice__text">
            The salon has been told. If you’d like to come another time, you can book again from
            their page.
          </p>
        </div>
        <div className="manage__actions">
          <a className="btn btn--primary btn--block" href={`/${booking.slug}`}>
            Book another time
          </a>
        </div>
      </section>
    );
  }

  // ---- Nothing to do -------------------------------------------------------------------

  // A booking already resolved by the salon (completed, cancelled, no-show) or in progress.
  // Offer the way forward instead of dead-ending on a screen with no buttons.
  if (booking.status !== 'SCHEDULED') {
    return (
      <section className="section">
        <div className="manage__actions">
          <a className="btn btn--primary btn--block" href={`/${booking.slug}`}>
            {booking.status === 'ARRIVED' ? 'View the salon' : 'Book again'}
          </a>
          {booking.contact_phone && (
            <a className="btn btn--ghost btn--block" href={`tel:${booking.contact_phone}`}>
              Call the salon
            </a>
          )}
        </div>
      </section>
    );
  }

  // ---- Confirm cancel ------------------------------------------------------------------

  if (mode === 'confirmCancel') {
    return (
      <section className="section">
        <div className="notice notice--quiet">
          <span className="notice__title">Cancel this booking?</span>
          <p className="notice__text">
            Your {formatTime(booking.start_time)} slot on {longLabel(booking.appointment_date)} will
            be released. You’d need to book again to get it back — and it may be taken by then.
          </p>
        </div>

        <div className="field" style={{ marginTop: 'var(--sp-4)' }}>
          <label className="field__label" htmlFor="cancel-reason">
            Anything you’d like to tell the salon?
            <span className="field__optional">optional</span>
          </label>
          <div className="field__control">
            <input
              id="cancel-reason"
              className="field__input"
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="e.g. something came up"
              maxLength={300}
            />
          </div>
        </div>

        {error && (
          <div className="notice notice--error" style={{ marginTop: 'var(--sp-4)' }}>
            <p className="notice__text">{error}</p>
          </div>
        )}

        <div className="manage__actions">
          <button
            className="btn btn--primary btn--block"
            onClick={() => { setMode('idle'); setError(null); }}
            disabled={busy}
          >
            Keep my booking
          </button>
          <button
            className="btn btn--ghost btn--block manage__destructive"
            onClick={submitCancel}
            disabled={busy}
          >
            {busy ? 'Cancelling…' : 'Yes, cancel it'}
          </button>
        </div>
      </section>
    );
  }

  // ---- Reschedule picker ----------------------------------------------------------------

  if (mode === 'picking') {
    return (
      <section className="section">
        <div className="part">
          <p className="part__label">Pick a new day</p>
          <div className="days">
            {days.map((d) => {
              const { weekday, dayOfMonth, month } = dateLabels(d);
              return (
                <button
                  key={d}
                  className="day"
                  aria-pressed={date === d}
                  onClick={() => chooseDay(d)}
                  disabled={busy}
                >
                  <span className="day__weekday">{weekday}</span>
                  <span className="day__date">{dayOfMonth}</span>
                  <span className="day__month">{month}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="part">
          <p className="part__label">Pick a time</p>

          {loadingSlots ? (
            <div className="slots slots--loading">
              {Array.from({ length: 8 }, (_, i) => (
                <span className="skeleton" key={i} />
              ))}
            </div>
          ) : dayMessage ? (
            <div className="notice notice--quiet">
              <p className="notice__text">{dayMessage}</p>
            </div>
          ) : slots && slots.length === 0 ? (
            <div className="notice notice--quiet">
              <p className="notice__text">
                No times left on this day. Try another one.
              </p>
            </div>
          ) : (
            <div className="slots">
              {(slots ?? []).map((s) => (
                <button
                  key={s}
                  className="slot"
                  aria-pressed={chosen === s}
                  onClick={() => setChosen(s)}
                  disabled={busy}
                >
                  {formatTime(s)}
                </button>
              ))}
            </div>
          )}
        </div>

        {error && (
          <div className="notice notice--error" style={{ marginTop: 'var(--sp-4)' }}>
            <p className="notice__text">{error}</p>
          </div>
        )}

        <div className="manage__actions">
          <button
            className="btn btn--primary btn--block"
            onClick={submitReschedule}
            disabled={!chosen || busy}
          >
            {busy
              ? 'Moving your booking…'
              : chosen
                ? `Move to ${formatTime(chosen)}`
                : 'Choose a time'}
          </button>
          <button
            className="btn btn--ghost btn--block"
            onClick={() => { setMode('idle'); setError(null); }}
            disabled={busy}
          >
            Keep my current time
          </button>
        </div>
      </section>
    );
  }

  // ---- Idle -----------------------------------------------------------------------------

  return (
    <section className="section">
      {/*
        Inside the cutoff the salon is already staffing and holding a chair, so a change has to
        be a conversation. Saying so — with the number — is more useful than a disabled button
        with no explanation.
      */}
      {booking.cutoff_passed && (
        <div className="notice notice--quiet">
          <span className="notice__title">Your appointment is soon</span>
          <p className="notice__text">
            {booking.contact_phone
              ? `It's too close to change online now. Please call ${booking.contact_phone} and we'll sort it out.`
              : 'It’s too close to change online now. Please call the salon and we’ll sort it out.'}
          </p>
        </div>
      )}

      {booking.cancellation_policy && !booking.cutoff_passed && (
        <p className="policy">{booking.cancellation_policy}</p>
      )}

      <div className="manage__actions">
        {booking.can_reschedule && (
          <button className="btn btn--primary btn--block" onClick={openPicker}>
            Change my time
          </button>
        )}

        {booking.google_maps_url && (
          <a
            className="btn btn--ghost btn--block"
            href={booking.google_maps_url}
            target="_blank"
            rel="noopener noreferrer"
          >
            Get directions
          </a>
        )}

        {booking.contact_phone && (
          <a className="btn btn--ghost btn--block" href={`tel:${booking.contact_phone}`}>
            Call the salon
          </a>
        )}
      </div>

      {/*
        A link rather than a button, and last. Cancelling releases the slot immediately and for a
        busy salon it may be gone in minutes — so the layout deliberately makes rescheduling the
        easy path and cancelling the deliberate one.
      */}
      {booking.can_cancel && (
        <button className="manage__cancel-link" onClick={() => setMode('confirmCancel')}>
          I need to cancel this booking
        </button>
      )}

      {/*
        The salon has not enabled self-serve cancellation. Say what to do instead — a customer who
        needs to cancel and finds no way to will simply not turn up, which is the worst outcome
        for both sides.
      */}
      {!booking.can_cancel && !booking.cutoff_passed && booking.contact_phone && (
        <p className="policy" style={{ marginTop: 'var(--sp-4)' }}>
          Need to cancel? Please call {booking.contact_phone}.
        </p>
      )}
    </section>
  );
}

/** "Sat, 2 Aug" from a 'YYYY-MM-DD', with no timezone involved. */
function longLabel(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!, 12));
  return dt.toLocaleDateString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}
