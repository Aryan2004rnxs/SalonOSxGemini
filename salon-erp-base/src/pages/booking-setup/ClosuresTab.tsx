import { useState } from 'react';
import { Plus, X, Loader2, CalendarOff } from 'lucide-react';
import {
  createClosure, cancelClosure,
  type BranchClosure,
} from '../../services/bookingSetupService';
import { todayString } from '../../lib/dates';

/**
 * Closures: "we're shut from date X to date Y" — renovation, a holiday, a staff
 * shortage. Distinct from the Hours tab, which is a weekly recurring pattern; a
 * closure is a one-off range that temporarily overrides it.
 *
 * All writes go through create_branch_closure()/cancel_branch_closure() (migration
 * 002d), never a direct table INSERT/UPDATE, because those RPCs also:
 *   - re-verify the caller is OWNER, or MANAGER of exactly this branch
 *   - enforce that only an OWNER may create a PERMANENT closure
 *   - mirror the result onto salon_profiles.google_business_status
 *   - write branch_status_audit
 * atomically. A raw table write here would silently skip all of that.
 */

type Props = {
  branchId: string;
  closures: BranchClosure[];
  onChange: (c: BranchClosure[]) => void;
  isOwner: boolean;
  role: string;
};

const TYPE_LABELS: Record<BranchClosure['closure_type'], string> = {
  TEMPORARY: 'Temporary',
  HOLIDAY: 'Holiday',
  MAINTENANCE: 'Maintenance',
  PERMANENT: 'Permanent',
};

export default function ClosuresTab({ branchId, closures, onChange, isOwner, role }: Props) {
  const canWrite = role === 'OWNER' || role === 'MANAGER';
  const [showForm, setShowForm] = useState(false);

  return (
    <div className="bset-section">
      <p className="bset-section-title">Upcoming closures</p>
      <div className="bset-card">
        {closures.length === 0 ? (
          <p className="bset-hint" style={{ margin: 0 }}>No closures scheduled. Your booking page will show as open according to your weekly hours.</p>
        ) : (
          closures.map((c) => (
            <ClosureRow key={c.id} closure={c} canDelete={isOwner} onCancelled={(id) => onChange(closures.filter((x) => x.id !== id))} />
          ))
        )}

        {canWrite && !showForm && (
          <button className="settings-action-btn" style={{ width: '100%', marginTop: closures.length ? '0.75rem' : 0 }} onClick={() => setShowForm(true)}>
            <Plus size={16} />
            <span>Add a closure</span>
          </button>
        )}

        {showForm && (
          <ClosureForm
            branchId={branchId}
            isOwner={isOwner}
            onCreated={(c) => { onChange([...closures, c].sort((a, b) => a.starts_on.localeCompare(b.starts_on))); setShowForm(false); }}
            onCancel={() => setShowForm(false)}
          />
        )}
      </div>
    </div>
  );
}

function ClosureRow({ closure, canDelete, onCancelled }: { closure: BranchClosure; canDelete: boolean; onCancelled: (id: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleCancel() {
    if (!window.confirm('Cancel this closure? Bookings will reopen for these dates immediately.')) return;
    setBusy(true);
    setError(null);
    try {
      await cancelClosure(closure.id, 'Cancelled from Booking Setup');
      onCancelled(closure.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not cancel closure.');
      setBusy(false);
    }
  }

  const dateLabel = closure.ends_on && closure.ends_on !== closure.starts_on
    ? `${formatDate(closure.starts_on)} – ${formatDate(closure.ends_on)}`
    : closure.ends_on === null
      ? `From ${formatDate(closure.starts_on)} · ongoing`
      : formatDate(closure.starts_on);

  return (
    <div className="bset-closure-item">
      <div>
        <div className="bset-closure-dates">{dateLabel}</div>
        {closure.public_message && <div className="bset-closure-reason">"{closure.public_message}"</div>}
        {error && <p className="bset-error-text">{error}</p>}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
        <span className="bset-closure-badge">{TYPE_LABELS[closure.closure_type]}</span>
        {canDelete && (
          <button className="bset-stepper-btn" onClick={handleCancel} disabled={busy} aria-label="Cancel closure" title="Cancel closure">
            {busy ? <Loader2 size={14} className="auth-spinner" /> : <X size={14} />}
          </button>
        )}
      </div>
    </div>
  );
}

function ClosureForm({ branchId, isOwner, onCreated, onCancel }: {
  branchId: string;
  isOwner: boolean;
  onCreated: (c: BranchClosure) => void;
  onCancel: () => void;
}) {
  // Local calendar parts: the UTC form rolls back a day in IST before 05:30, so an owner
  // adding a closure late at night was defaulted to (and floored at) yesterday.
  const today = todayString();
  const [type, setType] = useState<BranchClosure['closure_type']>('TEMPORARY');
  const [startsOn, setStartsOn] = useState(today);
  const [endsOn, setEndsOn] = useState(today);
  const [openEnded, setOpenEnded] = useState(false);
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (type === 'PERMANENT' && !isOwner) {
      setError('Only the salon owner can mark the salon permanently closed.');
      return;
    }
    if (!openEnded && endsOn < startsOn) {
      setError('End date must be on or after the start date.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const id = await createClosure({
        branchId,
        closureType: type,
        startsOn,
        endsOn: type === 'PERMANENT' || openEnded ? null : endsOn,
        reason: reason.trim() || null,
        publicMessage: message.trim() || null,
        pushToGoogle: true,
      });
      onCreated({
        id,
        branch_id: branchId,
        closure_type: type,
        starts_on: startsOn,
        ends_on: type === 'PERMANENT' || openEnded ? null : endsOn,
        reason: reason.trim() || null,
        public_message: message.trim() || null,
        push_to_google: true,
        is_active: true,
        created_at: new Date().toISOString(),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create closure.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bset-card" style={{ marginTop: '0.75rem', background: 'var(--bg-primary)' }}>
      <div className="bset-field">
        <label className="bset-label">Type</label>
        <select className="bset-select" value={type} onChange={(e) => setType(e.target.value as BranchClosure['closure_type'])}>
          <option value="TEMPORARY">Temporary closure</option>
          <option value="HOLIDAY">Holiday</option>
          <option value="MAINTENANCE">Maintenance / renovation</option>
          {isOwner && <option value="PERMANENT">Permanently closed</option>}
        </select>
        {type === 'PERMANENT' && (
          <p className="bset-hint" style={{ color: '#ef4444' }}>
            This tells customers the salon has closed for good and cannot be undone from here.
          </p>
        )}
      </div>

      {type !== 'PERMANENT' && (
        <>
          <div className="bset-field-row">
            <div className="bset-field">
              <label className="bset-label">From</label>
              <input type="date" className="bset-input" value={startsOn} onChange={(e) => setStartsOn(e.target.value)} min={today} />
            </div>
            <div className="bset-field">
              <label className="bset-label">To</label>
              <input type="date" className="bset-input" value={endsOn} onChange={(e) => setEndsOn(e.target.value)} min={startsOn} disabled={openEnded} />
            </div>
          </div>
          <div className="bset-toggle-row">
            <div className="bset-toggle-text">
              <div className="bset-toggle-title">No end date yet</div>
              <div className="bset-toggle-desc">You'll come back and reopen it manually.</div>
            </div>
            <button className={`bset-switch ${openEnded ? 'on' : ''}`} onClick={() => setOpenEnded((v) => !v)} role="switch" aria-checked={openEnded} aria-label="No end date" />
          </div>
        </>
      )}

      <div className="bset-field" style={{ marginTop: '0.75rem' }}>
        <label className="bset-label">Message to customers <span className="bset-label-optional">(optional)</span></label>
        <input className="bset-input" value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Reopening 18 Aug — call us meanwhile" maxLength={200} />
      </div>
      <div className="bset-field">
        <label className="bset-label">Internal note <span className="bset-label-optional">(optional, staff only)</span></label>
        <input className="bset-input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Renovation" maxLength={200} />
      </div>

      {error && <p className="bset-error-text">{error}</p>}

      <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.75rem' }}>
        <button className="btn btn-primary btn-sm" onClick={submit} disabled={busy}>
          {busy ? <Loader2 size={14} className="auth-spinner" /> : <CalendarOff size={14} />}
          Create closure
        </button>
        <button className="btn btn-secondary btn-sm" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </div>
  );
}

function formatDate(iso: string): string {
  return new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}
