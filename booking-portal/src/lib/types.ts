/**
 * Shapes returned by the database RPCs. These mirror the RETURNS TABLE columns in
 * migrations 001–003 exactly; if you change a function signature there, change it here.
 */

/** get_public_salon_by_slug() — one row per bookable branch. */
export interface SalonRow {
  kind: 'BRANCH' | 'ORG';
  branch_id: string;
  org_id: string;
  slug: string;
  org_name: string;
  branch_name: string;
  display_name: string | null;
  tagline: string | null;
  about: string | null;
  salon_type: string | null;
  public_phone: string | null;
  whatsapp_number: string | null;
  address_line1: string | null;
  address_line2: string | null;
  landmark: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
  latitude: number | null;
  longitude: number | null;
  google_maps_url: string | null;
  google_rating: number | null;
  google_review_count: number | null;
  google_photos: unknown;
  logo_url: string | null;
  cover_image_url: string | null;
  gallery_urls: unknown;
  brand_color: string | null;
  instagram_url: string | null;
  facebook_url: string | null;
  website_url: string | null;
  amenities: string[] | null;
  is_booking_enabled: boolean;
  cancellation_policy: string | null;
  require_otp: boolean;
  max_advance_days: number;
  slot_interval_minutes: number;
}

/** get_public_salon_extras() — the 002a columns. */
export interface SalonExtras {
  locality: string | null;
  timezone: string;
  chair_count: number | null;
  google_business_status: string | null;
  is_accepting_bookings: boolean;
  pause_reason: string | null;
  requires_approval: boolean;
}

/** get_public_services() */
export interface ServiceRow {
  id: string;
  name: string;
  default_price: number;
  duration_minutes: number;
}

/** get_branch_availability() */
export interface SlotRow {
  slot_time: string; // 'HH:MM:SS'
  slot_end_time: string;
  is_available: boolean;
  booked_count: number;
  capacity: number;
  unavailable_reason: 'TOO_SOON' | 'FULL' | null;
}

/** get_day_status() — explains WHY a day has no slots. */
export interface DayStatus {
  is_open: boolean;
  status_code:
    | 'OPEN'
    | 'WEEKLY_OFF'
    | 'HOLIDAY'
    | 'PAUSED'
    | 'CLOSED_TEMPORARILY'
    | 'CLOSED_PERMANENTLY'
    | 'BOOKING_DISABLED'
    | 'NOT_BOOKABLE'
    | 'PAST_DATE'
    | 'TOO_FAR_AHEAD';
  public_message: string | null;
  reopens_on: string | null;
}

/** create_booking() — note the out_ prefixes, which avoid column-name collisions. */
export interface CreateBookingResult {
  out_appointment_id: string | null;
  out_reference_code: string | null;
  out_success: boolean;
  out_error_code: string | null;
  out_error_message: string | null;
}

/** A service as staged in the wizard, and as snapshotted into appointments.services. */
export interface SelectedService {
  id: string;
  name: string;
  default_price: number;
  duration_minutes: number;
}

/** Resolved salon page data: the branch plus, for an org slug, its sibling branches. */
export interface ResolvedSalon {
  kind: 'BRANCH' | 'ORG';
  primary: SalonRow;
  branches: SalonRow[];
  extras: SalonExtras | null;
}
