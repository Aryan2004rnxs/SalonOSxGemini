import { supabase } from '../lib/supabase';

/**
 * Data access for the staff-facing Bookings page (AppointmentsPage + the create/detail
 * sheets). Every write goes through create_booking() / direct appointments updates,
 * both scoped by RLS and, for create_booking, by require_branch_role() inside the RPC
 * itself (migration 008) — this file is a thin typed wrapper, not a trust boundary,
 * same convention as bookingSetupService.ts.
 */

/**
 * ARRIVED (migration 013) records that a human saw the customer in the salon.
 *
 * Worth being precise about why this is a stored status when OVERDUE deliberately is not:
 * overdue is a function of the clock and becomes true on its own, so storing it would mean
 * writing a row for an event nobody caused. Arrival is a fact somebody observed — the clock
 * cannot derive it. A stored status is right exactly when it records a decision.
 */
export type AppointmentStatus = 'SCHEDULED' | 'ARRIVED' | 'COMPLETED' | 'CANCELLED' | 'NO_SHOW';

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
  /** The DRAFT invoice opened at check-in (migration 013). Null until they arrive. */
  invoice_id: string | null;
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

/**
 * How much a booking needs attention right now — derived server-side from the clock in the
 * salon's own timezone, never stored on the row (migration 012).
 *
 * Not a status. `status` records what a human decided; urgency records what the passage of
 * time implies about a booking nobody has decided about yet. A stored column would be
 * wrong the moment the clock moved, because no row changes when 2pm becomes 2:16pm.
 */
export type AppointmentUrgency =
  | 'OVERDUE'     // past start + grace, still SCHEDULED — nobody has said what happened
  | 'STARTING'    // from 10 min before start until start + grace
  | 'DUE_SOON'    // within the next hour
  | 'IN_SERVICE'  // ARRIVED — customer is here and being served; needs nothing
  | 'UPCOMING'    // further out
  | 'RESOLVED';   // terminal status

/** A live booking plus its derived urgency, as the queue returns it. */
export interface QueuedAppointment extends Appointment {
  reminder_sent_at: string | null;
  arrived_at: string | null;
  urgency: AppointmentUrgency;
  urgency_rank: number;
  /** Signed minutes until start — negative once the start time has passed. */
  minutes_until: number;
}

/** One day's booking counts, for the date navigator. */
export interface DaySummary {
  day: string;
  scheduled_count: number;
  arrived_count: number;
  completed_count: number;
  cancelled_count: number;
  no_show_count: number;
  first_start_time: string | null;
  last_start_time: string | null;
  expected_revenue: number;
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
    .select('id, customer_id, customer_name, customer_phone, appointment_date, start_time, end_time, total_duration_minutes, status, services, estimated_total, customer_notes, reference_code, source, invoice_id, intended_campaign_offer_id')
    .eq('branch_id', branchId)
    .eq('appointment_date', date)
    .order('start_time', { ascending: true });

  if (error) throw error;
  return (data ?? []) as Appointment[];
}

/**
 * The salon's public phone for a branch, as WhatsApp templates print it.
 *
 * Prefers public_phone over whatsapp_number: the first is what the salon tells customers to
 * ring, the second may be a shared or internal number. Returns null rather than throwing —
 * every caller formats it through messageFormat.contactNumber(), which turns null into "the
 * salon" so the sentence stays grammatical instead of printing "call .".
 */
export async function fetchBranchPublicPhone(branchId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('salon_profiles')
    .select('public_phone, whatsapp_number')
    .eq('branch_id', branchId)
    .maybeSingle();

  if (error) {
    console.warn('[fetchBranchPublicPhone] lookup failed', error.message);
    return null;
  }
  return data?.public_phone?.trim() || data?.whatsapp_number?.trim() || null;
}

/**
 * One booking by id, shaped like a queue row.
 *
 * Needed because a notification can reference a booking that is outside the queue's window —
 * a cancellation for next month, or one already resolved. Looking it up directly is what stops
 * "View booking" from dead-ending on exactly the notifications most worth opening.
 *
 * `urgency` is computed client-side here rather than by the RPC: this is a single row fetched
 * for display, and adding a per-id RPC to derive one string would be a round trip for nothing.
 * The threshold matches the server's default grace period.
 */
export async function fetchAppointmentById(id: string): Promise<QueuedAppointment | null> {
  const { data, error } = await supabase
    .from('appointments')
    .select('id, customer_id, customer_name, customer_phone, appointment_date, start_time, end_time, total_duration_minutes, status, services, estimated_total, customer_notes, reference_code, source, invoice_id, intended_campaign_offer_id, reminder_sent_at, arrived_at')
    .eq('id', id)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  const row = data as Omit<QueuedAppointment, 'urgency' | 'urgency_rank' | 'minutes_until'>;
  const start = new Date(`${row.appointment_date}T${row.start_time}`);
  const minutesUntil = (start.getTime() - Date.now()) / 60_000;

  let urgency: AppointmentUrgency;
  if (row.status === 'ARRIVED') urgency = 'IN_SERVICE';
  else if (row.status !== 'SCHEDULED') urgency = 'RESOLVED';
  else if (minutesUntil < -15) urgency = 'OVERDUE';
  else if (minutesUntil <= 10) urgency = 'STARTING';
  else if (minutesUntil <= 60) urgency = 'DUE_SOON';
  else urgency = 'UPCOMING';

  return { ...row, urgency, urgency_rank: 0, minutes_until: minutesUntil };
}

/**
 * Every live booking from now forward, ranked by urgency — the query this app never had.
 *
 * fetchAppointmentsForDate() answers "what is on this date", which is why the Bookings page
 * could only ever be a calendar. This answers "what needs me", which is the question a
 * salon owner actually opens the app with. Crucially it INCLUDES bookings whose start time
 * has already passed and which are still SCHEDULED — the rows that fell through every
 * date-scoped filter and became invisible.
 *
 * The urgency is computed in the salon's timezone by the RPC rather than here, so the list,
 * the notification sweep and the counts can never disagree about whether something is
 * overdue.
 */
export async function fetchAppointmentQueue(
  branchId: string,
  opts?: { overdueDays?: number; horizonDays?: number; limit?: number }
): Promise<QueuedAppointment[]> {
  const { data, error } = await supabase.rpc('get_branch_appointment_queue', {
    p_branch_id: branchId,
    p_include_overdue_days: opts?.overdueDays ?? 3,
    p_horizon_days: opts?.horizonDays ?? 14,
    p_limit: opts?.limit ?? 200,
  });

  if (error) throw error;

  // minutes_until arrives as a Postgres NUMERIC, which supabase-js surfaces as a string.
  // Coercing here keeps every consumer from having to remember that.
  return ((data ?? []) as QueuedAppointment[]).map((row) => ({
    ...row,
    minutes_until: Number(row.minutes_until),
  }));
}

/**
 * Per-day counts across the booking horizon, so the date navigator can show where the work
 * is instead of making staff page blindly through empty days.
 *
 * Includes zero rows for empty days (the RPC generates the series), which is what lets the
 * strip distinguish "nothing booked" from "not loaded yet".
 */
export async function fetchUpcomingSummary(
  branchId: string,
  horizonDays = 14
): Promise<DaySummary[]> {
  const { data, error } = await supabase.rpc('get_branch_upcoming_summary', {
    p_branch_id: branchId,
    p_horizon_days: horizonDays,
  });

  if (error) throw error;

  return ((data ?? []) as DaySummary[]).map((row) => ({
    ...row,
    expected_revenue: Number(row.expected_revenue ?? 0),
  }));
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

/**
 * Open slots for a branch on a date.
 *
 * `p_ignore_horizon: true` because every caller of this function is the STAFF app, and staff
 * book against the staff ceiling rather than the branch's public booking window (migration
 * 019). Without it, picking a date past the window returned an empty grid and "No slots
 * available this day" for a day the salon was open — the same window bug that made
 * create_booking() report "that time was just taken".
 *
 * The flag skips ONLY the max_advance_days comparison. Past dates, closures, holidays, pauses,
 * operating hours, min_advance_minutes and capacity all still apply, so the grid still tells
 * the truth about what's bookable. The public portal calls this RPC with three arguments and
 * is unaffected.
 */
export async function fetchAvailability(
  branchId: string,
  date: string,
  durationMinutes: number
): Promise<AvailabilitySlot[]> {
  const { data, error } = await supabase.rpc('get_branch_availability', {
    p_branch_id: branchId,
    p_date: date,
    p_duration_minutes: durationMinutes,
    p_ignore_horizon: true,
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
 * How many days ahead staff may book, independent of the branch's public booking window.
 *
 * Mirrors staff_booking_horizon_days() (migration 019). Used only to bound the date picker —
 * the RPC re-checks it and returns BEYOND_STAFF_HORIZON, so this is a UI courtesy, not the
 * limit. 180 matches the bbs_max_advance CHECK ceiling, so staff can never book further ahead
 * than a shop could legally configure for itself.
 */
export const STAFF_BOOKING_HORIZON_DAYS = 180;

/**
 * Calls create_staff_booking() (migration 019), which wraps create_booking() and allows dates
 * past the branch's public booking window — up to the staff ceiling.
 *
 * Why not create_booking() directly, as this used to: max_advance_days defaults to 14, and
 * create_booking() validates slots through get_branch_availability(), which returns zero rows
 * past that window. So booking a recall 30 days out failed with "that time was just taken" for
 * a date the salon was wide open on. That window is a policy about strangers booking online
 * unattended; it was never meant to stop a stylist writing down an appointment the client just
 * agreed to in the chair.
 *
 * require_branch_role() inside the RPC is still the actual authorization check — this fails
 * loudly for an APPRENTICE or a staff member outside their branch, and does not pre-check here.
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
  const { data, error } = await supabase.rpc('create_staff_booking', {
    p_branch_id: args.branchId,
    p_date: args.date,
    p_start_time: args.startTime,
    p_customer_phone: args.customerPhone,
    p_customer_name: args.customerName,
    p_services: args.services,
    p_customer_notes: args.notes,
    p_source: args.source ?? 'STAFF_MANUAL',
  });

  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;

  // create_staff_booking() always returns exactly one row with a non-null out_error_message
  // on failure (every RETURN QUERY branch sets one) — so an undefined row here means the RPC
  // responded in a shape this client doesn't recognize, not a normal business rejection.
  // Surface that distinctly instead of letting the caller's generic fallback mask a real setup
  // problem (e.g. migration 019 not applied yet, so `authenticated` has no EXECUTE grant on
  // create_staff_booking and PostgREST never reached its logic at all).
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

/**
 * Set a booking's outcome.
 *
 * `.select('id')` is not decoration — it is the correctness of this function.
 *
 * Under RLS, an UPDATE the caller isn't allowed to make matches zero rows and returns NO
 * error. This used to be a bare `.update()`, so a STAFF member (whom no UPDATE policy
 * covered until migration 011) tapped "Mark Completed", got a success toast, and nothing
 * was written — while the booking stayed SCHEDULED and kept consuming a chair in every
 * future availability query. Migration 011 grants STAFF that policy, but a silent no-op
 * must never be reportable as success again, whatever the policies happen to say.
 *
 * So: read back the affected row and treat an empty result as the failure it is.
 */
export async function updateAppointmentStatus(
  appointmentId: string,
  status: AppointmentStatus
): Promise<void> {
  const { data, error } = await supabase
    .from('appointments')
    .update({ status })
    .eq('id', appointmentId)
    .select('id');

  if (error) throw error;

  if (!data || data.length === 0) {
    throw new Error(
      "You don't have permission to change this booking, or it no longer exists."
    );
  }
}

export interface CheckInResult {
  success: boolean;
  invoiceId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

/**
 * "They're here" — the single action that resolves a booking and starts the bill.
 *
 * This is the bridge that closes the gap between the two systems. Before it, staff who had a
 * customer arrive for an online booking re-typed the phone number, re-picked the services the
 * customer already chose, and generated a draft from scratch — leaving the appointment
 * SCHEDULED forever and the held offer stranded on a row the billing screen never opened.
 *
 * check_in_appointment() (migration 013) does it in one transaction: marks them ARRIVED,
 * opens a DRAFT invoice seeded from the booked services, carries the offer to the till, and
 * writes appointments.invoice_id — a column that had been dead since migration 001.
 *
 * Idempotent under an advisory lock, so a double-tap on a slow connection returns the SAME
 * draft rather than creating a second one. That means the caller can navigate optimistically
 * without guarding against its own retry.
 */
export async function checkInAppointment(appointmentId: string): Promise<CheckInResult> {
  const { data, error } = await supabase.rpc('check_in_appointment', {
    p_appointment_id: appointmentId,
  });

  if (error) throw error;

  const row = Array.isArray(data) ? data[0] : data;

  if (!row) {
    console.error('[checkInAppointment] RPC returned no row', { data });
    return {
      success: false,
      invoiceId: null,
      errorCode: 'MALFORMED_RESPONSE',
      errorMessage:
        'Check-in is not set up on this workspace yet. Contact support with error code MALFORMED_RESPONSE.',
    };
  }

  return {
    success: Boolean(row.out_success),
    invoiceId: row.out_invoice_id ?? null,
    errorCode: row.out_error_code ?? null,
    errorMessage: row.out_error_message ?? null,
  };
}

export interface RescheduleResult {
  success: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  endTime: string | null;
}

/**
 * Move a booking to a new date/time.
 *
 * Goes through the reschedule_appointment() RPC (migration 011) rather than updating the
 * columns directly. The direct UPDATE this replaces re-validated nothing: availability was
 * read when the sheet opened and written when Save was tapped, so two staff members could
 * move two bookings into the same last chair and both succeed. It also recomputed end_time
 * without buffer_minutes, so every rescheduled booking under-reserved its turnover gap.
 *
 * The RPC re-runs closures, horizon, slot and capacity checks under the same
 * pg_advisory_xact_lock() create_booking() uses, and keeps the row's id and reference_code
 * so the customer's existing confirmation still resolves to this booking.
 *
 * end_time is computed server-side (duration + buffer) and returned, so the caller never
 * has to guess it.
 */
export async function rescheduleAppointment(
  appointmentId: string,
  date: string,
  startTime: string
): Promise<RescheduleResult> {
  const { data, error } = await supabase.rpc('reschedule_appointment', {
    p_appointment_id: appointmentId,
    p_date: date,
    p_start_time: startTime,
  });

  if (error) throw error;

  const row = Array.isArray(data) ? data[0] : data;

  // Same reasoning as createStaffBooking(): the RPC always returns exactly one row with a
  // populated error message on rejection, so a missing row means the response shape isn't
  // one this client recognizes — most likely migration 011 hasn't been applied yet, so
  // `authenticated` holds no EXECUTE grant. Surface that distinctly instead of letting a
  // generic fallback hide a setup problem.
  if (!row) {
    console.error('[rescheduleAppointment] RPC returned no row', { data });
    return {
      success: false,
      errorCode: 'MALFORMED_RESPONSE',
      errorMessage:
        'Rescheduling is not set up on this workspace yet. Contact support with error code MALFORMED_RESPONSE.',
      endTime: null,
    };
  }

  return {
    success: Boolean(row.out_success),
    errorCode: row.out_error_code ?? null,
    errorMessage: row.out_error_message ?? null,
    endTime: row.out_end_time ?? null,
  };
}
