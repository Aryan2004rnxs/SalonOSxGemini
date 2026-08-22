/**
 * Access & administration for one team member. OWNER only.
 *
 * ── WHY THIS IS A PAGE AND NOT PART OF THE PROFILE PANEL ──────────────────────────────────
 * Everything here changes what somebody is ALLOWED to do. Everything on StaffProfilePanel
 * describes what they DID. Those are different jobs and they were sharing a surface: the
 * "Deactivate" button sat in the profile hero, two taps from a card you open to glance at a
 * stylist's revenue — and its only guard was a pair of `window.confirm()` dialogs, which on a
 * salon's shared Android tablet are exactly the prompts people learn to dismiss without
 * reading. Locking a working employee out of the till mid-shift is a bad accident to have one
 * mis-tap away from a performance chart.
 *
 * So the destructive and the privilege-granting controls move behind a deliberate navigation
 * step, and the panel keeps only what it is for. This also gives the administrative controls
 * room to *explain themselves*, which a hero button never had: what a scope actually withholds,
 * what deactivation does and does not stop, and why role is not editable here.
 *
 * ── WHAT ACTUALLY ENFORCES ANY OF THIS ────────────────────────────────────────────────────
 * `set_membership_access()` (migration 043), and nothing on this page. It is SECURITY DEFINER
 * and owner-gated by `is_current_org_owner()`, which reads `memberships` rather than the role
 * claim — so an owner demoted five minutes ago cannot use this screen, whereas a claim-reading
 * gate would have honoured their old grant for up to 48 hours.
 *
 * The route guard in App.tsx and the OWNER check below only stop us rendering a form the
 * server would refuse. That refusal is the security boundary; this is the manners.
 *
 * There is deliberately NO UPDATE policy on `memberships` for any of this to use — an RLS
 * policy cannot restrict WHICH COLUMNS an update touches, so a policy wide enough to let an
 * owner flip `is_active` would equally let them rewrite `role` and `user_id`, i.e. promote
 * anybody to OWNER. Hence one RPC that performs exactly the three permitted edits.
 */
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft, Loader2, Copy, Check, Hash, Phone, Mail, Calendar,
  Building2, AlertCircle, Power, PowerOff, ShieldCheck, IndianRupee,
  Users, Lock,
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import {
  DESK_DEFAULT_CUSTOMER_SCOPE, DESK_DEFAULT_FINANCE_SCOPE,
  type CustomerScope, type FinanceScope,
} from '../lib/capabilities';
// auth.css carries .auth-input / .auth-select / .auth-spinner, which the two scope pickers and
// every spinner here reuse. Imported explicitly rather than relying on StaffPage having pulled
// it in, so this screen's styling does not depend on which other page happens to be mounted.
import './auth/auth.css';
import './staff-access.css';

interface Member {
  id: string;
  user_id: string;
  org_id: string;
  role: string;
  is_active: boolean;
  created_at: string | null;
  finance_scope: FinanceScope | null;
  customer_scope: CustomerScope | null;
  full_name: string;
  phone_number: string | null;
  email: string | null;
}

interface AssignedBranch {
  id: string;
  name: string;
  /** The branch's OWN plan, which is not necessarily the plan of the branch the owner is
   *  standing in while they read this screen. An org can hold a Counter shop and a Full shop. */
  planCode: string | null;
}

/* PostgREST row shapes. Written out rather than reached for with `any`, because these three are
   the only place this screen trusts the wire: every field below is read into `Member` or into a
   branch chip, and a rename in the select string should fail here rather than render "Unknown". */
interface MembershipRow {
  id: string;
  user_id: string;
  org_id: string;
  role: string;
  is_active: boolean;
  created_at: string | null;
  finance_scope: FinanceScope | null;
  customer_scope: CustomerScope | null;
  users: { full_name: string | null; phone_number: string | null; email: string | null } | null;
}

interface BranchRow { id: string; name: string; org_id: string; plan_code: string | null }
interface SbaRow { branch_id: string; branches: BranchRow | null }

/** What `set_membership_access()` returns. Applied to local state so the screen shows what the
 *  database decided, rather than what this component assumed it would decide. */
interface AccessResult {
  success?: boolean;
  membership_id?: string;
  is_active?: boolean;
  role?: string;
  finance_scope?: FinanceScope | null;
  customer_scope?: CustomerScope | null;
}

/**
 * One line per level, written for the person deciding — not the person implementing.
 *
 * The `withholds` line is the one that matters: an owner picking a level wants to know what the
 * counter will NOT be able to do, and that is the half a dropdown label has no room for.
 */
const FINANCE_LEVELS: { value: FinanceScope; title: string; withholds: string }[] = [
  {
    value: 'NONE',
    title: 'No money at all',
    withholds: 'No drawer total is shown. They can still bill and reprint a receipt they just raised.',
  },
  {
    value: 'DRAWER',
    title: 'Cash to hand over, today only',
    withholds:
      'One number at shift end: what should physically be in the box. No yesterday, no card or '
      + 'UPI totals, no revenue.',
  },
  {
    value: 'BRANCH',
    title: 'The whole branch ledger',
    withholds: 'Nothing. Full history and totals for this shop, the same as a manager sees.',
  },
];

const CUSTOMER_LEVELS: { value: CustomerScope; title: string; withholds: string }[] = [
  {
    value: 'NONE',
    title: 'None — bills stay anonymous',
    withholds: 'Customer search is refused outright. Bills are raised without a name attached.',
  },
  {
    value: 'SEARCH',
    title: 'Find one customer, number hidden',
    withholds:
      'They can look up the person at the counter, with the phone number masked to its last 4 '
      + 'digits. They cannot browse or export the list.',
  },
  {
    value: 'FULL',
    title: 'Browse everyone, numbers visible',
    withholds: 'Nothing. The whole client book, with phone numbers in the clear.',
  },
];

function getInitials(name: string) {
  return name.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase();
}

function formatJoined(iso: string | null) {
  if (!iso) return null;
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

export default function StaffAccessPage() {
  const { membershipId } = useParams<{ membershipId: string }>();
  const navigate = useNavigate();
  const { workspace, user } = useAuth();

  const [member, setMember] = useState<Member | null>(null);
  const [branchesAssigned, setBranchesAssigned] = useState<AssignedBranch[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  // Form state for the two scopes, held as the EFFECTIVE value so the select always shows what
  // is really in force. Whether that came from the column or from the role default is tracked
  // separately, on `member`, and rendered as a badge from `storedFinance` / `storedCustomer`.
  const [financeForm, setFinanceForm] = useState<FinanceScope>(DESK_DEFAULT_FINANCE_SCOPE);
  const [customerForm, setCustomerForm] = useState<CustomerScope>(DESK_DEFAULT_CUSTOMER_SCOPE);

  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState('');
  const [savedNote, setSavedNote] = useState('');

  const [confirmingDeactivate, setConfirmingDeactivate] = useState(false);
  const [togglingStatus, setTogglingStatus] = useState(false);
  const [copied, setCopied] = useState<'user' | 'membership' | null>(null);

  const isDesk = member?.role === 'RECEPTIONIST';
  const isSelf = !!member && !!user && member.user_id === user.id;
  // The plan of the shop THIS SEAT is pinned to — not workspace.planCode, which is whatever
  // branch the owner happens to be standing in. An org can hold both kinds of shop.
  const deskBranchIsCounter =
    isDesk && branchesAssigned.some(b => b.planCode === 'BILLING_ONLY');

  /**
   * Load the member and their branch assignments.
   *
   * Every setState happens AFTER an await and behind a `cancelled` check. That shape is on
   * purpose twice over: it keeps the effect body free of synchronous state writes (which
   * cascade renders), and it means navigating away mid-fetch cannot write to an unmounted
   * component — easy to hit here, because this screen is one back-tap from the list.
   */
  useEffect(() => {
    const orgId = workspace?.orgId;
    if (!membershipId || !orgId) return;

    let cancelled = false;

    (async () => {
      const { data, error } = await supabase
        .from('memberships')
        .select('id, user_id, org_id, role, is_active, created_at, finance_scope, customer_scope, users(full_name, phone_number, email)')
        .eq('id', membershipId)
        .maybeSingle();

      if (cancelled) return;
      if (error) { setLoadError(error.message); setLoading(false); return; }
      if (!data)  { setLoadError('That team member could not be found in this salon.'); setLoading(false); return; }

      const row = data as unknown as MembershipRow;
      // Belt and braces over RLS: `Role Based Membership Viewing` already scopes an owner to
      // their own org, but this screen writes privileges, so it re-checks rather than trusting
      // a policy read to have been the right one.
      if (row.org_id !== orgId) {
        setLoadError('That team member belongs to a different salon.');
        setLoading(false);
        return;
      }

      const m: Member = {
        id: row.id,
        user_id: row.user_id,
        org_id: row.org_id,
        role: row.role,
        is_active: row.is_active,
        created_at: row.created_at ?? null,
        finance_scope: row.finance_scope ?? null,
        customer_scope: row.customer_scope ?? null,
        full_name: row.users?.full_name ?? 'Unknown',
        phone_number: row.users?.phone_number ?? null,
        email: row.users?.email ?? null,
      };

      /**
       * Which shops this person may stand at.
       *
       * Not decoration. Migration 041 made `set_user_context` require a
       * `staff_branch_assignments` row for every role except OWNER, so an empty list here IS
       * the explanation for "ACCESS DENIED: You are not assigned to work at this branch" — a
       * message that otherwise sends an owner hunting through settings. Read-only: assignments
       * are created at invite redemption and there is no RPC to edit them yet.
       */
      const { data: sba } = await supabase
        .from('staff_branch_assignments')
        .select('branch_id, branches(id, name, org_id, plan_code)')
        .eq('user_id', m.user_id);

      if (cancelled) return;

      // Filtered to this org rather than trusted: the SELECT policy on
      // staff_branch_assignments grants an OWNER every row in the table with no org predicate
      // of its own, so the join could hand back another salon's branch.
      const assigned = ((sba ?? []) as unknown as SbaRow[])
        .map(r => r.branches)
        .filter((b): b is BranchRow => !!b && b.org_id === orgId)
        .map(b => ({ id: b.id, name: b.name, planCode: b.plan_code ?? null }));

      setMember(m);
      setFinanceForm(m.finance_scope ?? DESK_DEFAULT_FINANCE_SCOPE);
      setCustomerForm(m.customer_scope ?? DESK_DEFAULT_CUSTOMER_SCOPE);
      setBranchesAssigned(assigned);
      setLoading(false);
    })();

    return () => { cancelled = true; };
  }, [membershipId, workspace?.orgId]);

  const storedFinance  = member?.finance_scope ?? null;
  const storedCustomer = member?.customer_scope ?? null;

  // Dirty is measured against the STORED value resolved through the default, so opening the
  // page and pressing Save cannot silently convert "use the role default" (NULL) into an
  // explicit value that happens to match it today.
  const dirty =
    financeForm !== (storedFinance ?? DESK_DEFAULT_FINANCE_SCOPE) ||
    customerForm !== (storedCustomer ?? DESK_DEFAULT_CUSTOMER_SCOPE);
  const anythingExplicit = storedFinance !== null || storedCustomer !== null;

  function applyRpcResult(payload: AccessResult | null) {
    setMember(prev => prev && ({
      ...prev,
      is_active:      payload?.is_active ?? prev.is_active,
      finance_scope:  payload?.finance_scope ?? null,
      customer_scope: payload?.customer_scope ?? null,
    }));
    setFinanceForm(payload?.finance_scope ?? DESK_DEFAULT_FINANCE_SCOPE);
    setCustomerForm(payload?.customer_scope ?? DESK_DEFAULT_CUSTOMER_SCOPE);
  }

  async function saveScopes() {
    if (!member) return;
    setSaving(true);
    setActionError('');
    setSavedNote('');

    // p_is_active is omitted, not passed as null — the RPC leaves it alone either way, but not
    // sending it keeps this call unable to change somebody's employment as a side effect.
    const { data, error } = await supabase.rpc('set_membership_access', {
      p_membership_id: member.id,
      p_finance_scope: financeForm,
      p_customer_scope: customerForm,
    });

    if (error) setActionError(error.message);
    else { applyRpcResult(data as AccessResult); setSavedNote('Saved. The counter picks this up on its next screen load.'); }
    setSaving(false);
  }

  async function resetScopes() {
    if (!member) return;
    setSaving(true);
    setActionError('');
    setSavedNote('');

    const { data, error } = await supabase.rpc('set_membership_access', {
      p_membership_id: member.id,
      p_clear_scopes: true,
    });

    if (error) setActionError(error.message);
    else { applyRpcResult(data as AccessResult); setSavedNote('Both settings are back to the role defaults.'); }
    setSaving(false);
  }

  async function toggleStatus() {
    if (!member) return;
    setTogglingStatus(true);
    setActionError('');
    setSavedNote('');

    const { data, error } = await supabase.rpc('set_membership_access', {
      p_membership_id: member.id,
      p_is_active: !member.is_active,
    });

    // Surfaced, never swallowed. Every refusal this RPC raises is one a person needs to read —
    // "this is the salon's only active owner", "you cannot deactivate your own account" — and
    // the old code's silent success is exactly what hid a year of no-op deactivations.
    if (error) setActionError(error.message);
    else {
      const result = data as AccessResult;
      applyRpcResult(result);
      setSavedNote(result?.is_active ? `${member.full_name} can sign in again.` : `${member.full_name} can no longer sign in.`);
      setConfirmingDeactivate(false);
    }
    setTogglingStatus(false);
  }

  function copy(value: string, which: 'user' | 'membership') {
    navigator.clipboard.writeText(value);
    setCopied(which);
    setTimeout(() => setCopied(null), 2000);
  }

  /** Back to the team list rather than to wherever history happens to point. */
  function goBack() {
    navigate('/', { state: { tab: 'staff' } });
  }

  if (loading) {
    return (
      <div className="sa-page">
        <button className="sa-back" onClick={goBack}><ArrowLeft size={16} /> Team</button>
        <div className="sa-loading"><Loader2 size={22} className="auth-spinner" /><span>Loading…</span></div>
      </div>
    );
  }

  if (loadError || !member) {
    return (
      <div className="sa-page">
        <button className="sa-back" onClick={goBack}><ArrowLeft size={16} /> Team</button>
        <div className="sa-alert sa-alert-error">
          <AlertCircle size={16} />
          <span>{loadError || 'That team member could not be loaded.'}</span>
        </div>
      </div>
    );
  }

  const joined = formatJoined(member.created_at);

  return (
    <div className="sa-page animate-slide-up">
      <button className="sa-back" onClick={goBack}><ArrowLeft size={16} /> Team</button>

      <header className="sa-header">
        <h2 className="h2">Access &amp; administration</h2>
        <p className="text-body sa-header-sub">
          What {member.full_name.split(' ')[0]} is allowed to do. Their performance figures live on
          the team list.
        </p>
      </header>

      {/* ── Who this is ─────────────────────────────────────────────────────────────── */}
      <section className="sa-card">
        <div className="sa-identity">
          <div className="sa-avatar">{getInitials(member.full_name)}</div>
          <div className="sa-identity-info">
            <div className="sa-identity-name">
              {member.full_name}
              {!member.is_active && <span className="sa-pill sa-pill-muted">Inactive</span>}
              {isSelf && <span className="sa-pill sa-pill-accent">You</span>}
            </div>
            <div className="sa-identity-role">{member.role}</div>
            <div className="sa-identity-meta">
              {member.phone_number && <span><Phone size={11} /> +91 {member.phone_number}</span>}
              {member.email && <span><Mail size={11} /> {member.email}</span>}
              {joined && <span><Calendar size={11} /> Joined {joined}</span>}
            </div>
          </div>
        </div>

        {/* Moved off the profile panel: an identifier you paste into a support conversation is
            not something anybody needs while glancing at a stylist's revenue. */}
        <div className="sa-id-row">
          <button className="sa-id-chip" onClick={() => copy(member.user_id, 'user')} title="Copy full user ID">
            <Hash size={9} />user {member.user_id.slice(0, 8).toUpperCase()}
            {copied === 'user' ? <Check size={9} /> : <Copy size={9} />}
          </button>
          <button className="sa-id-chip" onClick={() => copy(member.id, 'membership')} title="Copy full membership ID">
            <Hash size={9} />seat {member.id.slice(0, 8).toUpperCase()}
            {copied === 'membership' ? <Check size={9} /> : <Copy size={9} />}
          </button>
        </div>
      </section>

      {(actionError || savedNote) && (
        <div className={`sa-alert ${actionError ? 'sa-alert-error' : 'sa-alert-ok'}`}>
          {actionError ? <AlertCircle size={16} /> : <Check size={16} />}
          <span>{actionError || savedNote}</span>
        </div>
      )}

      {/* ── Front desk access — the whole reason this screen exists ──────────────────── */}
      {isDesk ? (
        <section className="sa-card">
          <div className="sa-card-head">
            <ShieldCheck size={15} />
            <h3 className="sa-card-title">Front desk access</h3>
          </div>
          <p className="sa-card-intro">
            A shared counter is a device, not a person, so what it can reach is decided per seat
            rather than by the role. Both settings are read from the database on every request —
            turning one down takes effect on the counter&rsquo;s next screen load, not when its
            login eventually expires.
          </p>

          <div className="sa-field">
            <div className="sa-field-head">
              <label className="sa-label"><IndianRupee size={12} /> Money this counter can see</label>
              {storedFinance === null
                ? <span className="sa-pill sa-pill-muted">Role default</span>
                : <span className="sa-pill sa-pill-accent">Set for this seat</span>}
            </div>
            <select
              className="auth-input auth-select"
              value={financeForm}
              disabled={saving}
              onChange={e => { setFinanceForm(e.target.value as FinanceScope); setSavedNote(''); }}
            >
              {FINANCE_LEVELS.map(l => <option key={l.value} value={l.value}>{l.title}</option>)}
            </select>
            <p className="sa-field-hint">
              {FINANCE_LEVELS.find(l => l.value === financeForm)?.withholds}
            </p>
          </div>

          <div className="sa-field">
            <div className="sa-field-head">
              <label className="sa-label"><Users size={12} /> Customer records</label>
              {storedCustomer === null
                ? <span className="sa-pill sa-pill-muted">Role default</span>
                : <span className="sa-pill sa-pill-accent">Set for this seat</span>}
            </div>
            <select
              className="auth-input auth-select"
              value={customerForm}
              disabled={saving}
              onChange={e => { setCustomerForm(e.target.value as CustomerScope); setSavedNote(''); }}
            >
              {CUSTOMER_LEVELS.map(l => <option key={l.value} value={l.value}>{l.title}</option>)}
            </select>
            <p className="sa-field-hint">
              {CUSTOMER_LEVELS.find(l => l.value === customerForm)?.withholds}
            </p>

            {/* Counter branches need this spelled out, and 043's own instruction to HIDE the
                control here is now stale rather than wrong-headed.

                What it was protecting against is real: `Plan_Gate_Billing_Only` is RESTRICTIVE
                on `customers`, so on a Counter shop the "browse the list" grant
                (Desk_Reads_Customers_When_Granted) is ANDed away to nothing whatever the scope
                says. But 044 then put the phone MASKING inside search_salon_customers, which is
                SECURITY DEFINER and never reads current_plan_code() — so it bypasses the plan
                gate exactly as 027 documented for upsert_walkin_customer, and FULL still
                unmasks numbers in search results on a Counter shop.

                So the setting is NOT inert here, and hiding it would tell an owner they had no
                decision to make when they do. Say what actually differs instead. */}
            {deskBranchIsCounter && (
              <div className="sa-note">
                <AlertCircle size={13} />
                <span>
                  This counter is on the <strong>Counter plan</strong>, which has no customer
                  list to browse — so &ldquo;Browse everyone&rdquo; grants no more browsing than
                  &ldquo;Find one customer&rdquo; does. It still does one thing:{' '}
                  <strong>it shows the full phone number</strong> instead of the last 4 digits
                  when they look somebody up. &ldquo;None&rdquo; still switches customer lookup
                  off entirely.
                </span>
              </div>
            )}
          </div>

          {/* Stated because it is surprising, and an owner choosing "No money at all" as a
              security control deserves to know it is not one. Both levels stop the desk at the
              start of today; the difference is whether a total is DISPLAYED. Deliberate — a
              counter must be able to reprint a receipt it raised twenty minutes ago either way. */}
          {financeForm === 'NONE' && (
            <div className="sa-note">
              <AlertCircle size={13} />
              <span>
                Worth knowing: &ldquo;No money at all&rdquo; and &ldquo;Cash to hand over&rdquo;
                both let the counter see the bills it raised today — that is what makes reprinting
                a receipt possible. The difference is that no total is shown. If you need a
                counter that cannot see today&rsquo;s bills at all, that is a change we would have
                to build.
              </span>
            </div>
          )}

          <div className="sa-actions">
            <button className="btn btn-primary btn-sm" onClick={saveScopes} disabled={saving || !dirty}>
              {saving ? <Loader2 size={14} className="auth-spinner" /> : null}
              {dirty ? 'Save changes' : 'Saved'}
            </button>
            <button
              className="btn btn-secondary btn-sm"
              onClick={resetScopes}
              disabled={saving || !anythingExplicit}
              title={anythingExplicit ? undefined : 'Both settings are already the role defaults'}
            >
              Reset to defaults
            </button>
          </div>
        </section>
      ) : (
        <section className="sa-card sa-card-quiet">
          <div className="sa-card-head">
            <ShieldCheck size={15} />
            <h3 className="sa-card-title">Front desk access</h3>
          </div>
          <p className="sa-card-intro sa-card-intro-last">
            These settings only apply to a shared counter seat. {member.full_name.split(' ')[0]} is
            a {member.role.toLowerCase()}, so their access comes from their role. Trying to set
            them anyway is refused by the database rather than quietly ignored, so nobody can
            believe they have restricted somebody when they have not.
          </p>
        </section>
      )}

      {/* ── Branch assignments ──────────────────────────────────────────────────────── */}
      <section className="sa-card">
        <div className="sa-card-head">
          <Building2 size={15} />
          <h3 className="sa-card-title">Where they can work</h3>
        </div>
        {member.role === 'OWNER' ? (
          <p className="sa-card-intro sa-card-intro-last">
            An owner may stand at any active shop in the salon, so they hold no branch
            assignments.
          </p>
        ) : branchesAssigned.length === 0 ? (
          <div className="sa-note sa-note-warn">
            <AlertCircle size={13} />
            <span>
              No shop assigned. {member.full_name.split(' ')[0]} will be refused with
              &ldquo;you are not assigned to work at this branch&rdquo; when they try to open one.
              Assignments are created when an invite is redeemed — re-inviting them to the right
              shop is currently the way to fix this.
            </span>
          </div>
        ) : (
          <>
            <div className="sa-branch-list">
              {branchesAssigned.map(b => (
                <span key={b.id} className="sa-branch-chip"><Building2 size={11} />{b.name}</span>
              ))}
            </div>
            <p className="sa-field-hint sa-field-hint-block">
              {isDesk
                ? 'A counter seat is pinned to exactly one shop, and the database refuses a desk invite that names more than one.'
                : 'They can sign in to any shop on this list and no others.'}
            </p>
          </>
        )}
      </section>

      {/* ── Role, and why it is not a control ───────────────────────────────────────── */}
      <section className="sa-card sa-card-quiet">
        <div className="sa-card-head">
          <Lock size={15} />
          <h3 className="sa-card-title">Role — {member.role}</h3>
        </div>
        <p className="sa-card-intro sa-card-intro-last">
          Role cannot be changed here, on purpose. The one function this screen is allowed to
          call can edit employment status and the two counter settings and nothing else — it
          cannot rewrite a role, which is what stops this screen from being a way to make
          somebody an owner. Changing a role means inviting them again at the new one.
        </p>
      </section>

      {/* ── Employment status. Last, and deliberately styled apart. ──────────────────── */}
      <section className={`sa-card sa-danger ${member.is_active ? '' : 'sa-danger-inactive'}`}>
        <div className="sa-card-head">
          {member.is_active ? <PowerOff size={15} /> : <Power size={15} />}
          <h3 className="sa-card-title">Employment status</h3>
        </div>

        <p className="sa-card-intro">
          {member.is_active
            ? `${member.full_name} is active and can sign in.`
            : `${member.full_name} is inactive and cannot sign in.`}
        </p>

        {isSelf ? (
          <div className="sa-note">
            <AlertCircle size={13} />
            <span>
              This is your own account. You cannot deactivate yourself — you would be locked out
              of your own salon, and the database refuses it.
            </span>
          </div>
        ) : !member.is_active ? (
          <div className="sa-actions">
            <button className="btn btn-primary btn-sm" onClick={toggleStatus} disabled={togglingStatus}>
              {togglingStatus ? <Loader2 size={14} className="auth-spinner" /> : <Power size={14} />}
              Let them sign in again
            </button>
          </div>
        ) : !confirmingDeactivate ? (
          <div className="sa-actions">
            <button className="btn btn-danger btn-sm" onClick={() => setConfirmingDeactivate(true)}>
              <PowerOff size={14} /> Deactivate this account
            </button>
          </div>
        ) : (
          /* An inline, readable confirmation rather than two stacked `window.confirm()` boxes.
             The old pair could be dismissed blind on a tablet, and neither said what actually
             happens — including the part an owner dismissing an employee most needs to know,
             which is the token window at the end. */
          <div className="sa-confirm">
            <p className="sa-confirm-title">Deactivate {member.full_name}?</p>
            <ul className="sa-confirm-list">
              <li>They will be refused the next time they sign in or open a shop.</li>
              <li>
                A device already signed in may keep working until its login refreshes — up to
                48 hours. For an immediate removal, take the device off them as well.
              </li>
              {isDesk && <li>This counter&rsquo;s drawer and customer access stop on its very next request.</li>}
              <li>Nothing is deleted. Their past bills, commission and history stay exactly as they are.</li>
              <li>You can undo this at any time by activating them again.</li>
            </ul>
            <div className="sa-actions">
              <button className="btn btn-danger btn-sm" onClick={toggleStatus} disabled={togglingStatus}>
                {togglingStatus ? <Loader2 size={14} className="auth-spinner" /> : <PowerOff size={14} />}
                Yes, deactivate
              </button>
              <button className="btn btn-secondary btn-sm" onClick={() => setConfirmingDeactivate(false)} disabled={togglingStatus}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
