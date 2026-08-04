import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { X, Phone, Loader2, AlertTriangle } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import {
  checkInAppointment,
  fetchAvailability,
  fetchBranchPublicPhone,
  fetchHeldOffer,
  updateAppointmentStatus,
  rescheduleAppointment,
  type Appointment,
  type AppointmentUrgency,
  type AvailabilitySlot,
  type HeldOffer,
} from '../services/bookingService';
import { bridgePost } from '../services/whatsappService';
import * as fmt from '../lib/messageFormat';
import {
  formatTimeLabel,
  longDateLabel,
  messageDateLabel,
  shortDateLabel,
  todayPlus,
  toLocalDateTime,
} from '../lib/dates';
import '../pages/appointments.css';
import '../pages/auth/auth.css';

interface Props {
  appointment: Appointment;
  /**
   * Derived urgency, when this sheet was opened from the queue (migration 012).
   *
   * Optional because the sheet is also reachable from the plain day timeline, where a row
   * carries no urgency. When it IS 'OVERDUE', the sheet leads with the resolution prompt
   * instead of the usual detail view — the booking's start time has passed and nobody has
   * said what happened, so the only useful thing this screen can do is ask.
   */
  urgency?: AppointmentUrgency;
  onClose: () => void;
  onChanged: () => void;
}

const PILL_LABEL: Record<string, string> = {
  SCHEDULED: 'Scheduled',
  ARRIVED: 'In salon',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  NO_SHOW: 'No-show',
};

/** "20% off" / "₹300 off" — the offer's terms, which is all the portal ever promised. */
function offerTerms(offer: HeldOffer): string {
  return offer.discount_type === 'PERCENTAGE'
    ? `${offer.discount_value}% off`
    : `₹${offer.discount_value} off`;
}

/**
 * The next 7 days, as 'YYYY-MM-DD' strings built from local calendar parts.
 *
 * Was `d.toISOString().split('T')[0]`, which in IST rolls back to the previous day for
 * any local time before 05:30 — so a salon open past midnight offered a strip starting
 * on yesterday, labelled "Today". See lib/dates.ts for the full account.
 */
function buildRescheduleDateStrip(): { value: string; label: string }[] {
  return Array.from({ length: 7 }, (_, i) => {
    const value = todayPlus(i);
    const label = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : shortDateLabel(value);
    return { value, label };
  });
}

/**
 * Tell a customer their booking changed.
 *
 * Goes through bridgePost so the staff member's access token is attached: the bridge
 * authenticates every send and reads the branch from that token. This used to be a bare
 * fetch with only a Content-Type header, which sent the branch in the body and no identity
 * at all.
 *
 * The recipient is identified by `appointmentId`, not by a phone number from this client.
 * The bridge reads customer_phone off the appointment row instead — the same discipline the
 * booking portal's confirmation path already follows, and for the same reason: a phone
 * number in a request body is an unverifiable claim that could redirect a salon's paid
 * message, while an appointment id is a claim the bridge can check against the database.
 * The branch was already safe here (it comes from the JWT); the recipient was not.
 *
 * Never blocks the reschedule or cancellation the staff member just performed — but it does
 * REPORT its outcome, which it previously didn't. Failures went to the console alone, so a
 * staff member saw "Appointment cancelled" whether or not the customer was ever told. The most
 * common failure isn't even a fault: admin_whatsapp_permissions.is_premium_enabled defaults
 * FALSE on every new branch, so a new salon silently notifies nobody until someone enables it.
 */
type NoticeResult =
  | { ok: true }
  | { ok: false; notEnabled: boolean };

async function sendWhatsAppNotice(args: {
  appointmentId: string;
  messageType: 'booking_rescheduled' | 'booking_cancellation';
  templateVariables: string[];
  /** Free-text fallback, stored on the conversation and used if the type ever loses its template. */
  text: string;
}): Promise<NoticeResult> {
  try {
    const res = await bridgePost('send', {
      appointmentId: args.appointmentId,
      text: args.text,
      messageType: args.messageType,
      templateVariables: args.templateVariables,
    });

    if (res.ok) return { ok: true };

    const body = await res.json().catch(() => null);
    console.error('Failed to send WhatsApp notice:', res.status, body);

    // MESSAGING_NOT_ENABLED is a configuration state the owner can fix, so it gets its own
    // copy rather than a generic "couldn't notify".
    return { ok: false, notEnabled: body?.code === 'MESSAGING_NOT_ENABLED' };
  } catch (e) {
    console.error('Failed to send WhatsApp notice', e);
    return { ok: false, notEnabled: false };
  }
}

/**
 * One sentence covering both halves of the outcome.
 *
 * The booking change has already committed by this point, so the toast must not read as a
 * failure — it reports what happened AND whether the customer heard about it. Silence on the
 * second half is what let a staff member believe a customer had been notified when nobody was.
 */
function noticeCopy(action: string, notice: NoticeResult): string {
  if (notice.ok) return `${action} · customer notified`;
  if (notice.notEnabled) return `${action}. WhatsApp isn't switched on for this branch, so please call them.`;
  return `${action}, but the WhatsApp didn't send. Please call the customer.`;
}

export default function BookingDetailSheet({ appointment: app, urgency, onClose, onChanged }: Props) {
  const { workspace } = useAuth();
  const { showToast } = useToast();
  const navigate = useNavigate();

  // Which action is in flight, not just "something is". The overdue footer has three buttons
  // and a plain boolean meant every one of them showed a spinner at once, so staff couldn't
  // tell which decision they had actually made.
  const [busy, setBusy] = useState<'checkin' | 'noshow' | 'status' | 'reschedule' | 'cancel' | null>(null);
  const [rescheduling, setRescheduling] = useState(false);
  const [newDate, setNewDate] = useState(app.appointment_date);
  const [newTime, setNewTime] = useState<string | null>(null);
  const [slots, setSlots] = useState<AvailabilitySlot[]>([]);
  const [loadingSlots, setLoadingSlots] = useState(false);

  const canCancel = workspace?.role === 'OWNER' || workspace?.role === 'MANAGER';
  const canAct = workspace?.role === 'OWNER' || workspace?.role === 'MANAGER' || workspace?.role === 'STAFF';

  const startDateTime = useMemo(
    () => toLocalDateTime(app.appointment_date, app.start_time),
    [app.appointment_date, app.start_time]
  );

  /**
   * Now, ticking.
   *
   * This used to sample Date.now() once on mount and never again — so opening the sheet at
   * 1:55pm for a 2pm booking disabled Mark Completed / Mark No-show, and they were STILL
   * disabled at 2:05 because `now` was frozen at mount. Staff had to close and reopen the
   * sheet to resolve a booking, in exactly the minutes when they'd be doing it.
   *
   * 15s is chosen against what it gates: a start-time threshold, so being up to 15 seconds
   * late to enable a button is imperceptible, and it's cheap enough to leave running for as
   * long as the sheet is open.
   */
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  const hasStarted = now !== null && now >= startDateTime.getTime();

  const dateStrip = useMemo(() => buildRescheduleDateStrip(), []);

  /**
   * The salon's public phone, for the "call us" line in T2/T3.
   *
   * Fetched here rather than added to WorkspaceInfo: it is needed by exactly this component, and
   * widening the auth context means every screen re-resolves it on every login. Failure is
   * silent — fmt.contactNumber(null) yields "the salon", which keeps the sentence grammatical
   * instead of printing "call ." at a customer.
   */
  const [publicPhone, setPublicPhone] = useState<string | null>(null);
  const branchId = workspace?.branchId;

  useEffect(() => {
    if (!branchId) return;
    let cancelled = false;
    fetchBranchPublicPhone(branchId)
      .then((p) => { if (!cancelled) setPublicPhone(p); })
      .catch(() => { /* non-fatal: the template falls back to "the salon" */ });
    return () => { cancelled = true; };
  }, [branchId]);

  // Trust the server's verdict when we have one — it's computed in the salon's timezone
  // with the branch's own grace period. Fall back to the local clock when this sheet was
  // opened from the plain day timeline, which carries no urgency.
  const isOverdue =
    app.status === 'SCHEDULED' &&
    (urgency ? urgency === 'OVERDUE' : hasStarted && now !== null &&
      now - startDateTime.getTime() > 15 * 60_000);

  /**
   * The offer this customer was shown when they booked online.
   *
   * Loaded on demand and allowed to fail silently — most appointments have none, and a
   * staff member who opens a booking must see the booking regardless. When it does load,
   * it is the whole point of the show-and-hold decision: the portal promised something,
   * and this is where the counter finds out what.
   *
   * The result is stored WITH the id it was fetched for, and read back only on a match.
   * That keeps the effect to a single setState in its async callback, and means a stale
   * result can never be shown against a different offer — which, on a screen whose job is
   * to tell staff what discount to give, would be the worst possible bug.
   */
  const [loadedOffer, setLoadedOffer] = useState<{ offerId: string; offer: HeldOffer | null } | null>(null);
  const intendedOfferId = app.intended_campaign_offer_id;

  useEffect(() => {
    if (!intendedOfferId) return;
    let cancelled = false;
    fetchHeldOffer(intendedOfferId).then((offer) => {
      if (!cancelled) setLoadedOffer({ offerId: intendedOfferId, offer });
    });
    return () => { cancelled = true; };
  }, [intendedOfferId]);

  const heldOffer =
    intendedOfferId && loadedOffer?.offerId === intendedOfferId ? loadedOffer.offer : null;

  function openReschedule() {
    setRescheduling(true);
    setNewDate(app.appointment_date);
    setNewTime(null);
    if (workspace?.branchId) {
      setLoadingSlots(true);
      fetchAvailability(workspace.branchId, app.appointment_date, app.total_duration_minutes ?? 30)
        .then(setSlots)
        .catch(() => showToast('Could not load time slots', 'error'))
        .finally(() => setLoadingSlots(false));
    }
  }

  function changeRescheduleDate(d: string) {
    setNewDate(d);
    setNewTime(null);
    if (!workspace?.branchId) return;
    setLoadingSlots(true);
    fetchAvailability(workspace.branchId, d, app.total_duration_minutes ?? 30)
      .then(setSlots)
      .catch(() => showToast('Could not load time slots', 'error'))
      .finally(() => setLoadingSlots(false));
  }

  /**
   * Save the new time.
   *
   * end_time is no longer computed here. The RPC derives it from the booking's own duration
   * plus the branch's buffer_minutes — this client used to omit the buffer, so every
   * rescheduled booking under-reserved its turnover gap and let the next customer be booked
   * too close.
   *
   * A refusal (slot taken since the grid was loaded, branch closed that day) comes back as
   * success:false with a customer-ready message, and is reported without closing the sheet
   * so the staff member can simply pick another slot. Only a real success notifies anyone.
   */
  async function confirmReschedule() {
    if (!newTime) return;
    setBusy('reschedule');
    try {
      const result = await rescheduleAppointment(app.id, newDate, newTime);

      if (!result.success) {
        showToast(result.errorMessage || 'Could not reschedule this booking.', 'error');
        // Refresh the grid: SLOT_UNAVAILABLE means our view of the day is stale.
        if (result.errorCode === 'SLOT_UNAVAILABLE') changeRescheduleDate(newDate);
        return;
      }

      /*
       * T2 `hivance_booking_rescheduled_v1`. ORDER IS THE CONTRACT with the approved template —
       * a variable inserted anywhere but the end shifts every later one, printing a phone number
       * where a reference belongs.
       *
       *   {{1}} salon name   {{2}} the OLD slot, one string   {{3}} new date
       *   {{4}} new time     {{5}} services                   {{6}} reference
       *   {{7}} salon phone
       *
       * {{2}} is mandatory and non-obvious: a message carrying only the new time leaves the
       * customer unsure whether they misread the original, and some will arrive at the old slot.
       * app.appointment_date/start_time are still the pre-move values here, since `app` is the
       * prop captured before the RPC ran.
       */
      const notice = await sendWhatsAppNotice({
        appointmentId: app.id,
        messageType: 'booking_rescheduled',
        templateVariables: [
          fmt.nonEmpty(workspace?.orgName, 'Your salon'),
          fmt.slotLabel(app.appointment_date, app.start_time),
          fmt.longDate(newDate),
          fmt.clockTime(newTime),
          fmt.serviceSummary(app.services),
          fmt.nonEmpty(app.reference_code, 'Your booking'),
          fmt.contactNumber(publicPhone),
        ],
        text: `Hi ${app.customer_name || 'there'},\n\nYour appointment at ${workspace?.orgName} has been rescheduled to ${messageDateLabel(newDate)} at ${formatTimeLabel(newTime)}.\n\nSee you then!`,
      });

      // The move itself succeeded either way. Say plainly whether the customer was told, so
      // staff know to ring them rather than assuming a message went out.
      showToast(noticeCopy('Appointment rescheduled', notice), notice.ok ? 'success' : 'info');
      onChanged();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not reschedule.', 'error');
    } finally {
      setBusy(null);
    }
  }

  /**
   * Resolve the booking.
   *
   * NOTE ON THE MISSING "we missed you" MESSAGE
   * -------------------------------------------
   * This used to send a free-text note to a customer who didn't turn up. It has been removed
   * rather than converted, because there is no approved template for it — WHATSAPP_MESSAGE_DESIGN.md
   * specifies nine (T1–T9) and a no-show follow-up is not among them.
   *
   * A free-text send would have been rejected by WhatsApp anyway: free-form business messages are
   * only permitted inside the 24-hour service window that opens when the CUSTOMER writes first,
   * and a no-show note is by definition unsolicited. So the message never actually arrived — it
   * just logged an error and toasted success, which is worse than not offering it.
   *
   * The checkbox stays in the UI, disabled with an explanation, so the intent is not lost when a
   * `hivance_booking_missed_v1` template is added. Wiring it back is then one messageType.
   */
  async function markStatus(status: 'COMPLETED' | 'NO_SHOW') {
    setBusy(status === 'NO_SHOW' ? 'noshow' : 'status');
    try {
      await updateAppointmentStatus(app.id, status);
      showToast(status === 'COMPLETED' ? 'Marked as completed' : 'Marked as no-show', 'success');
      onChanged();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not update status.', 'error');
    } finally {
      setBusy(null);
    }
  }

  /**
   * "They came in" — check in and open their bill.
   *
   * The single action that closes the loop this whole redesign is about. Before it, a staff
   * member with an arrived customer had to mark the booking somehow AND separately rebuild
   * the same services in /walk-in. Now the record is a by-product of starting the bill.
   *
   * Navigates on success rather than just closing: the point is to land on the pre-filled
   * draft, not to report that a flag was set.
   */
  async function handleCheckIn() {
    setBusy('checkin');
    try {
      const result = await checkInAppointment(app.id);

      if (!result.success) {
        showToast(result.errorMessage || 'Could not check this customer in.', 'error');
        // Someone else already resolved it — refresh so the caller drops the stale row.
        if (result.errorCode === 'NOT_SCHEDULED') onChanged();
        return;
      }

      navigate(`/walk-in?draftId=${result.invoiceId}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not check in.', 'error');
    } finally {
      setBusy(null);
    }
  }

  /** Resume the draft opened at check-in. No new work — the invoice already exists. */
  function openBill() {
    if (app.invoice_id) {
      navigate(`/walk-in?draftId=${app.invoice_id}`);
      return;
    }
    // ARRIVED without an invoice_id shouldn't happen (check_in_appointment writes both in one
    // statement), but a booking marked arrived by some other path would land here. Re-running
    // check-in is idempotent and repairs the link rather than dead-ending.
    handleCheckIn();
  }

  async function handleCancel() {
    setBusy('cancel');
    try {
      await updateAppointmentStatus(app.id, 'CANCELLED');

      /*
       * T3 `hivance_booking_cancelled_v1`.
       *
       *   {{1}} salon name  {{2}} date  {{3}} time  {{4}} reference  {{5}} salon phone
       *
       * The template assigns no blame, which is what lets one approved template serve both a
       * salon-side cancellation (this path) and a customer-side one. Its "nothing further is
       * needed from you" line answers *do I still turn up?* and *was I charged?* before either
       * becomes a call to the front desk.
       */
      const notice = await sendWhatsAppNotice({
        appointmentId: app.id,
        messageType: 'booking_cancellation',
        templateVariables: [
          fmt.nonEmpty(workspace?.orgName, 'Your salon'),
          fmt.longDate(app.appointment_date),
          fmt.clockTime(app.start_time),
          fmt.nonEmpty(app.reference_code, 'Your booking'),
          fmt.contactNumber(publicPhone),
        ],
        text: `Hi ${app.customer_name || 'there'},\n\nWe sincerely apologize, but your appointment at ${workspace?.orgName} on ${messageDateLabel(app.appointment_date)} has been cancelled due to unforeseen circumstances. Please contact us to reschedule.\n\nThank you for your understanding.`,
      });

      showToast(noticeCopy('Appointment cancelled', notice), notice.ok ? 'success' : 'info');
      onChanged();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not cancel.', 'error');
    } finally {
      setBusy(null);
    }
  }

  const serviceNames = app.services?.length
    ? app.services.map(s => s.name).join(', ')
    : 'No services listed';

  return createPortal(
    <div className="apt-sheet-overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="apt-sheet-panel animate-slide-up" onClick={e => e.stopPropagation()}>
        <div className="apt-sheet-handle" />
        <div className="apt-sheet-header">
          <span className="apt-sheet-title">{app.customer_name || 'Walk-in Customer'}</span>
          <button className="apt-sheet-close" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>

        <div className="apt-sheet-body">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', color: 'var(--text-secondary)', fontSize: '0.875rem' }}>
              <Phone size={14} /> +91 {app.customer_phone}
            </div>
            <span className={`apt-pill apt-pill-${app.status.toLowerCase()}`}>{PILL_LABEL[app.status]}</span>
          </div>

          {/* The resolution prompt. Leads the sheet when a booking's start time has passed
              and it's still SCHEDULED, because at that point "what happened?" is the only
              question worth asking — the rest of the detail is reference material. */}
          {isOverdue && !rescheduling && (
            <div className="apt-overdue-prompt">
              <span className="apt-overdue-prompt-label">
                <AlertTriangle size={13} />
                Due at {formatTimeLabel(app.start_time)} · still unresolved
              </span>
              <p className="apt-overdue-prompt-text">
                Did they come in? Pick an outcome so this booking stops holding a slot.
              </p>
            </div>
          )}

          {!rescheduling ? (
            <div>
              <p className="text-body" style={{ marginBottom: '0.25rem' }}>
                {longDateLabel(app.appointment_date)} · {formatTimeLabel(app.start_time)}
                {app.total_duration_minutes ? ` · ${app.total_duration_minutes}m` : ''}
              </p>
              <p className="text-small">{serviceNames}</p>
              {app.customer_notes && (
                <p className="text-small" style={{ marginTop: '0.375rem' }}>Notes: "{app.customer_notes}"</p>
              )}
              {app.reference_code && (
                <p className="text-small" style={{ marginTop: '0.375rem' }}>Ref: {app.reference_code}</p>
              )}

              {/* The held offer. Deliberately worded as something to apply rather than
                  something already applied — estimated_total above is the full amount, and
                  the discount is only real once it is on the invoice. */}
              {heldOffer && (
                <div className="apt-held-offer">
                  <span className="apt-held-offer-label">Offer to apply at billing</span>
                  <span className="apt-held-offer-value">
                    {heldOffer.title} · {offerTerms(heldOffer)}
                    {heldOffer.applies_to_all_services ? '' : ' · selected services only'}
                  </span>
                </div>
              )}
            </div>
          ) : (
            <div>
              <label className="apt-field-label">New date</label>
              <div className="apt-chip-row" style={{ marginBottom: '1rem' }}>
                {dateStrip.map(d => (
                  <button
                    key={d.value}
                    className={`apt-chip ${newDate === d.value ? 'selected' : ''}`}
                    onClick={() => changeRescheduleDate(d.value)}
                  >
                    {d.label}
                  </button>
                ))}
              </div>
              <label className="apt-field-label">New time</label>
              {loadingSlots ? (
                <div className="skeleton-pulse" style={{ height: '2.25rem', width: '100%', borderRadius: '12px' }} />
              ) : (
                <div className="apt-chip-row">
                  {slots.map(s => (
                    <button
                      key={s.slot_time}
                      className={`apt-chip ${newTime === s.slot_time ? 'selected' : ''}`}
                      disabled={!s.is_available}
                      onClick={() => setNewTime(s.slot_time)}
                    >
                      {formatTimeLabel(s.slot_time)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="apt-sheet-footer" style={{ display: 'flex', flexDirection: 'column', gap: '0.625rem' }}>
          {rescheduling ? (
            <div className="apt-detail-actions">
              <button className="btn btn-secondary" onClick={() => setRescheduling(false)} disabled={busy !== null}>Back</button>
              <button className="btn btn-primary" onClick={confirmReschedule} disabled={!newTime || busy !== null}>
                {busy ? <Loader2 size={15} className="auth-spinner" /> : 'Save New Time'}
              </button>
            </div>
          ) : app.status === 'ARRIVED' && canAct ? (
            /* Already checked in: the only thing left is to finish their bill. The draft
               already exists, so this resumes it rather than starting anything new. */
            <>
              <button className="btn btn-primary" onClick={openBill} disabled={busy !== null}>
                Continue billing
              </button>
              <p className="text-small" style={{ textAlign: 'center', color: 'var(--text-tertiary)' }}>
                Completing the bill closes this booking automatically.
              </p>
            </>
          ) : isOverdue && canAct ? (
            /* Overdue: the same outcomes, re-ordered around the decision actually being made.
               "Is she here?" has one likely answer, and the useful version of "yes" is not
               "tick a box" — it's "start her bill". So the primary action checks them in AND
               opens the pre-filled draft in one tap, which is why resolving the booking stops
               being admin and becomes the work itself. */
            <>
              <button className="btn btn-primary" onClick={handleCheckIn} disabled={busy !== null}>
                {busy === 'checkin'
                  ? <Loader2 size={15} className="auth-spinner" />
                  : 'They came in — start billing'}
              </button>

              {/* Disabled pending an approved template — see markStatus(). Kept visible rather
                  than deleted so the intent survives, and titled so a curious owner gets the real
                  reason instead of a dead control. */}
              <label
                className="apt-noshow-notify apt-noshow-notify--disabled"
                title="Coming soon — WhatsApp needs an approved template for this message."
              >
                <input type="checkbox" checked={false} disabled readOnly />
                <span className="apt-noshow-notify-box" aria-hidden="true" />
                <span>Send a "we missed you" message (coming soon)</span>
              </label>

              <div className="apt-detail-actions">
                <button
                  className="btn btn-secondary"
                  onClick={() => markStatus('NO_SHOW')}
                  disabled={busy !== null}
                >
                  {busy === 'noshow' ? <Loader2 size={15} className="auth-spinner" /> : "Didn't come"}
                </button>
                <button className="btn btn-secondary" onClick={openReschedule} disabled={busy !== null}>
                  Reschedule
                </button>
              </div>
            </>
          ) : app.status === 'SCHEDULED' && canAct ? (
            <>
              <button className="btn btn-primary" onClick={handleCheckIn} disabled={busy !== null}>
                {busy === 'checkin'
                  ? <Loader2 size={15} className="auth-spinner" />
                  : 'Check in — start billing'}
              </button>
              <div className="apt-detail-actions">
                <button className="btn btn-secondary" onClick={openReschedule} disabled={busy !== null}>Reschedule</button>
                <button
                  className="btn btn-secondary"
                  onClick={() => markStatus('COMPLETED')}
                  disabled={busy !== null || !hasStarted}
                  title={!hasStarted ? "Can't mark complete before the appointment starts" : undefined}
                >
                  Mark Completed
                </button>
              </div>
              <div className="apt-detail-actions">
                <button
                  className="btn btn-secondary"
                  onClick={() => markStatus('NO_SHOW')}
                  disabled={busy !== null || !hasStarted}
                  title={!hasStarted ? "Can't mark no-show before the appointment starts" : undefined}
                >
                  Mark No-show
                </button>
                {canCancel && (
                  <button
                    className="btn btn-secondary"
                    onClick={handleCancel}
                    disabled={busy !== null}
                    style={{ background: 'rgba(239, 68, 68, 0.1)', color: '#ef4444', border: '1px solid rgba(239, 68, 68, 0.2)' }}
                  >
                    {busy ? <Loader2 size={15} className="auth-spinner" /> : 'Cancel'}
                  </button>
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>,
    document.body
  );
}
