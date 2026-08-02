import 'server-only';

import { getServiceClient } from './supabase-server';
import type {
  DayStatus,
  HoursRow,
  OfferRow,
  ResolvedSalon,
  SalonExtras,
  SalonRow,
  ServiceRow,
  SlotRow,
} from './types';

/**
 * Postgres/PostgREST errors carry the useful detail in `code`, `details` and `hint` —
 * `message` alone is often too terse to diagnose. Log all of it.
 *
 * Codes worth recognising:
 *   42501   permission denied for function  → the calling role lacks EXECUTE
 *   PGRST202 function not found in schema cache → run NOTIFY pgrst, 'reload schema'
 *   42804   structure of query does not match function result type → RETURNS TABLE drift
 *   42883   function does not exist → migration not applied, or signature changed
 */
function logRpcError(fn: string, context: Record<string, unknown>, error: unknown) {
  const e = error as { message?: string; code?: string; details?: string; hint?: string };
  console.error(`[${fn}] rpc failed`, {
    ...context,
    code: e?.code,
    message: e?.message,
    details: e?.details,
    hint: e?.hint,
  });
}

/**
 * Server-side data access. Every function here calls a narrow SECURITY DEFINER RPC
 * created in migrations 001–003; none issues a raw table query, so there is no path
 * from a request parameter to an arbitrary filter.
 */

/** Slug shape must match the DB CHECK: lowercase alphanumeric words joined by hyphens. */
export function isValidSlug(slug: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) && slug.length <= 80;
}

/**
 * Resolve a URL slug to a salon.
 *
 * The RPC tries a BRANCH slug first, then an ORG slug. That ordering is what makes
 * `/hair-lounge` land on the bookable branch page for a single-branch salon, where
 * org and branch deliberately share one slug (migration 002c).
 *
 * Returns null when the slug is unknown or the profile is still DRAFT — the RPC
 * filters on is_published, so unpublished salons are simply invisible.
 */
export async function getSalonBySlug(slug: string): Promise<ResolvedSalon | null> {
  if (!isValidSlug(slug)) return null;

  const supabase = getServiceClient();

  const { data, error } = await supabase.rpc('get_public_salon_by_slug', { p_slug: slug });

  if (error) {
    logRpcError('getSalonBySlug', { slug }, error);
    return null;
  }

  const rows = (data ?? []) as SalonRow[];
  if (rows.length === 0) return null;

  const primary = rows[0]!;

  // For an ORG slug the RPC returns one row per branch; for a BRANCH slug, exactly one.
  const resolved: ResolvedSalon = {
    kind: primary.kind,
    primary,
    branches: rows,
    extras: null,
  };

  // Extras (locality, timezone, pause state) live in a companion RPC added in 002a.
  const { data: extrasData, error: extrasError } = await supabase.rpc(
    'get_public_salon_extras',
    { p_branch_id: primary.branch_id }
  );

  if (extrasError) {
    logRpcError('getSalonBySlug.extras', { slug }, extrasError);
  } else {
    const extras = (extrasData ?? []) as SalonExtras[];
    resolved.extras = extras[0] ?? null;
  }

  return resolved;
}

/**
 * Resolve an owner/manager preview token (migration 007) to the branch it was minted
 * for — same shape as getSalonBySlug, but bypasses the is_published gate so an owner
 * can see their page before going live. Returns null for an unknown or expired token.
 */
export async function getSalonByPreviewToken(token: string): Promise<ResolvedSalon | null> {
  const supabase = getServiceClient();

  const { data, error } = await supabase.rpc('resolve_booking_preview_token', { p_token: token });

  if (error) {
    logRpcError('getSalonByPreviewToken', { token }, error);
    return null;
  }

  const rows = (data ?? []) as SalonRow[];
  if (rows.length === 0) return null;

  const primary = rows[0]!;
  const resolved: ResolvedSalon = {
    kind: primary.kind,
    primary,
    branches: rows,
    extras: null,
  };

  const { data: extrasData, error: extrasError } = await supabase.rpc(
    'get_public_salon_extras',
    { p_branch_id: primary.branch_id }
  );

  if (extrasError) {
    logRpcError('getSalonByPreviewToken.extras', { token }, extrasError);
  } else {
    const extras = (extrasData ?? []) as SalonExtras[];
    resolved.extras = extras[0] ?? null;
  }

  return resolved;
}

/** Active, bookable services for a branch. */
export async function getServices(branchId: string): Promise<ServiceRow[]> {
  const supabase = getServiceClient();
  const { data, error } = await supabase.rpc('get_public_services', {
    p_branch_id: branchId,
  });

  if (error) {
    logRpcError('getServices', { branchId }, error);
    return [];
  }
  return (data ?? []) as ServiceRow[];
}

/**
 * The week, as the owner maintains it in Booking Setup → Hours.
 *
 * Always seven rows, Monday first (the RPC rotates Postgres's 0=Sunday). A weekday with
 * no row in branch_operating_hours comes back is_closed, so a gap in the data reads as
 * "closed" rather than vanishing from the week.
 */
export async function getHours(branchId: string): Promise<HoursRow[]> {
  const supabase = getServiceClient();
  const { data, error } = await supabase.rpc('get_public_hours', {
    p_branch_id: branchId,
  });

  if (error) {
    logRpcError('getHours', { branchId }, error);
    return [];
  }
  return (data ?? []) as HoursRow[];
}

/**
 * Offers this branch is running that this phone number qualifies for.
 *
 * `phone` is optional and is never echoed back: the RPC returns the same shape whether
 * the number is known or not, so a caller cannot use this to test whether a phone belongs
 * to an existing customer. Pass null before the customer has identified themselves.
 *
 * Returns [] on any failure, deliberately. An offer is a bonus; a broken offers read must
 * never be able to stop someone from booking a haircut.
 */
export async function getOffers(
  branchId: string,
  phone: string | null = null
): Promise<OfferRow[]> {
  const supabase = getServiceClient();
  const { data, error } = await supabase.rpc('get_public_offers', {
    p_branch_id: branchId,
    p_phone: phone,
  });

  if (error) {
    logRpcError('getOffers', { branchId, hasPhone: Boolean(phone) }, error);
    return [];
  }
  return (data ?? []) as OfferRow[];
}

/**
 * Slots for one date, sized to the total duration of the chosen services.
 *
 * Passing the real duration matters: the engine blocks every overlapping slot, so a
 * 90-minute colour occupies three 30-minute slots rather than one. That is the fix for
 * the old page's "one booking blocks one slot regardless of length" bug.
 */
export async function getAvailability(
  branchId: string,
  date: string,
  durationMinutes: number | null
): Promise<SlotRow[]> {
  const supabase = getServiceClient();
  const { data, error } = await supabase.rpc('get_branch_availability', {
    p_branch_id: branchId,
    p_date: date,
    p_duration_minutes: durationMinutes,
  });

  if (error) {
    logRpcError('getAvailability', { branchId, date }, error);
    return [];
  }
  return (data ?? []) as SlotRow[];
}

/**
 * Why a date has no slots. Availability returns zero rows for a closed day, which is
 * indistinguishable from "fully booked" — this distinguishes them so the UI can say
 * "Closed for Diwali" instead of a bare empty state.
 */
export async function getDayStatus(branchId: string, date: string): Promise<DayStatus | null> {
  const supabase = getServiceClient();
  const { data, error } = await supabase.rpc('get_day_status', {
    p_branch_id: branchId,
    p_date: date,
  });

  if (error) {
    logRpcError('getDayStatus', { branchId, date }, error);
    return null;
  }
  const rows = (data ?? []) as DayStatus[];
  return rows[0] ?? null;
}

/** Salon display name, preferring the owner's override over the raw branch name. */
export function salonDisplayName(salon: SalonRow): string {
  return salon.display_name?.trim() || salon.org_name;
}

/** One-line address for headers and map links. */
export function shortAddress(salon: SalonRow): string | null {
  const parts = [salon.address_line1, salon.landmark, salon.city].filter(
    (p): p is string => Boolean(p?.trim())
  );
  return parts.length > 0 ? parts.join(', ') : null;
}
