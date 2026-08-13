import { supabase } from './supabase';
import type { EarningRow } from './salary';

/**
 * A person's recorded earnings for a period — the network-facing counterpart to `salary.ts`'s
 * pure arithmetic. Kept in its own file rather than added to `salary.ts` itself, which is
 * documented as a deliberate zero-dependency mirror of `commission_calc.py`; pulling in
 * `supabase` there would blur that boundary. Also kept out of SalaryRulesScreen.tsx (which used
 * to own this) because a component file that exports a plain async function alongside its
 * components breaks Vite's Fast Refresh (`react-refresh/only-export-components`).
 */
export async function fetchEarnings(
  userId: string | null,
  from: string,
  to: string
): Promise<EarningRow[]> {
  // The self-only wrapper when asking about yourself: it has no user-id parameter at all, so a
  // stylist's request cannot be pointed at a colleague even by a tampered client.
  const { data, error } = userId
    ? await supabase.rpc('get_staff_earnings', { p_user_id: userId, p_from: from, p_to: to })
    : await supabase.rpc('get_my_earnings', { p_from: from, p_to: to });
  if (error || !data) return [];
  return data as EarningRow[];
}
