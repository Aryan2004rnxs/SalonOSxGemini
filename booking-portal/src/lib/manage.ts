import 'server-only';

import { getServiceClient } from './supabase-server';

/**
 * Server-side data access for the customer's own booking.
 *
 * ============================================================================
 * THE TRUST MODEL, STATED ONCE
 * ============================================================================
 * A manage token IS the authorisation. Every function here takes the token rather than an
 * appointment id, which means there is no argument a caller can substitute to reach a
 * different booking — the mapping from token to row lives only in the database.
 *
 * That is deliberately narrower than the 30-day `hv_phone` cookie, which authorises nothing
 * (see phone-session.ts). A leaked manage token exposes exactly one appointment and can
 * reschedule or cancel that one appointment. It cannot list anything, cannot reach another
 * customer, and cannot be used to discover whether some other number is a customer here.
 *
 * History is the one thing tokens do NOT cover, because listing every booking for a phone
 * number is a different sensitivity — see getCustomerBookings() below.
 */

export interface ManagedBooking {
  appointment_id: string;
  branch_id: string;
  slug: string;
  salon_name: string;
  where_label: string | null;
  google_maps_url: string | null;
  contact_phone: string | null;
  customer_name: string | null;
  /** '•••••43210' — enough to confirm which number we hold, not enough to harvest. */
  phone_masked: string;
  appointment_date: string;
  start_time: string;
  total_duration_minutes: number | null;
  status: 'SCHEDULED' | 'ARRIVED' | 'COMPLETED' | 'CANCELLED' | 'NO_SHOW';
  services: { id?: string; name: string; default_price?: number; duration_minutes?: number }[];
  estimated_total: number | null;
  reference_code: string | null;
  /** Resolved server-side from the branch's own settings — never inferred by the page. */
  can_reschedule: boolean;
  can_cancel: boolean;
  cutoff_passed: boolean;
  cancellation_policy: string | null;
  max_advance_days: number;
  timezone: string;
}

export interface CustomerBooking {
  appointment_id: string;
  slug: string;
  salon_name: string;
  where_label: string | null;
  appointment_date: string;
  start_time: string;
  status: 'SCHEDULED' | 'ARRIVED' | 'COMPLETED' | 'CANCELLED' | 'NO_SHOW';
  services: { name: string }[];
  estimated_total: number | null;
  reference_code: string | null;
  is_upcoming: boolean;
  /** Present only for still-changeable bookings, so history can link into manage. */
  manage_token: string | null;
}

export interface ManageWriteResult {
  ok: boolean;
  code: string | null;
  message: string | null;
}

function logRpcError(fn: string, error: unknown) {
  const e = error as { message?: string; code?: string; details?: string; hint?: string };
  // Deliberately no token in the log line: it is a live write credential, and application
  // logs are a place credentials get read from later.
  console.error(`[${fn}] rpc failed`, {
    code: e?.code,
    message: e?.message,
    details: e?.details,
    hint: e?.hint,
  });
}

/**
 * The booking behind a token, or null.
 *
 * Unknown, revoked and expired tokens are indistinguishable here — the RPC returns zero rows
 * for all three — so a guessed token cannot be probed for whether it nearly worked.
 */
export async function getManagedBooking(token: string): Promise<ManagedBooking | null> {
  const supabase = getServiceClient();
  const { data, error } = await supabase.rpc('resolve_booking_manage_token', { p_token: token });

  if (error) {
    logRpcError('getManagedBooking', error);
    return null;
  }

  const rows = (data ?? []) as ManagedBooking[];
  return rows[0] ?? null;
}

/**
 * Move the booking.
 *
 * Every rule — the branch's cutoff, its minimum notice, its booking horizon, capacity — is
 * re-checked inside customer_reschedule_booking() under the same advisory lock create_booking()
 * uses. `can_reschedule` from the resolve call is for RENDERING only: a page left open past the
 * cutoff still has a live button, so the server is where the decision actually binds.
 */
export async function customerReschedule(
  token: string,
  date: string,
  startTime: string
): Promise<ManageWriteResult> {
  const supabase = getServiceClient();
  const { data, error } = await supabase.rpc('customer_reschedule_booking', {
    p_token: token,
    p_date: date,
    p_start_time: startTime,
  });

  if (error) {
    logRpcError('customerReschedule', error);
    return { ok: false, code: 'SERVER_ERROR', message: 'Something went wrong. Please try again.' };
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    | { out_success: boolean; out_error_code: string | null; out_error_message: string | null }
    | undefined;

  if (!row) {
    // The RPC always returns exactly one row, so a missing one means the response shape isn't
    // recognised — most likely migration 014 has not been applied to this project yet.
    console.error('[customerReschedule] RPC returned no row');
    return { ok: false, code: 'MALFORMED_RESPONSE', message: 'Please contact the salon.' };
  }

  return {
    ok: Boolean(row.out_success),
    code: row.out_error_code ?? null,
    message: row.out_error_message ?? null,
  };
}

/** Cancel the booking. Refused unless the branch has opted in (default FALSE). */
export async function customerCancel(
  token: string,
  reason: string | null
): Promise<ManageWriteResult> {
  const supabase = getServiceClient();
  const { data, error } = await supabase.rpc('customer_cancel_booking', {
    p_token: token,
    p_reason: reason,
  });

  if (error) {
    logRpcError('customerCancel', error);
    return { ok: false, code: 'SERVER_ERROR', message: 'Something went wrong. Please try again.' };
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    | { out_success: boolean; out_error_code: string | null; out_error_message: string | null }
    | undefined;

  if (!row) {
    console.error('[customerCancel] RPC returned no row');
    return { ok: false, code: 'MALFORMED_RESPONSE', message: 'Please contact the salon.' };
  }

  return {
    ok: Boolean(row.out_success),
    code: row.out_error_code ?? null,
    message: row.out_error_message ?? null,
  };
}

/**
 * Every booking for a phone number.
 *
 * ⚠️ The CALLER must have proved a FRESH phone verification before reaching this. The 30-day
 * remembered cookie is NOT sufficient: it exists so a returning customer skips an SMS when
 * booking, and treating it as proof-of-identity for a visit history would turn a convenience
 * receipt into a bearer credential — on a shared or resold phone, that hands one person's
 * salon history to whoever holds the handset next.
 *
 * /api/bookings/history is the only caller and it requires a Firebase ID token.
 */
export async function getCustomerBookings(phone: string): Promise<CustomerBooking[]> {
  const supabase = getServiceClient();
  const { data, error } = await supabase.rpc('get_customer_bookings', {
    p_phone: phone,
    p_limit: 30,
  });

  if (error) {
    logRpcError('getCustomerBookings', error);
    return [];
  }
  return (data ?? []) as CustomerBooking[];
}

/**
 * Mint (or refresh) the manage link for a booking.
 *
 * Called when sending a confirmation so the WhatsApp message can carry a button. Returns null
 * on failure rather than throwing: a missing link must never be able to fail a booking that has
 * already been created — the customer still gets their confirmation, just without the button.
 */
export async function issueManageToken(appointmentId: string): Promise<string | null> {
  const supabase = getServiceClient();
  const { data, error } = await supabase.rpc('issue_booking_manage_token', {
    p_appointment_id: appointmentId,
  });

  if (error) {
    logRpcError('issueManageToken', error);
    return null;
  }
  return (data as string | null) ?? null;
}

/**
 * The absolute URL for a manage link.
 *
 * Absolute because it goes into a WhatsApp message, where a relative path is meaningless.
 * NEXT_PUBLIC_SITE_URL is the portal's own origin; the fallback is the production host rather
 * than localhost, since a wrong-but-plausible dev URL in a real customer's message is worse
 * than a hardcoded correct one.
 */
export function manageUrl(token: string): string {
  const base = (process.env.NEXT_PUBLIC_SITE_URL || 'https://booking.hivance.app').replace(
    /\/+$/,
    ''
  );
  return `${base}/m/${token}`;
}
