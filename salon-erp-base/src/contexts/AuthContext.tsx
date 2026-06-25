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

  // Query org name — organizations table has RLS based on org_id in JWT.
  // After set_user_context runs, the JWT should have org_id stamped.
  const { data: org, error: orgErr } = await supabase
    .from('organizations')
    .select('name')
    .eq('id', orgId)
    .single();

  if (!orgErr && org?.name) {
    orgName = org.name;
  }

  if (branchId) {
    const { data: branch, error: branchErr } = await supabase
      .from('branches')
      .select('name, salon_type, workflow_mode, enable_wallets, enable_whatsapp')
      .eq('id', branchId)
      .single();

    if (!branchErr && branch) {
      branchName = branch.name || '';
      if (branch.salon_type) salonType = branch.salon_type;
      if (branch.workflow_mode) workflowMode = branch.workflow_mode;
      if (branch.enable_wallets !== undefined) enableWallets = branch.enable_wallets;
      if (branch.enable_whatsapp !== undefined) enableWhatsapp = branch.enable_whatsapp;
    }
  }

  // If org name is still empty (RLS blocked or timing issue), try from memberships join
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

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({
    user: null,
    session: null,
    workspaceState: 'loading',
    memberships: [],
    workspace: null,
  });

  const resolveWorkspace = useCallback(async (session: Session): Promise<void> => {
    try {
      const user = session.user;

      // Check if this user still needs to set their name (new user whose name was never collected).
      // user_metadata is always readable from the JWT — no RLS dependency.
      const metaName = user.user_metadata?.full_name as string | undefined;
      const { data: profile } = await supabase
        .from('users')
        .select('full_name')
        .eq('id', user.id)
        .maybeSingle();

      const displayName = profile?.full_name || metaName;
      if (!displayName || displayName === 'New User') {
        setState({ user, session, workspaceState: 'needs_name', memberships: [], workspace: null });
        return;
      }

      const orgId: string | undefined = user.app_metadata?.org_id;
      const branchId: string | null = user.app_metadata?.branch_id ?? null;
      const role: string = user.app_metadata?.role ?? '';

      // FAST PATH: If JWT already has org_id stamped, user is ready (Triggered on Refresh)
      if (orgId) {
        let activeBranchId = branchId;
        if (!activeBranchId) {
          const { data: branches } = await supabase.from('branches').select('id').eq('org_id', orgId).eq('is_active', true).order('created_at');
          if (branches && branches.length > 0) {
            for (const b of branches) {
              const { error } = await supabase.rpc('set_user_context', {
                target_org_id: orgId,
                target_branch_id: b.id,
              });
              if (!error) {
                activeBranchId = b.id;
                break;
              }
            }
            if (activeBranchId) {
              await refreshSupabaseToken();
            }
          }
        }

        const details = await fetchWorkspaceDetails(orgId, activeBranchId, user.id, user.app_metadata);
        setState({
          user, session, workspaceState: 'ready', memberships: [],
          workspace: {
            orgId,
            branchId: activeBranchId,
            role,
            salonType: details.salonType,
            orgName: details.orgName,
            branchName: details.branchName,
            workflowMode: details.workflowMode,
            enableWallets: details.enableWallets,
            enableWhatsapp: details.enableWhatsapp,
          },
        });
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
        const { error: rpcErr } = await supabase.rpc('set_user_context', {
          target_org_id: mapped[0].org_id,
          target_branch_id: null,
        });

        if (rpcErr) {
          setState({ user, session, workspaceState: 'no_membership', memberships: [], workspace: null });
          return;
        }

        try {
          await refreshSupabaseToken();
          const { data: { session: newSession } } = await supabase.auth.getSession();
          const activeSession = newSession || session;
          const activeUser = activeSession.user;

          const newOrgId = activeUser.app_metadata?.org_id ?? mapped[0].org_id;
          let newBranchId = activeUser.app_metadata?.branch_id ?? null;
          const newRole = activeUser.app_metadata?.role ?? mapped[0].role;

          if (!newBranchId) {
            const { data: branches } = await supabase.from('branches').select('id').eq('org_id', newOrgId).eq('is_active', true).order('created_at');
            if (branches && branches.length > 0) {
              for (const b of branches) {
                const { error } = await supabase.rpc('set_user_context', { target_org_id: newOrgId, target_branch_id: b.id });
                if (!error) {
                  newBranchId = b.id;
                  break;
                }
              }
              if (newBranchId) {
                await refreshSupabaseToken();
              }
            }
          }

          const details = await fetchWorkspaceDetails(newOrgId, newBranchId, activeUser.id, activeUser.app_metadata);

          setState({
            user: activeUser, session: activeSession, workspaceState: 'ready', memberships: [],
            workspace: {
              orgId: newOrgId,
              branchId: newBranchId,
              role: newRole,
              salonType: details.salonType,
              orgName: details.orgName || mapped[0].org_name,
              branchName: details.branchName,
              workflowMode: details.workflowMode,
              enableWallets: details.enableWallets,
              enableWhatsapp: details.enableWhatsapp,
            },
          });
        } catch {
          setState({
            user, session, workspaceState: 'ready', memberships: [],
            workspace: {
              orgId: mapped[0].org_id,
              branchId: null,
              role: mapped[0].role,
              salonType: 'UNISEX',
              orgName: mapped[0].org_name,
              branchName: '',
              workflowMode: 'BILLING_FIRST',
              enableWallets: false,
              enableWhatsapp: false,
            },
          });
        }
        return;
      }

      setState({ user, session, workspaceState: 'select_workspace', memberships: mapped, workspace: null });
    } catch {
      setState({ user: null, session: null, workspaceState: 'no_session', memberships: [], workspace: null });
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    let isBooting = true; // 🛡️ THE SHIELD FLAG

    const failsafeTimeout = setTimeout(() => {
      if (!mounted) return;
      setState(prev => {
        if (prev.workspaceState === 'loading' || prev.workspaceState === 'resolving') {
          return { ...prev, workspaceState: 'no_session' };
        }
        return prev;
      });
    }, 8000);

    async function initializeAuth() {
      try {
        const { data, error } = await supabase.auth.getSession();

        isBooting = false;

        if (!mounted) return;
        if (error) throw error;

        if (data.session) {
          // Check if the token is expired — if so, attempt a refresh before resolving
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
            // Refresh failed — Firebase session likely gone, force re-login
            setState(prev => ({ ...prev, workspaceState: 'no_session' }));
            return;
          }

          initTokenRefresh();
          await resolveWorkspace(data.session);
        } else {
          setState(prev => ({ ...prev, workspaceState: 'no_session' }));
        }
      } catch {
        isBooting = false;
        if (mounted) {
          setState(prev => ({ ...prev, workspaceState: 'no_session' }));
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
    setState({ user: null, session: null, workspaceState: 'no_session', memberships: [], workspace: null });
  }, [resolveWorkspace]);

  const selectWorkspace = useCallback(async (orgId: string, branchId?: string): Promise<{ error?: string }> => {
    // 1. Set context to Org ONLY to get org-scoped access
    const { error: initError } = await supabase.rpc('set_user_context', {
      target_org_id: orgId,
      target_branch_id: null,
    });
    if (initError) return { error: initError.message };

    // 2. Refresh JWT via Firebase bridge to get updated app_metadata
    const refreshed = await refreshSupabaseToken();
    if (!refreshed) return { error: 'Failed to refresh session.' };

    const { data: { session: tempSession } } = await supabase.auth.getSession();
    if (!tempSession) return { error: 'No session after refresh.' };

    let targetBranchId = branchId ?? null;
    const finalRole = tempSession.user.app_metadata?.role ?? '';

    // 3. If branchId wasn't provided, query branches and set context
    if (!targetBranchId) {
      const { data: branches } = await supabase.from('branches').select('id').eq('org_id', orgId).eq('is_active', true).order('created_at');
      if (branches && branches.length > 0) {
        for (const b of branches) {
          const { error: branchError } = await supabase.rpc('set_user_context', {
            target_org_id: orgId,
            target_branch_id: b.id,
          });
          if (!branchError) {
            targetBranchId = b.id;
            break;
          }
        }
        if (targetBranchId) {
          await refreshSupabaseToken();
        }
      }
    } else {
      const { error: finalError } = await supabase.rpc('set_user_context', {
        target_org_id: orgId,
        target_branch_id: targetBranchId,
      });
      if (finalError) return { error: finalError.message };
      await refreshSupabaseToken();
    }

    const { data: { session: finalSession } } = await supabase.auth.getSession();
    if (finalSession) {
      const finalBranchId = finalSession.user.app_metadata?.branch_id ?? null;
      const details = await fetchWorkspaceDetails(orgId, finalBranchId, finalSession.user.id, finalSession.user.app_metadata);
      setState({
        user: finalSession.user, session: finalSession, workspaceState: 'ready', memberships: [],
        workspace: {
          orgId,
          branchId: finalBranchId,
          role: finalRole,
          salonType: details.salonType,
          orgName: details.orgName,
          branchName: details.branchName,
          workflowMode: details.workflowMode,
          enableWallets: details.enableWallets,
          enableWhatsapp: details.enableWhatsapp,
        },
      });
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

    // Continue workspace resolution — name check will now pass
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