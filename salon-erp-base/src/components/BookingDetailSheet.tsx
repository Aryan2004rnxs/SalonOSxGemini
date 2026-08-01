import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Phone, Loader2 } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import {
  fetchAvailability,
  updateAppointmentStatus,
  rescheduleAppointment,
  type Appointment,
  type AvailabilitySlot,
} from '../services/bookingService';
import '../pages/appointments.css';
import '../pages/auth/auth.css';

interface Props {
  appointment: Appointment;
  onClose: () => void;
  onChanged: () => void;
}

function formatTimeLabel(t: string) {
  return new Date(`2000-01-01T${t}`).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const PILL_LABEL: Record<string, string> = {
  SCHEDULED: 'Scheduled',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  NO_SHOW: 'No-show',
};

function buildRescheduleDateStrip(): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date();
    d.setDate(d.getDate() + i);
    const value = d.toISOString().split('T')[0];
    const label = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : d.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric' });
    out.push({ value, label });
  }
  return out;
}

async function sendWhatsAppNotice(args: {
  phone: string;
  branchId: string | null;
  orgName: string;
  text: string;
}) {
  try {
    const bridgeUrl = import.meta.env.VITE_WHATSAPP_BRIDGE_URL || 'https://salonosxgemini.onrender.com/api/whatsapp';
    if (!bridgeUrl || !args.phone) return;
    await fetch(`${bridgeUrl}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: args.phone,
        text: args.text,
        branchId: args.branchId,
        messageType: 'booking',
      }),
    });
  } catch (e) {
    console.error('Failed to send WhatsApp notice', e);
  }
}

export default function BookingDetailSheet({ appointment: app, onClose, onChanged }: Props) {
  const { workspace } = useAuth();
  const { showToast } = useToast();

  const [busy, setBusy] = useState(false);
  const [rescheduling, setRescheduling] = useState(false);
  const [newDate, setNewDate] = useState(app.appointment_date);
  const [newTime, setNewTime] = useState<string | null>(null);
  const [slots, setSlots] = useState<AvailabilitySlot[]>([]);
  const [loadingSlots, setLoadingSlots] = useState(false);

  const canCancel = workspace?.role === 'OWNER' || workspace?.role === 'MANAGER';
  const canAct = workspace?.role === 'OWNER' || workspace?.role === 'MANAGER' || workspace?.role === 'STAFF';

  const startDateTime = useMemo(
    () => new Date(`${app.appointment_date}T${app.start_time}`),
    [app.appointment_date, app.start_time]
  );

  // Date.now() can't be read directly during render (impure) — sample it once after
  // mount instead. A stale read for the few seconds until this effect runs is fine;
  // this only gates whether Complete/No-show are clickable, not a live countdown.
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => { setNow(Date.now()); }, []);
  const hasStarted = now !== null && now >= startDateTime.getTime();

  const dateStrip = useMemo(() => buildRescheduleDateStrip(), []);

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

  async function confirmReschedule() {
    if (!newTime) return;
    setBusy(true);
    try {
      const duration = app.total_duration_minutes ?? 30;
      const endTime = new Date(`2000-01-01T${newTime}`);
      endTime.setMinutes(endTime.getMinutes() + duration);
      const endTimeStr = endTime.toTimeString().slice(0, 8);

      await rescheduleAppointment(app.id, newDate, newTime, endTimeStr);

      const formattedDate = new Date(newDate).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
      await sendWhatsAppNotice({
        phone: app.customer_phone,
        branchId: workspace?.branchId ?? null,
        orgName: workspace?.orgName ?? '',
        text: `Hi ${app.customer_name || 'there'},\n\nYour appointment at ${workspace?.orgName} has been rescheduled to ${formattedDate} at ${formatTimeLabel(newTime)}.\n\nSee you then!`,
      });

      showToast('Appointment rescheduled', 'success');
      onChanged();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not reschedule.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function markStatus(status: 'COMPLETED' | 'NO_SHOW') {
    setBusy(true);
    try {
      await updateAppointmentStatus(app.id, status);
      showToast(status === 'COMPLETED' ? 'Marked as completed' : 'Marked as no-show', 'success');
      onChanged();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not update status.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleCancel() {
    setBusy(true);
    try {
      await updateAppointmentStatus(app.id, 'CANCELLED');

      const formattedDate = new Date(app.appointment_date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
      await sendWhatsAppNotice({
        phone: app.customer_phone,
        branchId: workspace?.branchId ?? null,
        orgName: workspace?.orgName ?? '',
        text: `Hi ${app.customer_name || 'there'},\n\nWe sincerely apologize, but your appointment at ${workspace?.orgName} on ${formattedDate} has been cancelled due to unforeseen circumstances. Please contact us to reschedule.\n\nThank you for your understanding.`,
      });

      showToast('Appointment cancelled', 'success');
      onChanged();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not cancel.', 'error');
    } finally {
      setBusy(false);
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

          {!rescheduling ? (
            <div>
              <p className="text-body" style={{ marginBottom: '0.25rem' }}>
                {new Date(app.appointment_date).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })} · {formatTimeLabel(app.start_time)}
                {app.total_duration_minutes ? ` · ${app.total_duration_minutes}m` : ''}
              </p>
              <p className="text-small">{serviceNames}</p>
              {app.customer_notes && (
                <p className="text-small" style={{ marginTop: '0.375rem' }}>Notes: "{app.customer_notes}"</p>
              )}
              {app.reference_code && (
                <p className="text-small" style={{ marginTop: '0.375rem' }}>Ref: {app.reference_code}</p>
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
              <button className="btn btn-secondary" onClick={() => setRescheduling(false)} disabled={busy}>Back</button>
              <button className="btn btn-primary" onClick={confirmReschedule} disabled={!newTime || busy}>
                {busy ? <Loader2 size={15} className="auth-spinner" /> : 'Save New Time'}
              </button>
            </div>
          ) : app.status === 'SCHEDULED' && canAct ? (
            <>
              <div className="apt-detail-actions">
                <button className="btn btn-secondary" onClick={openReschedule} disabled={busy}>Reschedule</button>
                <button
                  className="btn btn-secondary"
                  onClick={() => markStatus('COMPLETED')}
                  disabled={busy || !hasStarted}
                  title={!hasStarted ? "Can't mark complete before the appointment starts" : undefined}
                >
                  Mark Completed
                </button>
              </div>
              <div className="apt-detail-actions">
                <button
                  className="btn btn-secondary"
                  onClick={() => markStatus('NO_SHOW')}
                  disabled={busy || !hasStarted}
                  title={!hasStarted ? "Can't mark no-show before the appointment starts" : undefined}
                >
                  Mark No-show
                </button>
                {canCancel && (
                  <button
                    className="btn btn-secondary"
                    onClick={handleCancel}
                    disabled={busy}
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
