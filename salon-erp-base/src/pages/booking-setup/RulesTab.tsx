import { useState } from 'react';
import { Minus, Plus, Info, PauseCircle, PlayCircle, Loader2, Check } from 'lucide-react';
import {
  updateBookingSettings, setBookingsPause,
  type BranchBookingSettings,
} from '../../services/bookingSetupService';

/**
 * Booking rules: capacity, slot granularity, lead time, OTP requirement, and the
 * "pause bookings right now" action.
 *
 * The capacity field is deliberately framed as "how many customers can you serve at
 * once" rather than "how many chairs" — chairs is the wrong unit (see
 * chair_count, which exists purely as a display fact and never feeds availability
 * math). max_concurrent_bookings IS the number the availability engine
 * (get_branch_availability in migration 003) uses to decide if a slot is full.
 */

type Props = {
  branchId: string;
  settings: BranchBookingSettings;
  onChange: (s: BranchBookingSettings) => void;
  isOwner: boolean;
};

/** Shape every sub-card actually needs — `disabled`, not `isOwner`. */
type CardProps = {
  branchId: string;
  settings: BranchBookingSettings;
  onChange: (s: BranchBookingSettings) => void;
  disabled: boolean;
};

const SLOT_INTERVALS = [10, 15, 20, 30, 45, 60] as const;

export default function RulesTab({ branchId, settings, onChange, isOwner }: Props) {
  return (
    <div>
      <PauseCard branchId={branchId} settings={settings} onChange={onChange} disabled={!isOwner} />
      <CapacityCard branchId={branchId} settings={settings} onChange={onChange} disabled={!isOwner} />
      <TimingCard branchId={branchId} settings={settings} onChange={onChange} disabled={!isOwner} />
      <VerificationCard branchId={branchId} settings={settings} onChange={onChange} disabled={!isOwner} />
      <SelfServiceCard branchId={branchId} settings={settings} onChange={onChange} disabled={!isOwner} />
      <PolicyCard branchId={branchId} settings={settings} onChange={onChange} disabled={!isOwner} />
    </div>
  );
}

function useSaveState() {
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(fn: () => Promise<void>) {
    setSaving(true);
    setError(null);
    try {
      await fn();
      setSaved(true);
      setTimeout(() => setSaved(false), 1600);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save changes.');
    } finally {
      setSaving(false);
    }
  }
  return { saving, saved, error, run };
}

function SaveButton({ saving, saved, onClick, disabled }: { saving: boolean; saved: boolean; onClick: () => void; disabled?: boolean }) {
  return (
    <button className="btn btn-secondary btn-sm" onClick={onClick} disabled={disabled || saving} style={{ marginTop: '0.75rem' }}>
      {saving ? <Loader2 size={14} className="auth-spinner" /> : saved ? <Check size={14} /> : null}
      {saving ? 'Saving…' : saved ? 'Saved' : 'Save'}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Pause (the "stop taking bookings right now" panic button)
// ---------------------------------------------------------------------------

function PauseCard({ branchId, settings, onChange, disabled }: CardProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hours, setHours] = useState(2);
  const [reason, setReason] = useState('');

  const isPaused = Boolean(settings.bookings_paused_until && new Date(settings.bookings_paused_until) > new Date());

  async function pause() {
    setBusy(true);
    setError(null);
    try {
      const until = new Date(Date.now() + hours * 3600_000).toISOString();
      await setBookingsPause(branchId, until, reason.trim() || null);
      onChange({ ...settings, bookings_paused_until: until, pause_reason: reason.trim() || null });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not pause bookings.');
    } finally {
      setBusy(false);
    }
  }

  async function resume() {
    setBusy(true);
    setError(null);
    try {
      await setBookingsPause(branchId, null, null);
      onChange({ ...settings, bookings_paused_until: null, pause_reason: null });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resume bookings.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bset-section">
      <p className="bset-section-title">Quick action</p>
      {isPaused ? (
        <div className="bset-alert warn">
          <PauseCircle size={18} />
          <div className="bset-alert-body">
            <div className="bset-alert-title">Bookings are paused</div>
            <div className="bset-alert-text">
              Until {new Date(settings.bookings_paused_until!).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}
              {settings.pause_reason ? ` · ${settings.pause_reason}` : ''}
            </div>
            {!disabled && (
              <button className="btn btn-secondary btn-sm" onClick={resume} disabled={busy} style={{ marginTop: '0.5rem' }}>
                {busy ? <Loader2 size={14} className="auth-spinner" /> : <PlayCircle size={14} />}
                Resume bookings now
              </button>
            )}
          </div>
        </div>
      ) : (
        !disabled && (
          <div className="bset-card">
            <div className="bset-toggle-row">
              <div className="bset-toggle-text">
                <div className="bset-toggle-title">Pause online bookings</div>
                <div className="bset-toggle-desc">Stops new bookings temporarily — for a busy afternoon, a staff shortage, etc.</div>
              </div>
            </div>
            <div className="bset-field-row" style={{ marginTop: '0.75rem' }}>
              <div className="bset-field">
                <label className="bset-label">For how long?</label>
                <select className="bset-select" value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                  <option value={1}>1 hour</option>
                  <option value={2}>2 hours</option>
                  <option value={4}>4 hours</option>
                  <option value={24}>The rest of today</option>
                  <option value={72}>3 days</option>
                </select>
              </div>
              <div className="bset-field">
                <label className="bset-label">Reason <span className="bset-label-optional">(shown to customers)</span></label>
                <input className="bset-input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Back at 4pm" maxLength={140} />
              </div>
            </div>
            {error && <p className="bset-error-text">{error}</p>}
            <button className="btn btn-secondary btn-sm" onClick={pause} disabled={busy} style={{ marginTop: '0.75rem', width: '100%', justifyContent: 'center' }}>
              {busy ? <Loader2 size={14} className="auth-spinner" /> : <PauseCircle size={14} />}
              Pause bookings
            </button>
          </div>
        )
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Capacity
// ---------------------------------------------------------------------------

function CapacityCard({ branchId, settings, onChange, disabled }: CardProps) {
  const [capacity, setCapacity] = useState(settings.max_concurrent_bookings);
  const [chairCount, setChairCount] = useState(settings.chair_count ?? 0);
  const { saving, saved, error, run } = useSaveState();

  const dirty = capacity !== settings.max_concurrent_bookings || chairCount !== (settings.chair_count ?? 0);

  function save() {
    run(async () => {
      const patch = { max_concurrent_bookings: capacity, chair_count: chairCount || null };
      await updateBookingSettings(branchId, patch);
      onChange({ ...settings, ...patch });
    });
  }

  return (
    <div className="bset-section">
      <p className="bset-section-title">Capacity</p>
      <div className="bset-card">
        <div className="bset-field">
          <label className="bset-label">How many customers can you serve at the same time?</label>
          <div className="bset-stepper">
            <button className="bset-stepper-btn" onClick={() => setCapacity((v) => Math.max(1, v - 1))} disabled={disabled || capacity <= 1}>
              <Minus size={16} />
            </button>
            <span className="bset-stepper-value">{capacity}</span>
            <button className="bset-stepper-btn" onClick={() => setCapacity((v) => Math.min(50, v + 1))} disabled={disabled || capacity >= 50}>
              <Plus size={16} />
            </button>
          </div>
          <div className="bset-capacity-note">
            <Info size={14} />
            <p>
              This is not your chair count — it's how many customers can be served <em>at once</em>, accounting for staff on shift.
              A salon with 6 chairs but 2 stylists working should set this to 2.
            </p>
          </div>
        </div>

        <div className="bset-field" style={{ marginTop: '1rem' }}>
          <label className="bset-label">Number of stations/chairs <span className="bset-label-optional">(shown on your page — doesn't affect availability)</span></label>
          <div className="bset-stepper">
            <button className="bset-stepper-btn" onClick={() => setChairCount((v) => Math.max(0, v - 1))} disabled={disabled || chairCount <= 0}>
              <Minus size={16} />
            </button>
            <span className="bset-stepper-value">{chairCount || '—'}</span>
            <button className="bset-stepper-btn" onClick={() => setChairCount((v) => v + 1)} disabled={disabled}>
              <Plus size={16} />
            </button>
          </div>
        </div>

        {error && <p className="bset-error-text">{error}</p>}
        {dirty && !disabled && <SaveButton saving={saving} saved={saved} onClick={save} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Timing
// ---------------------------------------------------------------------------

function TimingCard({ branchId, settings, onChange, disabled }: CardProps) {
  const [interval_, setInterval_] = useState(settings.slot_interval_minutes);
  const [minAdvance, setMinAdvance] = useState(settings.min_advance_minutes);
  const [maxAdvance, setMaxAdvance] = useState(settings.max_advance_days);
  const [defaultDuration, setDefaultDuration] = useState(settings.default_service_duration_minutes);
  const [buffer, setBuffer] = useState(settings.buffer_minutes);
  const { saving, saved, error, run } = useSaveState();

  const dirty =
    interval_ !== settings.slot_interval_minutes || minAdvance !== settings.min_advance_minutes ||
    maxAdvance !== settings.max_advance_days || defaultDuration !== settings.default_service_duration_minutes ||
    buffer !== settings.buffer_minutes;

  function save() {
    run(async () => {
      const patch = {
        slot_interval_minutes: interval_ as BranchBookingSettings['slot_interval_minutes'],
        min_advance_minutes: minAdvance,
        max_advance_days: maxAdvance,
        default_service_duration_minutes: defaultDuration,
        buffer_minutes: buffer,
      };
      await updateBookingSettings(branchId, patch);
      onChange({ ...settings, ...patch });
    });
  }

  return (
    <div className="bset-section">
      <p className="bset-section-title">Scheduling</p>
      <div className="bset-card">
        <div className="bset-field">
          <label className="bset-label">Slot length</label>
          <select
            className="bset-select"
            value={interval_}
            onChange={(e) => {
              const parsed = Number(e.target.value);
              if (SLOT_INTERVALS.includes(parsed as (typeof SLOT_INTERVALS)[number])) {
                setInterval_(parsed as (typeof SLOT_INTERVALS)[number]);
              }
            }}
            disabled={disabled}
          >
            {SLOT_INTERVALS.map((m) => <option key={m} value={m}>{m} minutes</option>)}
          </select>
        </div>
        <div className="bset-field-row">
          <div className="bset-field">
            <label className="bset-label">Minimum notice</label>
            <select className="bset-select" value={minAdvance} onChange={(e) => setMinAdvance(Number(e.target.value))} disabled={disabled}>
              <option value={0}>None — walk-ins welcome</option>
              <option value={30}>30 minutes</option>
              <option value={60}>1 hour</option>
              <option value={120}>2 hours</option>
              <option value={720}>12 hours</option>
              <option value={1440}>1 day</option>
            </select>
          </div>
          <div className="bset-field">
            {/*
              How far ahead CUSTOMERS may book themselves on the public portal. Your own staff
              are not bound by this — they book against a fixed 180-day ceiling
              (staff_booking_horizon_days(), migration 019), because a stylist agreeing a date
              with the client in the chair is a different act from a stranger filling next March
              unattended.
              Options run to 180 to match the bbs_max_advance CHECK constraint; anything larger
              would be rejected by the database.
            */}
            <label className="bset-label">Booking window</label>
            <select className="bset-select" value={maxAdvance} onChange={(e) => setMaxAdvance(Number(e.target.value))} disabled={disabled}>
              <option value={7}>1 week ahead</option>
              <option value={14}>2 weeks ahead</option>
              <option value={30}>1 month ahead</option>
              <option value={60}>2 months ahead</option>
              <option value={90}>3 months ahead</option>
              <option value={120}>4 months ahead</option>
              <option value={180}>6 months ahead</option>
            </select>
            <p className="bset-hint">Applies to online customer bookings. Your staff can book up to 6 months ahead.</p>
          </div>
        </div>
        <div className="bset-field-row">
          <div className="bset-field">
            <label className="bset-label">Default duration <span className="bset-label-optional">(for services without one)</span></label>
            <select className="bset-select" value={defaultDuration} onChange={(e) => setDefaultDuration(Number(e.target.value))} disabled={disabled}>
              <option value={15}>15 minutes</option>
              <option value={30}>30 minutes</option>
              <option value={45}>45 minutes</option>
              <option value={60}>1 hour</option>
            </select>
          </div>
          <div className="bset-field">
            <label className="bset-label">Cleanup buffer <span className="bset-label-optional">(after each booking)</span></label>
            <select className="bset-select" value={buffer} onChange={(e) => setBuffer(Number(e.target.value))} disabled={disabled}>
              <option value={0}>None</option>
              <option value={5}>5 minutes</option>
              <option value={10}>10 minutes</option>
              <option value={15}>15 minutes</option>
            </select>
          </div>
        </div>
        {error && <p className="bset-error-text">{error}</p>}
        {dirty && !disabled && <SaveButton saving={saving} saved={saved} onClick={save} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Verification & approval
// ---------------------------------------------------------------------------

function VerificationCard({ branchId, settings, onChange, disabled }: CardProps) {
  const [requireOtp, setRequireOtp] = useState(settings.require_otp);
  const [requiresApproval, setRequiresApproval] = useState(settings.requires_approval);
  const [savingField, setSavingField] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function toggle(field: 'require_otp' | 'requires_approval', value: boolean) {
    setSavingField(field);
    setError(null);
    try {
      await updateBookingSettings(branchId, { [field]: value });
      if (field === 'require_otp') setRequireOtp(value); else setRequiresApproval(value);
      onChange({ ...settings, [field]: value });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update setting.');
      if (field === 'require_otp') setRequireOtp(settings.require_otp); else setRequiresApproval(settings.requires_approval);
    } finally {
      setSavingField(null);
    }
  }

  return (
    <div className="bset-section">
      <p className="bset-section-title">Verification</p>
      <div className="bset-card">
        <div className="bset-toggle-row">
          <div className="bset-toggle-text">
            <div className="bset-toggle-title">Require phone verification</div>
            <div className="bset-toggle-desc">Customers confirm a code by SMS before their booking is created. Recommended.</div>
          </div>
          <button
            className={`bset-switch ${requireOtp ? 'on' : ''}`}
            onClick={() => toggle('require_otp', !requireOtp)}
            disabled={disabled || savingField === 'require_otp'}
            role="switch"
            aria-checked={requireOtp}
            aria-label="Require phone verification"
          />
        </div>
        <div className="bset-toggle-row">
          <div className="bset-toggle-text">
            <div className="bset-toggle-title">Confirm bookings manually</div>
            <div className="bset-toggle-desc">New bookings wait for your approval instead of confirming automatically.</div>
          </div>
          <button
            className={`bset-switch ${requiresApproval ? 'on' : ''}`}
            onClick={() => toggle('requires_approval', !requiresApproval)}
            disabled={disabled || savingField === 'requires_approval'}
            role="switch"
            aria-checked={requiresApproval}
            aria-label="Confirm bookings manually"
          />
        </div>
        {error && <p className="bset-error-text">{error}</p>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Customer self-service (migration 014)
// ---------------------------------------------------------------------------

/**
 * What customers may do with their own booking from the link we WhatsApp them.
 *
 * The two toggles have different defaults on purpose, and it's worth the owner understanding
 * why: rescheduling keeps the customer and costs the salon nothing, so it's on. Cancelling
 * releases a chair that may not get refilled, which is a revenue decision — so it stays off
 * until someone chooses it.
 */
function SelfServiceCard({ branchId, settings, onChange, disabled }: CardProps) {
  const [allowReschedule, setAllowReschedule] = useState(settings.allow_customer_reschedule ?? true);
  const [allowCancel, setAllowCancel] = useState(settings.allow_customer_cancellation ?? false);
  const [cutoff, setCutoff] = useState(settings.customer_change_cutoff_hours ?? 2);
  const [savingField, setSavingField] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { saving, saved, error: cutoffError, run } = useSaveState();

  const cutoffDirty = cutoff !== (settings.customer_change_cutoff_hours ?? 2);

  async function toggle(
    field: 'allow_customer_reschedule' | 'allow_customer_cancellation',
    value: boolean
  ) {
    setSavingField(field);
    setError(null);
    try {
      await updateBookingSettings(branchId, { [field]: value });
      if (field === 'allow_customer_reschedule') setAllowReschedule(value);
      else setAllowCancel(value);
      onChange({ ...settings, [field]: value });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update setting.');
      // Snap back to the stored value: a switch showing a state that didn't save is worse
      // than one that visibly refused.
      if (field === 'allow_customer_reschedule') {
        setAllowReschedule(settings.allow_customer_reschedule ?? true);
      } else {
        setAllowCancel(settings.allow_customer_cancellation ?? false);
      }
    } finally {
      setSavingField(null);
    }
  }

  function saveCutoff() {
    run(async () => {
      const patch = { customer_change_cutoff_hours: cutoff };
      await updateBookingSettings(branchId, patch);
      onChange({ ...settings, ...patch });
    });
  }

  return (
    <div className="bset-section">
      <p className="bset-section-title">What customers can change</p>
      <div className="bset-card">
        <div className="bset-toggle-row">
          <div className="bset-toggle-text">
            <div className="bset-toggle-title">Let customers move their booking</div>
            <div className="bset-toggle-desc">
              They get a link on WhatsApp to pick a different time from your open slots. You're
              notified when they do.
            </div>
          </div>
          <button
            className={`bset-switch ${allowReschedule ? 'on' : ''}`}
            onClick={() => toggle('allow_customer_reschedule', !allowReschedule)}
            disabled={disabled || savingField === 'allow_customer_reschedule'}
            role="switch"
            aria-checked={allowReschedule}
            aria-label="Let customers move their booking"
          />
        </div>

        <div className="bset-toggle-row">
          <div className="bset-toggle-text">
            <div className="bset-toggle-title">Let customers cancel</div>
            <div className="bset-toggle-desc">
              Off by default. When off, the link asks them to call you instead — better than a
              customer who quietly doesn't turn up.
            </div>
          </div>
          <button
            className={`bset-switch ${allowCancel ? 'on' : ''}`}
            onClick={() => toggle('allow_customer_cancellation', !allowCancel)}
            disabled={disabled || savingField === 'allow_customer_cancellation'}
            role="switch"
            aria-checked={allowCancel}
            aria-label="Let customers cancel"
          />
        </div>

        {/* Only meaningful if they can change something at all. */}
        {(allowReschedule || allowCancel) && (
          <div className="bset-field">
            <label className="bset-label">
              Stop allowing changes{' '}
              <span className="bset-label-optional">(this long before the appointment)</span>
            </label>
            <select
              className="bset-select"
              value={cutoff}
              onChange={(e) => setCutoff(Number(e.target.value))}
              disabled={disabled}
            >
              <option value={0}>Right up to the appointment</option>
              <option value={1}>1 hour before</option>
              <option value={2}>2 hours before</option>
              <option value={4}>4 hours before</option>
              <option value={12}>12 hours before</option>
              <option value={24}>1 day before</option>
              <option value={48}>2 days before</option>
            </select>
            <p className="bset-hint">
              Inside this window the link tells them to call you instead.
            </p>
          </div>
        )}

        {error && <p className="bset-error-text">{error}</p>}
        {cutoffError && <p className="bset-error-text">{cutoffError}</p>}
        {cutoffDirty && !disabled && <SaveButton saving={saving} saved={saved} onClick={saveCutoff} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Cancellation policy text
// ---------------------------------------------------------------------------

function PolicyCard({ branchId, settings, onChange, disabled }: CardProps) {
  const [policy, setPolicy] = useState(settings.cancellation_policy ?? '');
  const { saving, saved, error, run } = useSaveState();
  const dirty = policy !== (settings.cancellation_policy ?? '');

  function save() {
    run(async () => {
      const patch = { cancellation_policy: policy.trim() || null };
      await updateBookingSettings(branchId, patch);
      onChange({ ...settings, ...patch });
    });
  }

  return (
    <div className="bset-section">
      <p className="bset-section-title">Cancellation policy</p>
      <div className="bset-card">
        <div className="bset-field">
          <label className="bset-label">Shown to customers before they confirm <span className="bset-label-optional">(optional)</span></label>
          <textarea className="bset-textarea" value={policy} onChange={(e) => setPolicy(e.target.value)} placeholder="Free to cancel up to 2 hours before your appointment." maxLength={500} disabled={disabled} />
        </div>
        {error && <p className="bset-error-text">{error}</p>}
        {dirty && !disabled && <SaveButton saving={saving} saved={saved} onClick={save} />}
      </div>
    </div>
  );
}
