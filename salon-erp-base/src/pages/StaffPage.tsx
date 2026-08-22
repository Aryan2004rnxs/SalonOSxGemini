import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { createPortal } from 'react-dom';
import { UserPlus, Loader2, Copy, Check, X, Users, Clock, Building2, AlertCircle, ChevronRight } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import StaffProfilePanel from './StaffProfilePanel';
import type { FinanceScope, CustomerScope } from '../lib/capabilities';
import './auth/auth.css';
import './staff-profile.css';

interface StaffMember {
  id: string;
  user_id: string;
  role: string;
  full_name: string;
  phone_number: string | null;
  email: string | null;
  is_active: boolean;
}

type InviteRole = 'OWNER' | 'MANAGER' | 'STAFF' | 'APPRENTICE' | 'RECEPTIONIST';

interface InviteForm {
  fullName: string;
  phone: string;
  role: InviteRole;
  branchIds: string[];
  /** RECEPTIONIST only. Mirror migration 043's defaults exactly. */
  financeScope: FinanceScope;
  customerScope: CustomerScope;
}

const ROLE_DESCRIPTIONS: Record<InviteRole, string> = {
  OWNER: 'Full access — can manage everything including finances & staff',
  MANAGER: 'Can view finances, manage staff & branches',
  STAFF: 'Can serve customers and view own performance',
  APPRENTICE: 'Limited access — learning & assisting',
  RECEPTIONIST: 'A shared counter login for one shop — bills customers, never sees pay or the salon’s takings',
};

/**
 * The front desk is invited on the SHOP'S OWN PHONE NUMBER, not a person's.
 *
 * Worth spelling out on the screen, because the tempting shortcut is actively dangerous: in
 * this system a phone number IS an identity (Firebase OTP -> auth-bridge -> the JWT that every
 * policy trusts), so putting the owner's number on the counter does not mean "a bit too much
 * access", it means the counter *is* the owner — org-wide bills, payroll, price list.
 */
const DESK_PHONE_HINT =
  'Use a phone number that belongs to this counter, not a person’s. It only needs to receive '
  + 'one OTP when you set the device up.';

const FINANCE_SCOPE_LABELS: Record<FinanceScope, string> = {
  NONE: 'No money at all — bills and reprints only',
  DRAWER: 'Cash to hand over, today only (recommended)',
  BRANCH: 'The whole branch ledger and its history',
};

const CUSTOMER_SCOPE_LABELS: Record<CustomerScope, string> = {
  NONE: 'None — bills stay anonymous',
  SEARCH: 'Find one customer, phone number hidden (recommended)',
  FULL: 'Browse the full customer list, numbers visible',
};

export default function StaffPage() {
  const navigate = useNavigate();

  const { workspace } = useAuth();
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [loadingStaff, setLoadingStaff] = useState(true);
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [inviteForm, setInviteForm] = useState<InviteForm>({ fullName: '', phone: '', role: 'STAFF', branchIds: [], financeScope: 'DRAWER', customerScope: 'SEARCH' });
  const [inviteLoading, setInviteLoading] = useState(false);
  const [inviteError, setInviteError] = useState('');
  const [generatedCode, setGeneratedCode] = useState('');
  const [copied, setCopied] = useState(false);
  const [branches, setBranches] = useState<{id: string, name: string}[]>([]);
  const [selectedMember, setSelectedMember] = useState<StaffMember | null>(null);

  const isOwnerOrManager = workspace?.role === 'OWNER' || workspace?.role === 'MANAGER';
  const isOwner = workspace?.role === 'OWNER';

  useEffect(() => {
    fetchStaff();
    if (isOwner) fetchBranches();
  }, [workspace?.orgId]);

  async function fetchBranches() {
    if (!workspace?.orgId) return;
    const { data } = await supabase.from('branches').select('id, name').eq('org_id', workspace.orgId).eq('is_active', true);
    if (data) setBranches(data);
  }

  async function fetchStaff() {
    if (!workspace?.orgId) { setLoadingStaff(false); return; }
    setLoadingStaff(true);
    const { data } = await supabase
      .from('memberships')
      .select('id, user_id, role, is_active, users(full_name, phone_number, email)')
      .eq('org_id', workspace.orgId);

    const mapped: StaffMember[] = (data ?? []).map((m: any) => ({
      id: m.id,
      user_id: m.user_id,
      role: m.role,
      is_active: m.is_active,
      full_name: m.users?.full_name ?? 'Unknown',
      phone_number: m.users?.phone_number ?? null,
      email: m.users?.email ?? null,
    })).sort((a, b) => {
      if (a.is_active === b.is_active) return 0;
      return a.is_active ? -1 : 1;
    });
    setStaff(mapped);
    setLoadingStaff(false);
  }

  async function handleGenerateInvite(e: React.FormEvent) {
    e.preventDefault();
    const name = inviteForm.fullName.trim();
    const phone = inviteForm.phone.replace(/\s/g, '');
    if (!name || name.length < 2) { setInviteError('Name is required (min 2 characters)'); return; }
    if (!phone || !/^[6-9]\d{9}$/.test(phone)) { setInviteError('Enter a valid 10-digit Indian phone number'); return; }

    setInviteLoading(true);
    setInviteError('');

    const branchId = workspace?.branchId;
    if (!workspace?.orgId) { setInviteError('No organization selected.'); setInviteLoading(false); return; }

    const isDeskInvite = inviteForm.role === 'RECEPTIONIST';

    let finalBranchIds: string[] = [];
    if (inviteForm.role === 'OWNER') {
      finalBranchIds = [];
    } else if (isOwner) {
      if (inviteForm.branchIds.length === 0) { setInviteError('Please select at least one branch.'); setInviteLoading(false); return; }
      // A counter belongs to one shop. The database refuses this too
      // (trg_receptionist_invite_single_branch, migration 043) — the check is repeated here
      // only so the message arrives before the round trip.
      if (isDeskInvite && inviteForm.branchIds.length !== 1) {
        setInviteError('A front desk belongs to one shop. Pick exactly one branch — create a separate counter login for each.');
        setInviteLoading(false);
        return;
      }
      finalBranchIds = inviteForm.branchIds;
    } else {
      if (!branchId) { setInviteError('No branch selected. Please select a branch in settings first.'); setInviteLoading(false); return; }
      finalBranchIds = [branchId];
    }

    /**
     * A desk seat goes through its own RPC (migration 043), not generate_invite_code.
     *
     * Two grants have to be decided at invite time and there is nowhere on `memberships` to
     * put them yet — that row is created at redemption. generate_desk_invite carries them on
     * the invite row and verify_and_accept_invite stamps them, so the counter is correct the
     * first time it signs in rather than starting on defaults and being adjusted afterwards.
     * It delegates the code and hashing to generate_invite_code, so there is still one
     * implementation of those.
     */
    const { data, error } = isDeskInvite
      ? await supabase.rpc('generate_desk_invite', {
          p_org_id: workspace.orgId,
          p_branch_id: finalBranchIds[0],
          p_phone_number: phone,
          p_full_name: name,
          p_finance_scope: inviteForm.financeScope,
          p_customer_scope: inviteForm.customerScope,
        })
      : await supabase.rpc('generate_invite_code', {
          p_org_id: workspace.orgId,
          p_branch_ids: finalBranchIds,
          p_phone_number: phone,
          p_full_name: name,
          p_role: inviteForm.role,
        });
    setInviteLoading(false);
    if (error) { setInviteError(error.message); return; }
    setGeneratedCode(data as string);
  }

  async function handleCopyCode() {
    await navigator.clipboard.writeText(generatedCode);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  function resetInviteModal() {
    setShowInviteModal(false);
    setInviteForm({ fullName: '', phone: '', role: 'STAFF', branchIds: [], financeScope: 'DRAWER', customerScope: 'SEARCH' });
    setInviteError('');
    setGeneratedCode('');
    setCopied(false);
  }

  function getRoleBadgeClass(role: string) {
    switch (role) {
      case 'OWNER': return 'role-badge role-owner';
      case 'MANAGER': return 'role-badge role-manager';
      case 'STAFF': return 'role-badge role-staff';
      case 'APPRENTICE': return 'role-badge role-apprentice';
      // Reuses the apprentice swatch rather than adding a colour: both are "limited access",
      // and a new token would need designing in index.css for one badge.
      case 'RECEPTIONIST': return 'role-badge role-apprentice';
      default: return 'role-badge';
    }
  }

  return (
    <div className="animate-slide-up">
      <div className="page-header">
        <div>
          <h2 className="h2">Staff</h2>
          <p className="text-body" style={{ marginTop: '0.125rem' }}>
            {workspace?.orgName}{workspace?.branchName ? ` [${workspace.branchName}]` : ''}
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => navigate('/attendance')}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
          >
            <Clock size={16} />
            Attendance Center
          </button>
          {isOwnerOrManager && (
            <button className="btn btn-primary btn-sm" onClick={() => setShowInviteModal(true)}>
              <UserPlus size={16} />
              Add
            </button>
          )}
        </div>

      </div>

      {loadingStaff ? (
        <div className="staff-list">
          {[1, 2, 3].map((n) => (
            <div
              key={n}
              className="glass-panel staff-card"
              style={{ display: 'flex', alignItems: 'center', padding: '0.875rem 1rem', gap: '0.75rem', pointerEvents: 'none' }}
            >
              {/* Avatar Skeleton */}
              <div className="skeleton-pulse skeleton-avatar" style={{ width: 40, height: 40, flexShrink: 0 }} />

              <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '0.375rem' }}>
                <div className="skeleton-pulse skeleton-text medium" style={{ height: '0.875rem' }} />
                <div className="skeleton-pulse skeleton-text long" style={{ height: '0.625rem' }} />
              </div>

              {/* Role Badge Skeleton */}
              <div className="skeleton-pulse skeleton-button" style={{ width: '60px', height: '1.25rem', borderRadius: '4px' }} />

              {isOwnerOrManager && (
                <div className="skeleton-pulse" style={{ width: '16px', height: '16px', borderRadius: '4px' }} />
              )}
            </div>
          ))}
        </div>
      ) : staff.length === 0 ? (
        <div className="empty-state">
          <Users size={40} style={{ color: 'var(--text-tertiary)' }} />
          <p className="text-body">No staff members yet</p>
          {isOwnerOrManager && (
            <button className="btn btn-primary btn-sm" onClick={() => setShowInviteModal(true)}>
              <UserPlus size={16} /> Invite your first member
            </button>
          )}
        </div>
      ) : (
        <div className="staff-list">
          {staff.map(member => (
            <div
              key={member.id}
              className={`glass-panel staff-card ${!member.is_active ? 'inactive' : ''}`}
              onClick={() => isOwnerOrManager ? setSelectedMember(member) : undefined}
              style={{ display: 'flex', alignItems: 'center', padding: '0.875rem 1rem', gap: '0.75rem', opacity: member.is_active ? 1 : 0.6 }}
            >
              {/* Avatar */}
              <div style={{
                width: 40, height: 40, borderRadius: '50%',
                background: 'linear-gradient(135deg, var(--accent-primary), var(--accent-secondary))',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: 'var(--accent-primary-fg)', fontWeight: 700, fontSize: '0.875rem', flexShrink: 0,
              }}>
                {member.full_name.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase()}
              </div>

              <div className="staff-card-info" style={{ flex: 1, minWidth: 0 }}>
                <div className="staff-card-name">{member.full_name}</div>
                <div className="staff-card-contact">
                  {isOwnerOrManager && (
                    <>
                      {member.phone_number && <span>+91 {member.phone_number}</span>}
                      {member.email && <span>{member.email}</span>}
                    </>
                  )}
                </div>
              </div>

              <span className={getRoleBadgeClass(member.role)}>{member.role}</span>
              {!member.is_active && (
                <span className="role-badge" style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}>Inactive</span>
              )}

              {isOwnerOrManager && (
                <ChevronRight size={16} className="staff-card-arrow" />
              )}
            </div>
          ))}
        </div>
      )}

      {/* Performance only. `onStatusChange` is gone with the deactivate button it existed to
          refresh — status now changes on /staff/:id/access, a real route, so returning here
          remounts this component and `fetchStaff` runs anyway. */}
      {selectedMember && (
        <StaffProfilePanel
          member={selectedMember}
          onClose={() => setSelectedMember(null)}
        />
      )}

      {/* Invite Modal */}
      {showInviteModal && createPortal(
        <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) resetInviteModal(); }}>
          <div className="modal-content animate-slide-up">
            <div className="modal-header">
              <h3 className="h3">{generatedCode ? 'Invite Code Ready' : 'Add Staff Member'}</h3>
              <button className="modal-close" onClick={resetInviteModal}><X size={20} /></button>
            </div>

            <div className="modal-context">
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', marginBottom: '0.25rem' }}>
                <Building2 size={13} />
                <strong>{workspace?.orgName}</strong>
              </div>
              {workspace?.branchName && (
                <div className="staff-branch-badge">
                  <span>[{workspace.branchName}]</span>
                </div>
              )}
            </div>

            {!generatedCode ? (
              <form className="modal-form" onSubmit={handleGenerateInvite} noValidate>
                {inviteError && (
                  <div className="auth-error" style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem' }}>
                    <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '1px' }} />
                    <span>{inviteError}</span>
                  </div>
                )}

                <div className="auth-field">
                  <label className="auth-label">Full Name</label>
                  <input
                    type="text" className="auth-input" placeholder="Staff member's name"
                    value={inviteForm.fullName}
                    onChange={e => { setInviteForm(p => ({ ...p, fullName: e.target.value })); setInviteError(''); }}
                    disabled={inviteLoading} autoFocus
                  />
                </div>

                <div className="auth-field">
                  <label className="auth-label">Phone Number</label>
                  <div className="auth-phone-wrapper">
                    <span className="auth-phone-prefix">+91</span>
                    <input
                      type="tel" className="auth-input auth-input-phone" placeholder="9876543210"
                      value={inviteForm.phone}
                      onChange={e => { setInviteForm(p => ({ ...p, phone: e.target.value.replace(/\D/g, '').slice(0, 10) })); setInviteError(''); }}
                      inputMode="numeric" maxLength={10} disabled={inviteLoading}
                    />
                  </div>
                </div>

                <div className="auth-field">
                  <label className="auth-label">Role</label>
                  <select
                    className="auth-input auth-select" value={inviteForm.role}
                    onChange={e => {
                      const newRole = e.target.value as InviteRole;
                      setInviteForm(p => ({ ...p, role: newRole, branchIds: newRole === 'OWNER' ? [] : p.branchIds }));
                    }}
                    disabled={inviteLoading}
                  >
                    <option value="STAFF">Staff</option>
                    <option value="APPRENTICE">Apprentice</option>
                    {/* Owner-only: generate_desk_invite refuses anybody else
                        (is_current_org_owner), so offering it to a manager would be a dead
                        option. Deciding what a shared terminal may see is the same class of
                        decision as the price list and payroll, both of which are owner-only. */}
                    {isOwner && <option value="RECEPTIONIST">Front desk (shared counter)</option>}
                    <option value="MANAGER">Manager</option>
                    <option value="OWNER">Owner</option>
                  </select>
                  <span className="auth-hint">{ROLE_DESCRIPTIONS[inviteForm.role]}</span>
                </div>

                {inviteForm.role === 'RECEPTIONIST' && (
                  <>
                    <div className="auth-field">
                      <span className="auth-hint" style={{ display: 'block', marginTop: 0 }}>
                        {DESK_PHONE_HINT}
                      </span>
                    </div>

                    <div className="auth-field">
                      <label className="auth-label">Money this counter can see</label>
                      <select
                        className="auth-input auth-select"
                        value={inviteForm.financeScope}
                        onChange={e => setInviteForm(p => ({ ...p, financeScope: e.target.value as FinanceScope }))}
                        disabled={inviteLoading}
                      >
                        {(['NONE', 'DRAWER', 'BRANCH'] as FinanceScope[]).map(s => (
                          <option key={s} value={s}>{FINANCE_SCOPE_LABELS[s]}</option>
                        ))}
                      </select>
                      <span className="auth-hint">
                        A counter needs to balance its cash drawer, which is not the same as
                        knowing the shop’s takings. “Cash to hand over” tells them what should
                        be in the box and nothing about how the salon is doing.
                      </span>
                    </div>

                    <div className="auth-field">
                      <label className="auth-label">Customer records</label>
                      <select
                        className="auth-input auth-select"
                        value={inviteForm.customerScope}
                        onChange={e => setInviteForm(p => ({ ...p, customerScope: e.target.value as CustomerScope }))}
                        disabled={inviteLoading}
                      >
                        {(['NONE', 'SEARCH', 'FULL'] as CustomerScope[]).map(s => (
                          <option key={s} value={s}>{CUSTOMER_SCOPE_LABELS[s]}</option>
                        ))}
                      </select>
                      <span className="auth-hint">
                        Searching for the person at the counter is the job. Being able to page
                        through the whole list with numbers visible is how a client book walks
                        out of the door — so those are separate settings.
                      </span>
                    </div>

                    <div className="auth-field">
                      <span className="auth-hint" style={{ display: 'block', marginTop: 0 }}>
                        You can change both of these later: open this person from the team list
                        and choose <strong>Access &amp; administration</strong>. They take effect
                        the next time the counter loads a screen.
                      </span>
                    </div>
                  </>
                )}

                {isOwner && inviteForm.role !== 'OWNER' && (
                  <div className="auth-field">
                    <label className="auth-label">
                      {inviteForm.role === 'RECEPTIONIST' ? 'Which shop is this counter in?' : 'Assign Branches'}
                    </label>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginTop: '0.25rem' }}>
                      {branches.map(branch => (
                        <label key={branch.id} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.875rem', cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={inviteForm.branchIds.includes(branch.id)}
                            onChange={e => {
                              // A counter is one shop, so ticking a second branch REPLACES the
                              // first rather than adding to it. Same rule as the DB trigger and
                              // the submit guard; expressed here as behaviour instead of an
                              // error, because being told off for doing something the checkbox
                              // let you do is the worse version.
                              if (inviteForm.role === 'RECEPTIONIST') {
                                setInviteForm(p => ({ ...p, branchIds: e.target.checked ? [branch.id] : [] }));
                                return;
                              }
                              if (e.target.checked) setInviteForm(p => ({ ...p, branchIds: [...p.branchIds, branch.id] }));
                              else setInviteForm(p => ({ ...p, branchIds: p.branchIds.filter(id => id !== branch.id) }));
                            }}
                            disabled={inviteLoading}
                            style={{ accentColor: 'var(--accent-primary)', width: '16px', height: '16px' }}
                          />
                          {branch.name}
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                <button type="submit" className="btn btn-primary auth-btn" disabled={inviteLoading || !inviteForm.fullName.trim() || !inviteForm.phone.trim()}>
                  {inviteLoading ? <Loader2 size={20} className="auth-spinner" /> : 'Generate Invite Code'}
                </button>
              </form>
            ) : (
              <div className="invite-success">
                <p className="text-body">
                  Share this code with <strong style={{ color: 'var(--text-primary)' }}>{inviteForm.fullName}</strong>
                </p>
                <div className="invite-code-display">
                  <span className="invite-code-value">{generatedCode}</span>
                  <button className="btn btn-secondary btn-sm" onClick={handleCopyCode}>
                    {copied ? <Check size={16} /> : <Copy size={16} />}
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.375rem' }}>
                  <Clock size={13} style={{ color: 'var(--text-tertiary)' }} />
                  <p className="text-small" style={{ margin: 0 }}>Valid for 1 hour only</p>
                </div>
                <p className="text-small" style={{ margin: 0 }}>
                  They enter this code during sign-up to join as <strong style={{ color: 'var(--text-primary)' }}>{inviteForm.role}</strong>
                </p>
                <button className="btn btn-primary auth-btn" onClick={resetInviteModal} style={{ marginTop: '0.25rem' }}>Done</button>
              </div>
            )}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
