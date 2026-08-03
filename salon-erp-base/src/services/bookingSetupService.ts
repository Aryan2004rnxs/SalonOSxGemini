import { supabase } from '../lib/supabase';

/**
 * Data access for the owner/manager "Booking Setup" screen.
 *
 * Every table here was introduced by the booking-portal migrations
 * (docs/migrations/001_booking_portal.sql onward) and every read/write is already
 * scoped by RLS:
 *   - salon_profiles / branch_booking_settings / branch_operating_hours:
 *       SELECT allowed for any staff member of the org; ALL (write) OWNER-only.
 *   - branch_closures: SELECT for staff; INSERT/UPDATE for OWNER or the closure's own
 *       MANAGER; DELETE OWNER-only. Writes go through the create/cancel RPCs below,
 *       which also authorize internally and write the audit trail atomically.
 *   - branch_status_audit: append-only, no client write path needed here.
 *
 * Nothing here bypasses RLS — this file is a thin, typed wrapper, not a trust boundary.
 * The trust boundary is the database (migrations 001-004).
 */

export type GoogleBusinessStatus = 'OPERATIONAL' | 'CLOSED_TEMPORARILY' | 'CLOSED_PERMANENTLY';
export type PublishState = 'DRAFT' | 'PUBLISHED';

export interface SalonProfile {
  branch_id: string;
  org_id: string;
  display_name: string | null;
  tagline: string | null;
  about: string | null;
  public_phone: string | null;
  public_email: string | null;
  whatsapp_number: string | null;
  address_line1: string | null;
  address_line2: string | null;
  landmark: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
  country: string | null;
  latitude: number | null;
  longitude: number | null;
  google_maps_url: string | null;
  google_business_status: GoogleBusinessStatus | null;
  logo_url: string | null;
  cover_image_url: string | null;
  gallery_urls: string[];
  brand_color: string | null;
  instagram_url: string | null;
  facebook_url: string | null;
  website_url: string | null;
  amenities: string[];
  locality: string | null;
  timezone: string;
  is_published: PublishState;
}

export interface BranchBookingSettings {
  branch_id: string;
  org_id: string;
  is_booking_enabled: boolean;
  slot_interval_minutes: 10 | 15 | 20 | 30 | 45 | 60;
  max_concurrent_bookings: number;
  min_advance_minutes: number;
  max_advance_days: number;
  default_service_duration_minutes: number;
  buffer_minutes: number;
  require_otp: boolean;
  max_bookings_per_phone_per_day: number;
  max_active_bookings_per_phone: number;
  cancellation_policy: string | null;
  chair_count: number | null;
  bookings_paused_until: string | null;
  pause_reason: string | null;
  requires_approval: boolean;
  /** Reminder lead time in hours; 0 disables reminders for the branch (migration 012). */
  reminder_lead_hours: number;
  /** How long past start_time a booking waits before it counts as overdue (migration 012). */
  no_show_grace_minutes: number;
  /**
   * Customer self-service permissions (migration 014).
   *
   * Reschedule defaults TRUE and cancellation defaults FALSE, deliberately: moving a booking
   * keeps the customer, while cancelling releases a chair the salon may not refill. A salon
   * that has never thought about it should not silently acquire the second.
   */
  allow_customer_reschedule: boolean;
  allow_customer_cancellation: boolean;
  /** How close to the start time a customer may still change it themselves. */
  customer_change_cutoff_hours: number;
}

export interface OperatingHourRow {
  id: string;
  branch_id: string;
  day_of_week: number; // 0 = Sunday .. 6 = Saturday, matches Postgres EXTRACT(DOW)
  open_time: string; // 'HH:MM:SS'
  close_time: string;
  is_closed: boolean;
}

export interface BranchClosure {
  id: string;
  branch_id: string;
  closure_type: 'TEMPORARY' | 'PERMANENT' | 'HOLIDAY' | 'MAINTENANCE';
  starts_on: string; // 'YYYY-MM-DD'
  ends_on: string | null;
  reason: string | null;
  public_message: string | null;
  push_to_google: boolean;
  is_active: boolean;
  created_at: string;
}

export const AMENITY_OPTIONS = [
  { code: 'AC', label: 'AC' },
  { code: 'PARKING', label: 'Parking' },
  { code: 'CARD_PAYMENT', label: 'Card & UPI' },
  { code: 'WHEELCHAIR_ACCESSIBLE', label: 'Step-free access' },
  { code: 'WIFI', label: 'Wi-Fi' },
  { code: 'KIDS_FRIENDLY', label: 'Good with kids' },
  { code: 'WOMEN_ONLY_AREA', label: 'Women-only area' },
] as const;

const WEEKDAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export function weekdayLabel(dow: number): string {
  return WEEKDAY_LABELS[dow] ?? '';
}

// ---------------------------------------------------------------------------
// Slug (read-only here — assigned/changed only by the DB triggers and
// regenerate_branch_slug() from migration 002c/002d, never written directly)
// ---------------------------------------------------------------------------

export async function fetchBranchSlug(branchId: string): Promise<string | null> {
  const { data, error } = await supabase.from('branches').select('slug').eq('id', branchId).maybeSingle();
  if (error) throw error;
  return (data?.slug as string | null) ?? null;
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

export async function fetchSalonProfile(branchId: string): Promise<SalonProfile | null> {
  const { data, error } = await supabase
    .from('salon_profiles')
    .select('*')
    .eq('branch_id', branchId)
    .maybeSingle();
  if (error) throw error;
  return data as SalonProfile | null;
}

/** Partial update — only send fields the owner actually changed. */
export async function updateSalonProfile(
  branchId: string,
  patch: Partial<Omit<SalonProfile, 'branch_id' | 'org_id'>>
): Promise<void> {
  const { error } = await supabase.from('salon_profiles').update(patch).eq('branch_id', branchId);
  if (error) throw error;
}

/**
 * Publish or unpublish. Separated from the general update so the UI can gate this one
 * action behind an explicit "ready to go live?" confirmation rather than burying it in
 * a generic Save.
 */
export async function setPublishState(branchId: string, state: PublishState): Promise<void> {
  const { error } = await supabase
    .from('salon_profiles')
    .update({ is_published: state })
    .eq('branch_id', branchId);
  if (error) throw error;
}

/**
 * Mints a 15-minute preview token (migration 007) so the owner/manager can see their
 * booking page before publishing it. The RPC re-checks OWNER/MANAGER-of-this-branch
 * itself; this is a thin wrapper, not a trust boundary.
 */
export async function createPreviewToken(branchId: string): Promise<string> {
  const { data, error } = await supabase.rpc('create_booking_preview_token', {
    p_branch_id: branchId,
  });
  if (error) throw error;
  return data as string;
}

// ---------------------------------------------------------------------------
// Booking settings
// ---------------------------------------------------------------------------

export async function fetchBookingSettings(branchId: string): Promise<BranchBookingSettings | null> {
  const { data, error } = await supabase
    .from('branch_booking_settings')
    .select('*')
    .eq('branch_id', branchId)
    .maybeSingle();
  if (error) throw error;
  return data as BranchBookingSettings | null;
}

export async function updateBookingSettings(
  branchId: string,
  patch: Partial<Omit<BranchBookingSettings, 'branch_id' | 'org_id'>>
): Promise<void> {
  const { error } = await supabase
    .from('branch_booking_settings')
    .update(patch)
    .eq('branch_id', branchId);
  if (error) throw error;
}

/**
 * Pause/resume bookings via the RPC (not a direct table write), because
 * set_bookings_pause() also writes the branch_status_audit trail atomically.
 * Pass null to resume immediately.
 */
export async function setBookingsPause(
  branchId: string,
  pausedUntil: string | null,
  reason: string | null
): Promise<void> {
  const { error } = await supabase.rpc('set_bookings_pause', {
    p_branch_id: branchId,
    p_paused_until: pausedUntil,
    p_reason: reason,
  });
  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Operating hours
// ---------------------------------------------------------------------------

export async function fetchOperatingHours(branchId: string): Promise<OperatingHourRow[]> {
  const { data, error } = await supabase
    .from('branch_operating_hours')
    .select('*')
    .eq('branch_id', branchId)
    .order('day_of_week', { ascending: true })
    .order('open_time', { ascending: true });
  if (error) throw error;
  return (data ?? []) as OperatingHourRow[];
}

/**
 * Every branch is seeded with exactly one row per weekday by migration 001's
 * seed_default_operating_hours(). The Hours tab therefore always edits an existing row
 * rather than inserting — split shifts (a second row for the same day) are a
 * Phase-2-of-Phase-2 feature and are intentionally not exposed here yet.
 */
export async function updateOperatingHour(
  id: string,
  patch: Partial<Pick<OperatingHourRow, 'open_time' | 'close_time' | 'is_closed'>>
): Promise<void> {
  const { error } = await supabase.from('branch_operating_hours').update(patch).eq('id', id);
  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Closures
// ---------------------------------------------------------------------------

export async function fetchClosures(branchId: string): Promise<BranchClosure[]> {
  const { data, error } = await supabase
    .from('branch_closures')
    .select('*')
    .eq('branch_id', branchId)
    .eq('is_active', true)
    .order('starts_on', { ascending: true });
  if (error) throw error;
  return (data ?? []) as BranchClosure[];
}

/**
 * Create a closure via create_branch_closure(), which (per migration 002d) also:
 *   - re-checks the caller is OWNER, or MANAGER of exactly this branch
 *   - only an OWNER may create a PERMANENT closure
 *   - mirrors the resulting status onto salon_profiles.google_business_status
 *   - writes branch_status_audit
 * all inside one transaction. A raw INSERT here would skip every one of those.
 */
export async function createClosure(args: {
  branchId: string;
  closureType: BranchClosure['closure_type'];
  startsOn: string;
  endsOn: string | null;
  reason: string | null;
  publicMessage: string | null;
  pushToGoogle: boolean;
}): Promise<string> {
  const { data, error } = await supabase.rpc('create_branch_closure', {
    p_branch_id: args.branchId,
    p_closure_type: args.closureType,
    p_starts_on: args.startsOn,
    p_ends_on: args.endsOn,
    p_reason: args.reason,
    p_public_message: args.publicMessage,
    p_push_to_google: args.pushToGoogle,
  });
  if (error) throw error;
  return data as string;
}

export async function cancelClosure(closureId: string, reason: string | null): Promise<void> {
  const { error } = await supabase.rpc('cancel_branch_closure', {
    p_closure_id: closureId,
    p_reason: reason,
  });
  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Gallery uploads (Supabase Storage)
// ---------------------------------------------------------------------------

const GALLERY_BUCKET = 'salon-media';
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

export function validateImageFile(file: File): string | null {
  if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
    return 'Please choose a JPEG, PNG, or WebP image.';
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return 'Image is too large. Please choose one under 5 MB.';
  }
  return null;
}

/**
 * Uploads to `salon-media/{branchId}/{purpose}-{timestamp}.{ext}` and returns the
 * public URL. `branchId` as the path prefix lets a Storage RLS policy scope access per
 * branch the same way the database policies do, if one is added later.
 */
export async function uploadSalonImage(
  branchId: string,
  file: File,
  purpose: 'logo' | 'cover' | 'gallery'
): Promise<string> {
  const ext = file.name.split('.').pop()?.toLowerCase() || 'jpg';
  const path = `${branchId}/${purpose}-${Date.now()}.${ext}`;

  const { error: uploadError } = await supabase.storage
    .from(GALLERY_BUCKET)
    .upload(path, file, { cacheControl: '3600', upsert: false });
  if (uploadError) throw uploadError;

  const { data } = supabase.storage.from(GALLERY_BUCKET).getPublicUrl(path);
  return data.publicUrl;
}

export async function deleteSalonImage(publicUrl: string): Promise<void> {
  const marker = `/${GALLERY_BUCKET}/`;
  const idx = publicUrl.indexOf(marker);
  if (idx === -1) return; // Not one of ours (e.g. a Google photo URL) — nothing to delete.
  const path = publicUrl.slice(idx + marker.length);
  await supabase.storage.from(GALLERY_BUCKET).remove([path]);
}
