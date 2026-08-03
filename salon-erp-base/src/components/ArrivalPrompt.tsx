import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, Loader2, CalendarClock } from 'lucide-react';
import { useToast } from '../contexts/ToastContext';
import {
  checkInAppointment,
  updateAppointmentStatus,
  type QueuedAppointment,
} from '../services/bookingService';
import { formatTimeLabel } from '../lib/dates';
import type { ArrivalPrompt as Prompt } from '../hooks/useArrivalPrompts';
import './ArrivalPrompt.css';

/**
 * "Is this customer here?" — the question the app asks instead of guessing.
 *
 * ============================================================================
 * WHY A PROMPT AND NOT A BACKGROUND SWEEP
 * ============================================================================
 * The rejected alternative was to auto-mark old bookings as NO_SHOW on a timer. That writes a
 * fact nobody knows: the customer may well have arrived and been billed through the walk-in
 * flow, in which case the record now says they never showed — a corrupted ledger for a
 * customer who paid. No-show rate is a number an owner will act on commercially, so it has to
 * come from a human.
 *
 * So this asks, and keeps asking, escalating in prominence but never expiring and never
 * deciding. The cost of asking twice is mild annoyance. The cost of guessing wrong is a wrong
 * number in the books that nobody knows is wrong.
 *
 * ============================================================================
 * WHY "YES" GOES STRAIGHT TO BILLING
 * ============================================================================
 * The primary action isn't "mark as arrived" — it's "start billing". Marking someone arrived
 * is bookkeeping and staff would rightly resent being asked to do it; starting their bill is
 * the actual next task. checkInAppointment() does both in one transaction, so the record is a
 * by-product of doing the work rather than an extra step after it.
 *
 * ============================================================================
 * WHERE IT DOES NOT APPEAR
 * ============================================================================
 * Never on /walk-in. Interrupting someone mid-payment to ask about a different customer is
 * the same disruption as a silent background write, just with a dialog. The suppression is
 * enforced by the caller (Dashboard renders this; /walk-in is a separate route).
 */

interface Props {
  prompt: Prompt;
  /** Defer this prompt for ten minutes. Purely local — writes nothing. */
  onDefer: (appointmentId: string) => void;
  /** Called after a genuine resolution so the queue and snooze map can be updated. */
  onResolved: (appointmentId: string) => void;
  /** Open the full booking sheet, for reschedule or anything unusual. */
  onOpenDetail: (appointment: QueuedAppointment) => void;
}

/** "20 min late" — relative, because that's the form the decision is made in. */
function lateLabel(minutesUntil: number): string {
  const late = Math.max(0, Math.round(-minutesUntil));
  if (late < 60) return `${late} min late`;
  const hours = Math.floor(late / 60);
  const rem = late % 60;
  return rem > 0 ? `${hours}h ${rem}m late` : `${hours}h late`;
}

export default function ArrivalPrompt({ prompt, onDefer, onResolved, onOpenDetail }: Props) {
  const { appointment: app, escalated, defers } = prompt;
  const navigate = useNavigate();
  const { showToast } = useToast();
  const [busy, setBusy] = useState<'checkin' | 'noshow' | null>(null);

  const name = app.customer_name || 'Walk-in customer';

  async function handleCameIn() {
    if (busy) return;
    setBusy('checkin');
    try {
      const result = await checkInAppointment(app.id);

      if (!result.success) {
        showToast(result.errorMessage || 'Could not check this customer in.', 'error');
        // NOT_SCHEDULED means someone else already resolved it — clear it either way so we
        // stop asking about a booking that is no longer open.
        if (result.errorCode === 'NOT_SCHEDULED') onResolved(app.id);
        return;
      }

      onResolved(app.id);
      // Straight into the bill, pre-filled with what they booked. The draft-resume path in
      // NewWalkInPage already knows how to hydrate from a draftId.
      navigate(`/walk-in?draftId=${result.invoiceId}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not check in.', 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleDidntCome() {
    if (busy) return;
    setBusy('noshow');
    try {
      await updateAppointmentStatus(app.id, 'NO_SHOW');
      showToast(`${name} marked as a no-show`, 'info');
      onResolved(app.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not update this booking.', 'error');
    } finally {
      setBusy(null);
    }
  }

  return createPortal(
    <div className={`ap-card ${escalated ? 'ap-escalated' : ''}`} role="alertdialog" aria-labelledby={`ap-title-${app.id}`}>
      <div className="ap-head">
        <span className="ap-badge">
          <AlertTriangle size={12} />
          {escalated ? 'Still waiting' : 'Booking due'}
        </span>
        <span className="ap-late">{lateLabel(app.minutes_until)}</span>
      </div>

      <p className="ap-title" id={`ap-title-${app.id}`}>
        Is <strong>{name}</strong> here?
      </p>
      <p className="ap-meta">
        Was due at {formatTimeLabel(app.start_time)}
        {app.services?.length ? ` · ${app.services.map(s => s.name).join(', ')}` : ''}
      </p>

      <button className="ap-primary" onClick={handleCameIn} disabled={busy !== null}>
        {busy === 'checkin'
          ? <Loader2 size={16} className="auth-spinner" />
          : <>Yes — start billing</>}
      </button>

      <div className="ap-secondary-row">
        <button className="ap-secondary" onClick={() => onDefer(app.id)} disabled={busy !== null}>
          Not yet
        </button>
        <button className="ap-secondary" onClick={handleDidntCome} disabled={busy !== null}>
          {busy === 'noshow'
            ? <Loader2 size={14} className="auth-spinner" />
            : "Didn't come"}
        </button>
      </div>

      {/* Reschedule is the third real outcome, but it's the rarest of the three and needs the
          slot picker — so it links into the full sheet rather than bloating this card. */}
      <button className="ap-link" onClick={() => onOpenDetail(app)} disabled={busy !== null}>
        <CalendarClock size={13} />
        Reschedule instead
      </button>

      {/* Only shown once someone has deferred repeatedly: at that point the count is useful
          context ("this is the fourth time I've put this off"), whereas showing it from the
          first defer would just be noise. */}
      {escalated && (
        <p className="ap-nag">Asked {defers} times · this booking still has no outcome</p>
      )}
    </div>,
    document.body
  );
}
