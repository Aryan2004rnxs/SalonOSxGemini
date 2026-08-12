import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Building2, Check, MapPin, Store, X, Loader2 } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';

interface BranchOption {
  id: string;
  name: string;
}

interface OrgOption {
  org_id: string;
  org_name: string;
  role: string;
}

/** PostgREST widens a many-to-one embed to object-or-array; narrowed explicitly. */
interface MembershipRow {
  org_id: string;
  role: string;
  organizations: { name: string } | null;
}

/**
 * Branch and salon switching, for the Counter shell.
 *
 * ── WHY THE COUNTER SHELL HAD NEITHER ─────────────────────────────────────────────────────
 *
 * Switching has always existed — AuthContext.selectWorkspace(orgId, branchId) — but the only
 * door to it is BranchesScreen, which lives under Settings in the FULL shell. PureMoreScreen
 * deliberately omits a "Branches" row ("a second shop is a plan decision"), and that reasoning
 * conflated two things: CREATING a branch, which really is a plan decision, and MOVING to one
 * you already belong to, which is not. So a stylist assigned to two branches, or an owner with
 * a Counter shop and a Full shop, could sign in and then had no way to reach the other one
 * without signing out. That is the bug.
 *
 * This is therefore a switcher and not a manager: no create, no rename, no deactivate. Those
 * stay in BranchesScreen where the plan conversation belongs.
 *
 * ── WHY IT CAN CHANGE THE WHOLE SHELL ─────────────────────────────────────────────────────
 *
 * plan_code is per-BRANCH (migration 027), so one org can hold a Counter branch and a Full
 * branch. selectWorkspace re-reads it, which means switching can swap the shell out from under
 * this component.
 *
 * ── WHY IT NO LONGER CLOSES BEFORE IT SWITCHES ────────────────────────────────────────────
 *
 * It used to call onClose() and THEN await, to avoid setting state after the shell swap
 * unmounted it. That is what made tapping another salon look like a dead button: the sheet
 * vanished, selectWorkspace's `{ error }` was dropped on the floor, and whether the switch
 * had worked, been refused ("you are not assigned to work at this branch"), or been rate-
 * limited by the token mint was completely invisible. A control that dismisses itself on
 * failure is indistinguishable from one that does nothing.
 *
 * So it now awaits first and closes only on success. The unmount concern it was avoiding is
 * not real: a setState on an unmounted component has been a silent no-op since React 18, and
 * the failure path — the only one that sets state after the await — cannot have unmounted
 * anything, because nothing changed.
 */
/**
 * Postgres raises its refusals with a shouted prefix — 'ACCESS DENIED: You are not assigned to
 * work at this branch.' The sentence after the colon is already written for a person; the prefix
 * is for a log. Kept as a display-only transform so the messages themselves stay in the database
 * next to the rules that raise them.
 */
function humanise(message: string): string {
  const stripped = message.replace(/^(ACCESS DENIED|INVALID REQUEST)\s*:\s*/i, '').trim();
  if (!stripped) return 'Could not switch. Try again.';
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

interface Props {
  onClose: () => void;
  /** Where to send someone who has nowhere to switch — the hub holding "Join another salon". */
  onGoToSettings?: () => void;
}

export default function WorkspaceSwitcher({ onClose, onGoToSettings }: Props) {
  const { workspace, user, selectWorkspace } = useAuth();
  const [branches, setBranches] = useState<BranchOption[]>([]);
  const [orgs, setOrgs] = useState<OrgOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');

  const orgId = workspace?.orgId;
  const role = workspace?.role;
  const userId = user?.id;

  useEffect(() => {
    let cancelled = false;

    async function load() {
      if (!orgId || !userId) { setLoading(false); return; }

      // Same shape as BranchesScreen: an owner may stand at any active branch of their org;
      // everyone else only at the ones they are assigned to (migration 023 opened that read).
      const branchQuery = async (): Promise<BranchOption[]> => {
        if (role === 'OWNER') {
          const { data } = await supabase
            .from('branches')
            .select('id, name')
            .eq('org_id', orgId)
            .eq('is_active', true)
            .order('created_at');
          return data ?? [];
        }
        const { data: assignments } = await supabase
          .from('staff_branch_assignments')
          .select('branch_id')
          .eq('user_id', userId);
        const ids = (assignments ?? []).map((a) => a.branch_id);
        if (ids.length === 0) return [];
        const { data } = await supabase
          .from('branches')
          .select('id, name')
          .eq('org_id', orgId)
          .eq('is_active', true)
          .in('id', ids)
          .order('created_at');
        return data ?? [];
      };

      const orgQuery = async (): Promise<OrgOption[]> => {
        const { data } = await supabase
          .from('memberships')
          .select('org_id, role, organizations(name)')
          .eq('user_id', userId)
          .eq('is_active', true);
        return ((data ?? []) as unknown as MembershipRow[]).map((m) => ({
          org_id: m.org_id,
          org_name: m.organizations?.name ?? 'Unknown salon',
          role: m.role,
        }));
      };

      const [b, o] = await Promise.all([branchQuery(), orgQuery()]);
      if (cancelled) return;
      setBranches(b);
      setOrgs(o);
      setLoading(false);
    }

    load();
    return () => { cancelled = true; };
  }, [orgId, role, userId]);

  const switchTo = useCallback(
    async (nextOrgId: string, nextBranchId?: string) => {
      if (busy) return;
      setBusy(nextBranchId ?? nextOrgId);
      setError('');
      const { error: switchError } = await selectWorkspace(nextOrgId, nextBranchId);
      if (switchError) {
        setError(humanise(switchError));
        setBusy(null);
        return;
      }
      onClose();
    },
    [busy, onClose, selectWorkspace]
  );

  const otherOrgs = orgs.filter((o) => o.org_id !== orgId);

  return createPortal(
    <div className="bottom-sheet-overlay" style={{ zIndex: 9999 }} onClick={onClose}>
      <div
        className="bottom-sheet-content ws-switcher"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Switch branch or salon"
      >
        <div className="sheet-handle" />

        <div className="ws-switcher-head">
          <h3 className="ws-switcher-title">Switch</h3>
          <button type="button" className="ws-switcher-close" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        {loading ? (
          <div className="ws-switcher-loading">
            <Loader2 size={18} className="ws-spin" /> Loading…
          </div>
        ) : (
          <>
            {/* Above the list, not inside a row: the reason a switch failed is about the move,
                and it has to survive the row's busy state resetting. role="alert" so it is
                announced — nothing else on screen changes when a switch is refused. */}
            {error && (
              <div className="ws-switcher-error" role="alert">
                <AlertCircle size={16} />
                <span>{error}</span>
              </div>
            )}

            {/* Shown even when there is only ONE branch, which is the common case and used to
                render nothing at all. A list of one, ticked, answers "which till am I on?" —
                a question people ask at a shared counter — and makes the single-branch state
                legible instead of blank. */}
            {branches.length > 0 && (
              <div className="ws-switcher-group">
                <span className="ws-switcher-label">
                  {branches.length > 1 ? `Branch of ${workspace?.orgName}` : workspace?.orgName}
                </span>
                {branches.map((b) => {
                  const current = b.id === workspace?.branchId;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      className={`ws-switcher-row ${current ? 'current' : ''}`}
                      onClick={() => !current && switchTo(orgId!, b.id)}
                      disabled={current || busy !== null}
                    >
                      <MapPin size={17} />
                      <span className="ws-switcher-name">{b.name || 'Main branch'}</span>
                      {current ? <Check size={16} className="ws-switcher-tick" /> : null}
                      {busy === b.id ? <Loader2 size={15} className="ws-spin" /> : null}
                    </button>
                  );
                })}
              </div>
            )}

            {otherOrgs.length > 0 && (
              <div className="ws-switcher-group">
                <span className="ws-switcher-label">Another salon</span>
                {/* Leaving the business, not moving within it — hence its own section and its
                    own notice, rather than one flat list of interchangeable rows. */}
                <p className="ws-switcher-note">
                  This closes {workspace?.orgName} and opens the other salon's books.
                </p>
                {otherOrgs.map((o) => (
                  <button
                    key={o.org_id}
                    type="button"
                    className="ws-switcher-row"
                    onClick={() => switchTo(o.org_id)}
                    disabled={busy !== null}
                  >
                    <Store size={17} />
                    <span className="ws-switcher-name">{o.org_name}</span>
                    <span className="set-pill set-pill-role">{o.role}</span>
                    {busy === o.org_id ? <Loader2 size={15} className="ws-spin" /> : null}
                  </button>
                ))}
              </div>
            )}

            {/* The dead end, made honest AND useful. Saying "nothing to switch to" and stopping
                is what made this look broken; the one real next step is an invite to another
                salon, and that screen already exists in the hub. */}
            {branches.length <= 1 && otherOrgs.length === 0 && (
              <div className="ws-switcher-empty">
                <Building2 size={28} />
                <p>
                  This is your only branch, and you are not a member of another salon — so there
                  is nowhere else to switch to yet.
                </p>
                {onGoToSettings && (
                  <button type="button" className="btn btn-secondary" onClick={onGoToSettings}>
                    Join another salon
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>,
    document.body
  );
}
