import { useState, useEffect, useCallback, useRef } from 'react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';

/**
 * The live values shown on the right of each hub row.
 *
 * This is the point of the redesign: the owner reads their salon's actual state off the
 * first screen — "12 services", "Live", "On" — instead of reading a description of what
 * each screen would let them do.
 *
 * Every field is optional and every query is allowed to fail quietly. A row whose value
 * is undefined simply renders without one, so a blocked or slow query degrades to the
 * plain label rather than an error or a stuck spinner.
 *
 * Queries are skipped for roles that can't see the row they'd populate — a stylist's hub
 * only shows the service count, so that's the only query their device runs.
 */

export interface SettingsSummary {
  activeServices?: number;
  bookingPublished?: boolean;
  whatsappOn?: boolean;
  whatsappAvailable?: boolean;
  pendingInvites?: number;
  teamSize?: number;
  taxEnabled?: boolean;
}

export function useSettingsSummary(enabled: boolean) {
  const { workspace } = useAuth();
  const [summary, setSummary] = useState<SettingsSummary>({});

  const orgId = workspace?.orgId;
  const branchId = workspace?.branchId;
  const role = workspace?.role;

  const isOwner = role === 'OWNER';
  const isOwnerOrManager = isOwner || role === 'MANAGER';

  // Guards against a slow earlier load landing after a newer one and overwriting it —
  // setSummary replaces the whole object, so out-of-order arrival would show stale values.
  const runIdRef = useRef(0);

  const load = useCallback(async () => {
    if (!orgId) return;

    const runId = ++runIdRef.current;

    // Fired together and merged as they land.
    const jobs: Promise<Partial<SettingsSummary>>[] = [];

    // Services is visible to every role, so this one always runs.
    jobs.push((async () => {
      let q = supabase
        .from('catalog_items')
        .select('id', { count: 'exact', head: true })
        .eq('org_id', orgId)
        .eq('type', 'SERVICE')
        .eq('is_active', true);
      if (branchId) q = q.or(`branch_id.eq.${branchId},branch_id.is.null`);
      const { count } = await q;
      return { activeServices: count ?? undefined };
    })());

    if (isOwnerOrManager && branchId) {
      jobs.push((async () => {
        const { data } = await supabase
          .from('salon_profiles')
          .select('is_published')
          .eq('branch_id', branchId)
          .maybeSingle();
        return data ? { bookingPublished: data.is_published === 'PUBLISHED' } : {};
      })());
    }

    if (isOwner && branchId) {
      jobs.push((async () => {
        const [perms, settings] = await Promise.all([
          supabase
            .from('admin_whatsapp_permissions')
            .select('is_premium_enabled')
            .eq('branch_id', branchId)
            .maybeSingle(),
          supabase
            .from('branch_whatsapp_settings')
            .select('is_enabled')
            .eq('branch_id', branchId)
            .maybeSingle(),
        ]);
        // A failed read must not claim "Not on your plan" — leave the value absent so the
        // row renders bare rather than asserting something untrue about their billing.
        if (perms.error) return {};
        return {
          whatsappAvailable: Boolean(perms.data?.is_premium_enabled),
          whatsappOn: Boolean(perms.data?.is_premium_enabled && settings.data?.is_enabled),
        };
      })());
    }

    if (isOwnerOrManager && branchId) {
      jobs.push((async () => {
        // No row is the normal state — resolve_salon_settings() reads an absent row as the
        // defaults, and the default is GST off. So "no row" and "tax_enabled false" mean the
        // same thing here and both render "No GST".
        const { data, error } = await supabase
          .from('salon_settings')
          .select('tax_enabled')
          .eq('branch_id', branchId)
          .maybeSingle();
        if (error) return {};
        return { taxEnabled: Boolean(data?.tax_enabled) };
      })());
    }

    if (isOwnerOrManager) {
      jobs.push((async () => {
        const { count } = await supabase
          .from('pending_staff_invites')
          .select('id', { count: 'exact', head: true })
          .eq('org_id', orgId)
          .eq('is_used', false)
          .gt('expires_at', new Date().toISOString());
        return { pendingInvites: count ?? undefined };
      })());

      jobs.push((async () => {
        // No is_active filter: StaffPage lists every membership in the org, and this number
        // labels the row that opens it — filtering here would show a smaller count than the
        // screen it points at.
        const { count } = await supabase
          .from('memberships')
          .select('id', { count: 'exact', head: true })
          .eq('org_id', orgId);
        return { teamSize: count ?? undefined };
      })());
    }

    const parts = await Promise.all(jobs.map((p) => p.catch(() => ({}))));
    if (runId !== runIdRef.current) return;
    setSummary(Object.assign({}, ...parts));
  }, [orgId, branchId, isOwner, isOwnerOrManager]);

  useEffect(() => {
    if (!enabled) return;
    load();
  }, [enabled, load]);

  return { summary, reload: load, setSummary };
}
