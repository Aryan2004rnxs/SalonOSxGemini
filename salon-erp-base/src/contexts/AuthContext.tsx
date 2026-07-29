import { createContext, useContext, useEffect, useState, useCallback } from 'react';
import type { ReactNode } from 'react';
import type { User, Session } from '@supabase/supabase-js';
import { supabase } from '../lib/supabase';
import { logout as firebaseLogout, initTokenRefresh, refreshSupabaseToken } from '../lib/phoneAuth';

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

const WORKSPACE_CACHE_KEY = 'hivance-workspace-cache';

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
}> {
  let orgName = '';
  let branchName = '';
  let salonType = (userMetadata?.salon_type as string) ?? 'UNISEX';
  let workflowMode = (userMetadata?.workflow_mode as 'BILLING_FIRST' | 'CUSTOMER_FIRST') ?? 'BILLING_FIRST';
  let enableWallets = !!userMetadata?.enable_wallets;
  let enableWhatsapp = !!userMetadata?.enable_whatsapp;

  // Parallel queries for org and branch
  const orgPromise = supabase
    .from('organizations')
    .select('name')
    .eq('id', orgId)
    .single();

  const branchPromise = branchId
    ? supabase
        .from('branches')
        .select('name, salon_type, workflow_mode, enable_wallets, enable_whatsapp')
        .eq('id', branchId)
        .single()
    : Promise.resolve(null);

  const [orgResult, branchResult] = await Promise.all([orgPromise, branchPromise]);

  if (!orgResult.error && orgResult.data?.name) {
    orgName = orgResult.data.name;
  }

  if (branchResult && !branchResult.error && branchResult.data) {
    branchName = branchResult.data.name || '';
    if (branchResult.data.salon_type) salonType = branchResult.data.salon_type;
    if (branchResult.data.workflow_mode) workflowMode = branchResult.data.workflow_mode;
    if (branchResult.data.enable_wallets !== undefined) enableWallets = branchResult.data.enable_wallets;
    if (branchResult.data.enable_whatsapp !== undefined) enableWhatsapp = branchResult.data.enable_whatsapp;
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

  return { orgName, branchName, salonType, workflowMode, enableWallets, enableWhatsapp };
}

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

  const selectWorkspace = useCallback(async (orgId: string, branchId?: string): Promise<{ error?: string }> => {
    let targetBranchId = branchId ?? null;

    // If no branchId provided, find one first
    if (!targetBranchId) {
      const { data: branches } = await supabase
        .from('branches')
        .select('id')
        .eq('org_id', orgId)
        .eq('is_active', true)
        .order('created_at');

      if (branches && branches.length > 0) {
        targetBranchId = branches[0].id;
      }
    }

    // Single set_user_context with both org and branch
    const { error: rpcErr } = await supabase.rpc('set_user_context', {
      target_org_id: orgId,
      target_branch_id: targetBranchId,
    });
    if (rpcErr) return { error: rpcErr.message };

    // Single token refresh
    const refreshed = await refreshSupabaseToken();
    if (!refreshed) return { error: 'Failed to refresh session.' };

    const { data: { session: finalSession } } = await supabase.auth.getSession();
    if (finalSession) {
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
      };
      cacheWorkspace(workspace);
      setState({ user: finalSession.user, session: finalSession, workspaceState: 'ready', memberships: [], workspace });
    }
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
