import { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { MapPin, Plus, Check, Loader2, X, Building2, RefreshCw } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { DetailScreen, Row, SkeletonRows, Empty } from './primitives';

interface Branch {
  id: string;
  name: string;
  is_active: boolean;
}

interface Membership {
  org_id: string;
  org_name: string;
  role: string;
}

/** Shape of the `memberships` + embedded `organizations(name)` select below. */
interface MembershipRow {
  org_id: string;
  role: string;
  organizations: { name: string } | null;
}

/**
 * Branches — switch which branch you're working in, and (owners) add another.
 *
 * Visibility rules are unchanged: an OWNER sees every active branch in the org, everyone
 * else only sees branches they're assigned to via staff_branch_assignments.
 *
 * The old screen also had a separate "Switch Organization / Salon" row that opened a
 * modal, which was confusing next to the branch list — two switchers, no clear
 * difference. Salons are now only shown when you actually belong to more than one.
 */
export default function BranchesScreen({ onBack }: { onBack: () => void }) {
  const { workspace, user, selectWorkspace } = useAuth();
  const [branches, setBranches] = useState<Branch[]>([]);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState<string | null>(null);

  const [salons, setSalons] = useState<Membership[]>([]);

  const [addOpen, setAddOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState('');

  const orgId = workspace?.orgId;
  const role = workspace?.role;
  const userId = user?.id;
  const isOwner = role === 'OWNER';

  const fetchBranches = useCallback(async () => {
    if (!orgId || !userId) { setLoading(false); return; }
    setLoading(true);
    try {
      if (role === 'OWNER') {
        const { data } = await supabase
          .from('branches')
          .select('id, name, is_active')
          .eq('org_id', orgId)
          .eq('is_active', true)
          .order('created_at');
        setBranches(data ?? []);
      } else {
        const { data: assignments } = await supabase
          .from('staff_branch_assignments')
          .select('branch_id')
          .eq('user_id', userId);

        const ids = (assignments ?? []).map((a) => a.branch_id);
        if (ids.length === 0) { setBranches([]); return; }

        const { data } = await supabase
          .from('branches')
          .select('id, name, is_active')
          .eq('org_id', orgId)
          .eq('is_active', true)
          .in('id', ids)
          .order('created_at');
        setBranches(data ?? []);
      }
    } finally {
      setLoading(false);
    }
  }, [orgId, role, userId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchBranches();
  }, [fetchBranches]);

  // Only surfaced if there's more than one — a single-salon owner never sees a switcher
  // for something they can't switch.
  useEffect(() => {
    let cancelled = false;
    async function loadSalons() {
      if (!userId) return;
      const { data } = await supabase
        .from('memberships')
        .select('org_id, role, organizations(name)')
        .eq('user_id', userId)
        .eq('is_active', true);
      if (cancelled) return;
      // The embedded `organizations(name)` comes back as an object here (many-to-one),
      // which the generated types widen to object-or-array — narrow it explicitly.
      const rows = (data ?? []) as unknown as MembershipRow[];
      setSalons(
        rows.map((m) => ({
          org_id: m.org_id,
          org_name: m.organizations?.name ?? 'Unknown',
          role: m.role,
        }))
      );
    }
    loadSalons();
    return () => { cancelled = true; };
  }, [userId]);

  async function handleSwitchBranch(branchId: string) {
    if (!workspace?.orgId || branchId === workspace.branchId) return;
    setSwitching(branchId);
    await selectWorkspace(workspace.orgId, branchId);
    setSwitching(null);
  }

  async function handleSwitchSalon(orgId: string) {
    if (orgId === workspace?.orgId) return;
    setSwitching(orgId);
    await selectWorkspace(orgId);
    setSwitching(null);
  }

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    const name = newName.trim();
    if (!name) { setAddError('Enter a name for this branch'); return; }
    if (name.length < 2 || name.length > 100) { setAddError('Use between 2 and 100 characters'); return; }

    setAdding(true);
    setAddError('');
    const { error } = await supabase
      .from('branches')
      .insert({ org_id: workspace!.orgId, name, is_active: true });
    setAdding(false);

    if (error) { setAddError(error.message); return; }
    setAddOpen(false);
    setNewName('');
    fetchBranches();
  }

  return (
    <>
      <DetailScreen
        title="Branches"
        onBack={onBack}
        intro="Everything in Hivance — bills, staff, bookings — belongs to the branch you’re working in. Tap another branch to switch."
      >
        <div className="set-group">
          <div className="set-list">
            {loading ? (
              <SkeletonRows count={2} />
            ) : branches.length === 0 ? (
              <Empty
                title="No branches yet"
                text="Ask your salon owner to add you to a branch."
              />
            ) : (
              branches.map((b) => {
                const active = b.id === workspace?.branchId;
                return (
                  <Row
                    key={b.id}
                    icon={<MapPin size={19} />}
                    label={b.name}
                    onClick={active ? undefined : () => handleSwitchBranch(b.id)}
                    disabled={switching !== null}
                    trailing={
                      switching === b.id ? (
                        <Loader2 size={18} className="auth-spinner" />
                      ) : active ? (
                        <Check size={19} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />
                      ) : undefined
                    }
                    value={active ? 'Working here' : undefined}
                  />
                );
              })
            )}
          </div>
        </div>

        {isOwner && (
          <div className="set-action">
            <button type="button" className="btn btn-secondary" onClick={() => setAddOpen(true)}>
              <Plus size={18} /> Add a branch
            </button>
          </div>
        )}

        {salons.length > 1 && (
          <div className="set-group">
            <div className="set-group-label">Your salons</div>
            <div className="set-list">
              {salons.map((s) => {
                const active = s.org_id === workspace?.orgId;
                return (
                  <Row
                    key={s.org_id}
                    icon={<Building2 size={19} />}
                    label={s.org_name}
                    hint={s.role.toLowerCase()}
                    onClick={active ? undefined : () => handleSwitchSalon(s.org_id)}
                    disabled={switching !== null}
                    trailing={
                      switching === s.org_id ? (
                        <Loader2 size={18} className="auth-spinner" />
                      ) : active ? (
                        <Check size={19} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />
                      ) : (
                        <RefreshCw size={17} className="set-row-chevron" />
                      )
                    }
                  />
                );
              })}
            </div>
          </div>
        )}
      </DetailScreen>

      {addOpen && createPortal(
        <div
          className="modal-overlay animate-fade-in"
          onClick={(e) => { if (e.target === e.currentTarget) setAddOpen(false); }}
        >
          <div className="modal-content animate-slide-up">
            <div className="modal-header">
              <h3 className="h3">Add a branch</h3>
              <button className="modal-close" onClick={() => setAddOpen(false)} aria-label="Close">
                <X size={20} />
              </button>
            </div>
            <div className="modal-context">
              Adding to <strong>{workspace?.orgName}</strong>
            </div>
            <form className="modal-form" onSubmit={handleAdd} noValidate>
              {addError && <div className="auth-error"><span>{addError}</span></div>}
              <div className="auth-field">
                <label className="auth-label" htmlFor="branch-name">Branch name</label>
                <input
                  id="branch-name"
                  type="text"
                  className="auth-input"
                  placeholder="Kothrud"
                  value={newName}
                  onChange={(e) => { setNewName(e.target.value); setAddError(''); }}
                  autoFocus
                  disabled={adding}
                  maxLength={100}
                />
                <span className="auth-hint">Most owners name it after the area it’s in</span>
              </div>
              <button
                type="submit"
                className="btn btn-primary auth-btn"
                disabled={adding || !newName.trim()}
              >
                {adding ? <Loader2 size={20} className="auth-spinner" /> : 'Add branch'}
              </button>
            </form>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
