import { supabase } from '../lib/supabase';

/**
 * Data access for the staff-facing Bookings page (AppointmentsPage + the create/detail
 * sheets). Every write goes through create_booking() / direct appointments updates,
 * both scoped by RLS and, for create_booking, by require_branch_role() inside the RPC
 * itself (migration 008) — this file is a thin typed wrapper, not a trust boundary,
 * same convention as bookingSetupService.ts.
 */

export type AppointmentStatus = 'SCHEDULED' | 'COMPLETED' | 'CANCELLED' | 'NO_SHOW';

export interface AppointmentService {
  id?: string;
  name: string;
  default_price?: number;
  duration_minutes?: number;
}

export interface Appointment {
  id: string;
  customer_id: string | null;
  customer_name: string | null;
  customer_phone: string;
  appointment_date: string;
  start_time: string;
  end_time: string | null;
  total_duration_minutes: number | null;
  status: AppointmentStatus;
  services: AppointmentService[];
  estimated_total: number | null;
  customer_notes: string | null;
  reference_code: string | null;
  source: string | null;
  /**
   * The offer the customer was shown on the booking portal (migration 009).
   *
   * INTENDED, not applied. estimated_total is never discounted by it — staff apply the
   * real discount at billing via invoices.applied_campaign_offer_id. Its only job here is
   * to tell whoever is at the counter what the customer was promised, so the portal's
   * promise and the till agree.
   */
  intended_campaign_offer_id: string | null;
}

/** campaign_offers row, as the detail sheet needs it: terms, not an amount. */
export interface HeldOffer {
  id: string;
  title: string;
  discount_type: 'PERCENTAGE' | 'FLAT';
  discount_value: number;
  applies_to_all_services: boolean;
}

export interface AvailabilitySlot {
  slot_time: string;
  slot_end_time: string;
  is_available: boolean;
  booked_count: number;
  capacity: number;
  unavailable_reason: string | null;
}

export interface CatalogService {
  id: string;
  name: string;
  default_price: number;
  duration_minutes: number | null;
}

export interface CustomerMatch {
  id: string;
  full_name: string | null;
  phone_number: string;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function fetchAppointmentsForDate(
  branchId: string,
  date: string
): Promise<Appointment[]> {
  const { data, error } = await supabase
    .from('appointments')
    .select('id, customer_id, customer_name, customer_phone, appointment_date, start_time, end_time, total_duration_minutes, status, services, estimated_total, customer_notes, reference_code, source, intended_campaign_offer_id')
    .eq('branch_id', branchId)
    .eq('appointment_date', date)
    .order('start_time', { ascending: true });

  if (error) throw error;
  return (data ?? []) as Appointment[];
}

/**
 * The offer terms behind an appointment's intended_campaign_offer_id.
 *
 * Fetched on demand by the detail sheet rather than joined into the day's list: on a
 * typical day no appointment has one, and this must never be able to break the list
 * itself. Returns null on any failure for the same reason — a staff member looking at a
 * booking should see the booking, and a missing offer line is a smaller problem than an
 * empty sheet.
 *
 * Read under the caller's own session, so the Offers_Select policy applies: the offer
 * resolves only if it belongs to this org and (unless they are an OWNER) their branch.
 */
export async function fetchHeldOffer(offerId: string): Promise<HeldOffer | null> {
  const { data, error } = await supabase
    .from('campaign_offers')
    .select('id, title, discount_type, discount_value, applies_to_all_services')
    .eq('id', offerId)
    .maybeSingle();

  if (error) {
    console.error('Failed to load the held offer:', error);
    return null;
  }
  return (data as HeldOffer | null) ?? null;
}

export async function fetchAvailability(
  branchId: string,
  date: string,
  durationMinutes: number
): Promise<AvailabilitySlot[]> {
  const { data, error } = await supabase.rpc('get_branch_availability', {
    p_branch_id: branchId,
    p_date: date,
    p_duration_minutes: durationMinutes,
  });
  if (error) throw error;
  return (data ?? []) as AvailabilitySlot[];
}

export async function fetchActiveServices(orgId: string, branchId: string | null): Promise<CatalogService[]> {
  let query = supabase
    .from('catalog_items')
    .select('id, name, default_price, duration_minutes')
    .eq('org_id', orgId)
    .eq('type', 'SERVICE')
    .eq('is_active', true)
    .order('name', { ascending: true });

  if (branchId) {
    // catalog_items.branch_id is nullable (org-wide items); scope to this branch OR org-wide.
    query = query.or(`branch_id.eq.${branchId},branch_id.is.null`);
  }

  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []) as CatalogService[];
}

/**
 * Same phone-prefix search AppointmentsPage/NewWalkInPage already use for OWNER/MANAGER.
 * Staff use search_walkin_customer instead, since they don't hold a direct table grant
 * on customers — same split NewWalkInPage.tsx already implements.
 */
export async function searchCustomers(
  orgId: string,
  role: string,
  phonePrefix: string
): Promise<CustomerMatch[]> {
  const cleanPhone = phonePrefix.replace(/\D/g, '').slice(0, 10);
  if (cleanPhone.length < 3) return [];

  const isAdminRole = role === 'OWNER' || role === 'MANAGER';

  if (isAdminRole) {
    const { data, error } = await supabase
      .from('customers')
      .select('id, full_name, phone_number')
      .eq('org_id', orgId)
      .like('phone_number', `${cleanPhone}%`)
      .limit(5);
    if (error) throw error;
    return (data ?? []) as CustomerMatch[];
  }

  const { data, error } = await supabase.rpc('search_walkin_customer', {
    p_search_term: cleanPhone,
  });
  if (error) throw error;
  return ((data ?? []) as { customer_id: string; phone_number: string; full_name: string | null }[]).map(r => ({
    id: r.customer_id,
    full_name: r.full_name,
    phone_number: r.phone_number,
  }));
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface CreateBookingResult {
  appointmentId: string | null;
  referenceCode: string | null;
  success: boolean;
  errorCode: string | null;
  errorMessage: string | null;
}

/**
 * Calls create_booking() with source STAFF_MANUAL/PHONE_CALL so it's distinguishable
 * from customer self-service in reporting. require_branch_role() inside the RPC
 * (migration 008) is the actual authorization check — this call fails loudly for an
 * APPRENTICE or a staff member outside their branch; it does not pre-check role here.
 */
export async function createStaffBooking(args: {
  branchId: string;
  date: string;
  startTime: string;
  customerPhone: string;
  customerName: string | null;
  services: AppointmentService[];
  notes: string | null;
  source?: 'STAFF_MANUAL' | 'PHONE_CALL';
}): Promise<CreateBookingResult> {
  const { data, error } = await supabase.rpc('create_booking', {
    p_branch_id: args.branchId,
    p_date: args.date,
    p_start_time: args.startTime,
    p_customer_phone: args.customerPhone,
    p_customer_name: args.customerName,
    p_services: args.services,
    p_customer_notes: args.notes,
    p_source: args.source ?? 'STAFF_MANUAL',
    p_is_phone_verified: false,
  });

  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;

  // create_booking() always returns exactly one row with a non-null out_error_message
  // on failure (every RETURN QUERY branch in migration 008/003 sets one) — so an
  // undefined row here means the RPC responded in a shape this client doesn't
  // recognize, not a normal business rejection. Surface that distinctly instead of
  // letting the caller's generic fallback mask a real setup problem (e.g. migration
  // 008 not applied yet, so `authenticated` still has no EXECUTE grant and PostgREST
  // never reached this function's logic at all).
  if (!row) {
    console.error('[createStaffBooking] RPC returned no row', { data });
    return {
      appointmentId: null,
      referenceCode: null,
      success: false,
      errorCode: 'MALFORMED_RESPONSE',
      errorMessage: "Booking creation isn't set up correctly on this branch yet. Contact support with error code MALFORMED_RESPONSE.",
    };
  }

  return {
    appointmentId: row.out_appointment_id ?? null,
    referenceCode: row.out_reference_code ?? null,
    success: Boolean(row.out_success),
    errorCode: row.out_error_code ?? null,
    errorMessage: row.out_error_message ?? null,
  };
}

export async function updateAppointmentStatus(
  appointmentId: string,
  status: AppointmentStatus
): Promise<void> {
  const { error } = await supabase.from('appointments').update({ status }).eq('id', appointmentId);
  if (error) throw error;
}

/**
 * Reschedule keeps the same row/reference code rather than cancel+recreate, so the
 * customer's original confirmation link/reference still resolves to the right booking.
 * Capacity is NOT re-validated here (the timeline UI only offers open slots to begin
 * with) — this is a direct field update, not a re-run of create_booking's checks.
 */
export async function rescheduleAppointment(
  appointmentId: string,
  date: string,
  startTime: string,
  endTime: string | null
): Promise<void> {
  const { error } = await supabase
    .from('appointments')
    .update({ appointment_date: date, start_time: startTime, end_time: endTime })
    .eq('id', appointmentId);
  if (error) throw error;
}
