import { createContext, useContext, useEffect, useState, useCallback } from 'react';
import type { ReactNode } from 'react';
import type { User, Session } from '@supabase/supabase-js';
import { supabase } from '../lib/supabase';
import { logout as firebaseLogout, initTokenRefresh, refreshSupabaseToken } from '../lib/phoneAuth';
import type { PlanCode, FinanceScope, CustomerScope } from '../lib/capabilities';

type WorkspaceState =
  | 'loading'
  | 'no_session'
  | 'resolving'
  | 'needs_name'
  | 'no_membership'
  | 'select_workspace'
  | 'ready';

export interface Membership {
  id: string;
  org_id: string;
  role: string;
  is_active: boolean;
  org_name: string;
}

export interface WorkspaceInfo {
  orgId: string;
  branchId: string | null;
  role: string;
  salonType: string;
  orgName: string;
  branchName: string;
  workflowMode: 'BILLING_FIRST' | 'CUSTOMER_FIRST';
  enableWallets: boolean;
  enableWhatsapp: boolean;
  /**
   * Billing entitlement (migration 027). Decides which shell renders, and overrides
   * workflowMode: a BILLING_ONLY branch gets the Counter shell whatever its stored
   * workflow_mode says. Advisory only — the server gates the data. See lib/capabilities.ts.
   */
  planCode: PlanCode;
  /**
   * Front-desk seat grants (migration 043), read from the caller's `memberships` row.
   * `null` for every role other than RECEPTIONIST.
   *
   * Read from the TABLE and not from a JWT claim, deliberately, matching what
   * `current_finance_scope()` does server-side. Tokens live 48 hours here, so a claim would
   * keep a revoked grant rendering for two days after an owner turned it off — the same
   * staleness that made migration 037 introduce `is_current_org_owner()`. One extra parallel
   * query per resolve is a cheap price for the screen and the server agreeing.
   *
   * Advisory only, as ever: the horizon policies in 043 and the scalar inside
   * `get_my_bill_feed` in 044 are what actually withhold the rows.
   */
  financeScope: FinanceScope | null;
  customerScope: CustomerScope | null;
}

interface AuthState {
  user: User | null;
  session: Session | null;
  workspaceState: WorkspaceState;
  memberships: Membership[];
  workspace: WorkspaceInfo | null;
}

interface AuthContextType extends AuthState {
  signOut: () => Promise<void>;
  refreshSession: () => Promise<void>;
  selectWorkspace: (orgId: string, branchId?: string) => Promise<{ error?: string }>;
  completeProfile: (fullName: string) => Promise<{ error?: string }>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

/**
 * Bumped to -v3 when financeScope/customerScope joined WorkspaceInfo (migration 043).
 * Previously -v2, for planCode (migration 027).
 *
 * This is not housekeeping. The cached object is read synchronously on mount and rendered
 * before the network resolves, so a v2 cache would hand App.tsx a workspace with
 * `financeScope: undefined` on every warm start. `capabilitiesFor` defaults an undefined
 * scope to DRAWER, so the *safe* direction — but a front desk would flicker through a
 * drawer-scoped Finance screen even where its owner had granted BRANCH, and the reverse
 * mistake in some future field would flash real revenue onto a shared counter screen.
 * Changing the key discards those caches instead of migrating them, which is right: one cold
 * resolve is cheaper than a shape-migration path nobody will maintain. Bump it again the next
 * time WorkspaceInfo gains a field that gates rendering.
 */
const WORKSPACE_CACHE_KEY = 'hivance-workspace-cache-v3';

function getCachedWorkspace(): { workspace: WorkspaceInfo; workspaceState: 'ready' } | null {
  try {
    const raw = localStorage.getItem(WORKSPACE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.workspace?.orgId && parsed?.workspaceState === 'ready') {
      return parsed;
    }
  } catch {}
  return null;
}

function cacheWorkspace(workspace: WorkspaceInfo) {
  try {
    localStorage.setItem(WORKSPACE_CACHE_KEY, JSON.stringify({ workspace, workspaceState: 'ready' }));
  } catch {}
}

function clearWorkspaceCache() {
  localStorage.removeItem(WORKSPACE_CACHE_KEY);
}

async function fetchWorkspaceDetails(
  orgId: string,
  branchId: string | null,
  userId: string,
  userMetadata: Record<string, unknown> | null | undefined
): Promise<{
  orgName: string;
  branchName: string;
  salonType: string;
  workflowMode: 'BILLING_FIRST' | 'CUSTOMER_FIRST';
  enableWallets: boolean;
  enableWhatsapp: boolean;
  planCode: PlanCode;
  financeScope: FinanceScope | null;
  customerScope: CustomerScope | null;
}> {
  let orgName = '';
  let branchName = '';
  let salonType = (userMetadata?.salon_type as string) ?? 'UNISEX';
  let workflowMode = (userMetadata?.workflow_mode as 'BILLING_FIRST' | 'CUSTOMER_FIRST') ?? 'BILLING_FIRST';
  let enableWallets = !!userMetadata?.enable_wallets;
  let enableWhatsapp = !!userMetadata?.enable_whatsapp;
  // Seeded from the JWT claim, then overwritten by the branch row below — same precedence as
  // workflowMode. FULL is the safe default: a salon paying for the whole product must never be
  // locked into the Counter shell because a claim was missing.
  let planCode = (userMetadata?.plan_code as PlanCode) ?? 'FULL';

  // Parallel queries for org and branch
  const orgPromise = supabase
    .from('organizations')
    .select('name')
    .eq('id', orgId)
    .single();

  const BRANCH_COLS = 'name, salon_type, workflow_mode, enable_wallets, enable_whatsapp';

  /**
   * Selects plan_code, and survives it not existing yet.
   *
   * This app auto-deploys on push to main while migrations are applied by hand, so there is a
   * window where this bundle is live and `branches.plan_code` is not. Without the retry,
   * PostgREST rejects the whole statement for one unknown column and the caller's
   * `!branchResult.error` guard then discards the ENTIRE branch row — so every user in every
   * salon silently loses their branch name, and a CUSTOMER_FIRST salon falls back to whatever
   * stale workflow_mode its JWT happens to carry. That is a visible regression for everyone to
   * gain a column only Counter salons need.
   *
   * One retry without the column, and the deploy order stops mattering.
   */
  const fetchBranch = async () => {
    if (!branchId) return null;
    const withPlan = await supabase
      .from('branches')
      .select(`${BRANCH_COLS}, plan_code`)
      .eq('id', branchId)
      .single();

    // 42703 = undefined_column. Anything else (RLS, network, no row) is a real failure and is
    // returned as-is so the existing error handling still sees it.
    if (withPlan.error?.code !== '42703') return withPlan;

    return supabase.from('branches').select(BRANCH_COLS).eq('id', branchId).single();
  };

  /**
   * The caller's own membership row, for the front-desk seat grants.
   *
   * Same deploy-order tolerance as fetchBranch above and for the same reason: this app
   * auto-deploys on push to main while migrations are applied by hand, so there is a window
   * where this bundle is live and `memberships.finance_scope` is not. 42703 =
   * undefined_column; retry without the two columns so the window costs nothing. Any other
   * error (RLS, network, no row) is left alone — a missing row simply means no grants.
   */
  const fetchSeat = async () => {
    if (!userId) return null;
    const withScopes = await supabase
      .from('memberships')
      .select('finance_scope, customer_scope')
      .eq('org_id', orgId)
      .eq('user_id', userId)
      .maybeSingle();

    if (withScopes.error?.code !== '42703') return withScopes;
    return { data: null, error: null };
  };

  const [orgResult, branchResult, seatResult] = await Promise.all([
    orgPromise,
    fetchBranch(),
    fetchSeat(),
  ]);

  const seatRow = (seatResult && !seatResult.error ? seatResult.data : null) as
    | { finance_scope?: FinanceScope | null; customer_scope?: CustomerScope | null }
    | null;
  // NULL in the column means "use the role default", which capabilitiesFor resolves — so
  // null is passed through rather than defaulted here. One place decides the defaults, and
  // it is the one that also knows the role.
  const financeScope = seatRow?.finance_scope ?? null;
  const customerScope = seatRow?.customer_scope ?? null;

  if (!orgResult.error && orgResult.data?.name) {
    orgName = orgResult.data.name;
  }

  if (branchResult && !branchResult.error && branchResult.data) {
    branchName = branchResult.data.name || '';
    if (branchResult.data.salon_type) salonType = branchResult.data.salon_type;
    if (branchResult.data.workflow_mode) workflowMode = branchResult.data.workflow_mode;
    if (branchResult.data.enable_wallets !== undefined) enableWallets = branchResult.data.enable_wallets;
    if (branchResult.data.enable_whatsapp !== undefined) enableWhatsapp = branchResult.data.enable_whatsapp;
    // Read through a widened view: the fallback select above omits plan_code, so the union of
    // the two row shapes doesn't carry it. Absent simply means "pre-027", and planCode keeps the
    // JWT-claim-or-FULL value it was seeded with.
    const row = branchResult.data as { plan_code?: PlanCode };
    if (row.plan_code) planCode = row.plan_code;
  }

  // Fallback for org name if RLS blocked
  if (!orgName && userId) {
    const { data: membership } = await supabase
      .from('memberships')
      .select('organizations(name)')
      .eq('org_id', orgId)
      .eq('user_id', userId)
      .single();

    orgName = (membership as unknown as { organizations: { name: string } | null } | null)?.organizations?.name ?? '';
  }

  return {
    orgName, branchName, salonType, workflowMode, enableWallets, enableWhatsapp, planCode,
    financeScope, customerScope,
  };
}

/**
 * Pick a branch of `orgId` this user may stand at, and stamp it into the JWT.
 *
 * Only correct for the org the session is ALREADY in: `branches`' single SELECT policy is
 * `org_id = <the JWT's current org>` (migration 001 dropped the public read), so the query
 * below returns zero rows for any other org. For a cross-org move use switchOrgContext.
 */
async function findActiveBranch(orgId: string): Promise<string | null> {
  const { data: branches } = await supabase
    .from('branches')
    .select('id')
    .eq('org_id', orgId)
    .eq('is_active', true)
    .order('created_at');

  if (!branches || branches.length === 0) return null;

  for (const b of branches) {
    const { error } = await supabase.rpc('set_user_context', {
      target_org_id: orgId,
      target_branch_id: b.id,
    });
    if (!error) return b.id;
  }
  return null;
}

/**
 * Move the session to ANOTHER org, landing on a branch the user is entitled to.
 *
 * ── WHY THE SERVER HAS TO CHOOSE THE BRANCH ───────────────────────────────────────────────
 *
 * This used to be done here: query the target org's active branches, take the first, hand it
 * to set_user_context. It could never work. `branches` is readable only where
 * `org_id = <the JWT's CURRENT org>`, so the lookup returned zero rows, and
 * set_user_context(org, NULL) then SUCCEEDS — its branch validation is wrapped in
 * `IF target_branch_id IS NOT NULL`, so a null skips every check and is stamped as-is.
 *
 * The user therefore arrived at the other salon with branch_id = null: nothing branch-scoped
 * resolved, plan_code could not be read so the shell fell back to FULL, and resolveWorkspace's
 * SIGNED_IN handler then raced this function trying to repair it — each attempt costing another
 * token mint against the auth-bridge's 5-per-minute limit, until the switch silently 429'd and
 * did nothing at all.
 *
 * switch_org_context (migration 037) does the pick inside the same SECURITY DEFINER boundary
 * that owns the authorization: an owner gets their org's oldest active branch, everyone else
 * gets the oldest they are ASSIGNED to, and being assigned to none is a refusal rather than a
 * null. It returns the branch it chose.
 */
async function switchOrgContext(orgId: string): Promise<{ branchId: string | null; error?: string }> {
  const { data, error } = await supabase.rpc('switch_org_context', { target_org_id: orgId });
  if (!error) return { branchId: (data as string | null) ?? null };

  // PGRST202 = no such function in the schema cache, i.e. 037 is not applied yet. Same
  // deploy-order tolerance as fetchWorkspaceDetails' 42703 retry: this app auto-deploys on
  // push while migrations are applied by hand, so the bundle can be live before the function
  // is. Anything else is a real refusal and is surfaced.
  if (error.code !== 'PGRST202') return { branchId: null, error: error.message };

  // Pre-037 path: move the org with no branch, refresh so the JWT — and therefore the branches
  // policy — points at the target org, then pick a branch the way the fast path does. Two token
  // mints instead of one, which is precisely what the RPC exists to avoid.
  const { error: orgOnlyErr } = await supabase.rpc('set_user_context', {
    target_org_id: orgId,
    target_branch_id: null,
  });
  if (orgOnlyErr) return { branchId: null, error: orgOnlyErr.message };

  if (!(await refreshSupabaseToken())) {
    return { branchId: null, error: 'Could not refresh your session. Check your connection and try again.' };
  }

  // A null here is reported as SUCCESS, deliberately. The org has already moved in the JWT by
  // this point, so returning an error would leave the UI showing the previous salon while every
  // query runs against the new one — a mislabelled tenant, which is worse than a visibly
  // branchless one. Under 037 this case is a clean refusal before anything is stamped.
  return { branchId: await findActiveBranch(orgId) };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>(() => {


    const cached = getCachedWorkspace();
    if (cached) {
      return {
        user: null,
        session: null,
        workspaceState: 'loading',
        memberships: [],
        workspace: cached.workspace,
      };
    }
    return {
      user: null,
      session: null,
      workspaceState: 'loading',
      memberships: [],
      workspace: null,
    };
  });

  const resolveWorkspace = useCallback(async (session: Session): Promise<void> => {
    try {
      const user = session.user;

      const metaName = user.user_metadata?.full_name as string | undefined;
      const { data: profile } = await supabase
        .from('users')
        .select('full_name')
        .eq('id', user.id)
        .maybeSingle();

      const displayName = profile?.full_name || metaName;
      if (!displayName || displayName === 'New User') {
        clearWorkspaceCache();
        setState({ user, session, workspaceState: 'needs_name', memberships: [], workspace: null });
        return;
      }

      const orgId: string | undefined = user.app_metadata?.org_id;
      const branchId: string | null = user.app_metadata?.branch_id ?? null;
      const role: string = user.app_metadata?.role ?? '';

      // FAST PATH: JWT already has org_id stamped
      if (orgId) {
        let activeBranchId = branchId;
        if (!activeBranchId) {
          activeBranchId = await findActiveBranch(orgId);
          if (activeBranchId) {
            await refreshSupabaseToken();
          }
        }

        const details = await fetchWorkspaceDetails(orgId, activeBranchId, user.id, user.app_metadata);
        const workspace: WorkspaceInfo = {
          orgId,
          branchId: activeBranchId,
          role,
          salonType: details.salonType,
          orgName: details.orgName,
          branchName: details.branchName,
          workflowMode: details.workflowMode,
          enableWallets: details.enableWallets,
          enableWhatsapp: details.enableWhatsapp,
          planCode: details.planCode,
          financeScope: details.financeScope,
          customerScope: details.customerScope,
        };
        cacheWorkspace(workspace);
        setState({ user, session, workspaceState: 'ready', memberships: [], workspace });
        return;
      }

      // SLOW PATH: First time login — check memberships
      setState(prev => ({ ...prev, user, session, workspaceState: 'resolving' }));

      const { data: memberships, error: memErr } = await supabase
        .from('memberships')
        .select('id, org_id, role, is_active, organizations(name)')
        .eq('user_id', user.id)
        .eq('is_active', true);

      if (memErr || !memberships || memberships.length === 0) {
        clearWorkspaceCache();
        setState({ user, session, workspaceState: 'no_membership', memberships: [], workspace: null });
        return;
      }

      const mapped: Membership[] = (memberships as unknown as {
        id: string;
        org_id: string;
        role: string;
        is_active: boolean;
        organizations: { name: string } | null;
      }[]).map((m) => ({
        id: m.id,
        org_id: m.org_id,
        role: m.role,
        is_active: m.is_active,
        org_name: m.organizations?.name ?? 'Unknown Salon',
      }));

      if (mapped.length === 1) {
        const targetOrg = mapped[0];

        // Find branch FIRST, then set context with both org+branch in one shot
        const { data: branches } = await supabase
          .from('branches')
          .select('id')
          .eq('org_id', targetOrg.org_id)
          .eq('is_active', true)
          .order('created_at');

        let targetBranchId: string | null = null;
        if (branches && branches.length > 0) {
          targetBranchId = branches[0].id;
        }

        // Single set_user_context call with both org and branch
        const { error: rpcErr } = await supabase.rpc('set_user_context', {
          target_org_id: targetOrg.org_id,
          target_branch_id: targetBranchId,
        });

        if (rpcErr) {
          clearWorkspaceCache();
          setState({ user, session, workspaceState: 'no_membership', memberships: [], workspace: null });
          return;
        }

        // Single token refresh to get updated JWT
        const refreshed = await refreshSupabaseToken();
        if (refreshed) {
          const { data: { session: newSession } } = await supabase.auth.getSession();
          const activeSession = newSession || session;
          const activeUser = activeSession.user;

          const newOrgId = activeUser.app_metadata?.org_id ?? targetOrg.org_id;
          const newBranchId = activeUser.app_metadata?.branch_id ?? targetBranchId;
          const newRole = activeUser.app_metadata?.role ?? targetOrg.role;

          const details = await fetchWorkspaceDetails(newOrgId, newBranchId, activeUser.id, activeUser.app_metadata);

          const workspace: WorkspaceInfo = {
            orgId: newOrgId,
            branchId: newBranchId,
            role: newRole,
            salonType: details.salonType,
            orgName: details.orgName || targetOrg.org_name,
            branchName: details.branchName,
            workflowMode: details.workflowMode,
            enableWallets: details.enableWallets,
            enableWhatsapp: details.enableWhatsapp,
            planCode: details.planCode,
            financeScope: details.financeScope,
            customerScope: details.customerScope,
          };
          cacheWorkspace(workspace);
          setState({ user: activeUser, session: activeSession, workspaceState: 'ready', memberships: [], workspace });
        } else {
          // Refresh failed — use what we have
          const workspace: WorkspaceInfo = {
            orgId: targetOrg.org_id,
            branchId: targetBranchId,
            role: targetOrg.role,
            salonType: 'UNISEX',
            orgName: targetOrg.org_name,
            branchName: '',
            workflowMode: 'BILLING_FIRST',
            enableWallets: false,
            enableWhatsapp: false,
            // Fail OPEN to the full shell. If we could not read the branch, we do not know
            // what they pay for — and hiding paid features from a Full salon is a worse
            // failure than briefly showing Counter salons a tab whose data the server
            // already refuses to return.
            planCode: 'FULL',
            // Fail CLOSED here, the opposite of planCode above, because the two mistakes
            // are not the same size. Guessing FULL wrongly shows a Counter salon a tab
            // whose data the server refuses; guessing the seat's finance scope wrongly
            // would print the shop's takings on a shared counter screen. null makes
            // capabilitiesFor fall back to the role default, which for a desk is DRAWER.
            financeScope: null,
            customerScope: null,
          };
          cacheWorkspace(workspace);
          setState({ user, session, workspaceState: 'ready', memberships: [], workspace });
        }
        return;
      }

      setState({ user, session, workspaceState: 'select_workspace', memberships: mapped, workspace: null });
    } catch {
      clearWorkspaceCache();
      setState({ user: null, session: null, workspaceState: 'no_session', memberships: [], workspace: null });
    }
  }, []);

  useEffect(() => {

    let mounted = true;
    let isBooting = true;

    const failsafeTimeout = setTimeout(() => {
      if (!mounted) return;
      setState(prev => {
        if (prev.workspaceState === 'loading' || prev.workspaceState === 'resolving') {
          return { ...prev, workspaceState: 'no_session' };
        }
        return prev;
      });
    }, 10000);

    async function initializeAuth() {
      try {
        const { data, error } = await supabase.auth.getSession();

        isBooting = false;

        if (!mounted) return;
        if (error) throw error;

        if (data.session) {
          const exp = data.session.expires_at;
          const now = Math.floor(Date.now() / 1000);
          if (exp && exp < now) {
            const refreshed = await refreshSupabaseToken();
            if (!mounted) return;
            if (refreshed) {
              const { data: { session: freshSession } } = await supabase.auth.getSession();
              if (freshSession) {
                initTokenRefresh();
                await resolveWorkspace(freshSession);
                return;
              }
            }
            clearWorkspaceCache();
            setState(prev => ({ ...prev, workspaceState: 'no_session', workspace: null }));
            return;
          }

          initTokenRefresh();
          await resolveWorkspace(data.session);
        } else {
          clearWorkspaceCache();
          setState(prev => ({ ...prev, workspaceState: 'no_session', workspace: null }));
        }
      } catch {
        isBooting = false;
        if (mounted) {
          clearWorkspaceCache();
          setState(prev => ({ ...prev, workspaceState: 'no_session', workspace: null }));
        }
      }
    }

    initializeAuth();

    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      async (event, session) => {
        if (!mounted) return;

        if (event === 'INITIAL_SESSION') return;

        if (isBooting && event === 'SIGNED_IN') {
          return;
        }

        if (event === 'SIGNED_IN') {
          resolveWorkspace(session!).catch(() => {});
          return;
        }

        if (event === 'SIGNED_OUT' || !session) {
          clearWorkspaceCache();
          setState({ user: null, session: null, workspaceState: 'no_session', memberships: [], workspace: null });
          return;
        }

        if (event === 'TOKEN_REFRESHED') {
          setState(prev => {
            if (prev.workspaceState === 'ready') {
              return { ...prev, user: session?.user ?? null, session };
            }
            return prev;
          });
        }
      }
    );

    return () => {
      mounted = false;
      clearTimeout(failsafeTimeout);
      subscription.unsubscribe();
    };
  }, [resolveWorkspace]);

  const signOut = useCallback(async () => {
    clearWorkspaceCache();
    await firebaseLogout();
    setState({ user: null, session: null, workspaceState: 'no_session', memberships: [], workspace: null });
  }, []);

  const refreshSession = useCallback(async () => {
    const success = await refreshSupabaseToken();
    if (success) {
      const { data: { session } } = await supabase.auth.getSession();
      if (session) {
        await resolveWorkspace(session);
        return;
      }
    }
    clearWorkspaceCache();
    setState({ user: null, session: null, workspaceState: 'no_session', memberships: [], workspace: null });
  }, [resolveWorkspace]);

  /**
   * Move this session to `orgId`, and to `branchId` if one is named.
   *
   * The two cases are genuinely different and used to be conflated, which is what broke
   * switching salon:
   *
   *   • A branch IS named — moving WITHIN the org. The client already knows this org's
   *     branches (the policy lets it read them), so hand it straight to set_user_context and
   *     let it validate.
   *   • No branch named — moving to ANOTHER salon. The client cannot see that org's branches
   *     at all, so the server picks. See switchOrgContext above for the full account.
   *
   * Errors are RETURNED, not swallowed. Every failure here is one a person needs to read —
   * "you are not assigned to work at this branch", a 429 from the token mint, an offline
   * refresh — and a switcher that closes on those looks like a dead button.
   */
  const selectWorkspace = useCallback(async (orgId: string, branchId?: string): Promise<{ error?: string }> => {
    let targetBranchId = branchId ?? null;

    if (targetBranchId) {
      const { error: rpcErr } = await supabase.rpc('set_user_context', {
        target_org_id: orgId,
        target_branch_id: targetBranchId,
      });
      if (rpcErr) return { error: rpcErr.message };
    } else {
      const picked = await switchOrgContext(orgId);
      if (picked.error) return { error: picked.error };
      targetBranchId = picked.branchId;
    }

    // Single token refresh
    const refreshed = await refreshSupabaseToken();
    if (!refreshed) return { error: 'Could not refresh your session. Check your connection and try again.' };

    const { data: { session: finalSession } } = await supabase.auth.getSession();
    if (!finalSession) return { error: 'Your session has expired. Sign in again.' };

    const finalBranchId = finalSession.user.app_metadata?.branch_id ?? targetBranchId;
    const finalRole = finalSession.user.app_metadata?.role ?? '';
    const details = await fetchWorkspaceDetails(orgId, finalBranchId, finalSession.user.id, finalSession.user.app_metadata);

    const workspace: WorkspaceInfo = {
      orgId,
      branchId: finalBranchId,
      role: finalRole,
      salonType: details.salonType,
      orgName: details.orgName,
      branchName: details.branchName,
      workflowMode: details.workflowMode,
      enableWallets: details.enableWallets,
      enableWhatsapp: details.enableWhatsapp,
      // Branch-switching matters here: an org can hold a Counter branch and a Full branch,
      // so the shell has to change as they switch, not only at sign-in.
      planCode: details.planCode,
      financeScope: details.financeScope,
      customerScope: details.customerScope,
    };
    cacheWorkspace(workspace);
    setState({ user: finalSession.user, session: finalSession, workspaceState: 'ready', memberships: [], workspace });
    return {};
  }, []);

  const completeProfile = useCallback(async (fullName: string): Promise<{ error?: string }> => {
    const userId = state.user?.id;
    if (!userId) return { error: 'No user session' };

    const { error: updateError } = await supabase
      .from('users')
      .update({ full_name: fullName })
      .eq('id', userId);

    if (updateError) return { error: updateError.message };

    const { data: { session } } = await supabase.auth.getSession();
    if (session) {
      await resolveWorkspace(session);
    }
    return {};
  }, [state.user, resolveWorkspace]);

  return (
    <AuthContext.Provider value={{ ...state, signOut, refreshSession, selectWorkspace, completeProfile }}>
      {children}
    </AuthContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within AuthProvider');
  return context;
}
