import { z } from 'zod';

/**
 * Request validation for every Route Handler.
 *
 * Because the portal talks to Supabase with the service role (which bypasses RLS),
 * these schemas are the primary input boundary. Anything not matched here never
 * reaches the database.
 */

const slugSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'invalid slug');

const uuidSchema = z.string().uuid();

const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD')
  .refine((v) => {
    // Reject impossible calendar dates like 2026-02-30.
    const [y, m, d] = v.split('-').map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d!));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
  }, 'not a real calendar date');

const timeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/, 'time must be HH:MM:SS');

/** 10-digit Indian mobile, starting 6–9. Matches the DB CHECK on customer_phone. */
const phoneSchema = z
  .string()
  .transform((v) => {
    const digits = v.replace(/\D/g, '');
    return digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  })
  .refine((v) => /^[6-9]\d{9}$/.test(v), 'enter a valid 10-digit mobile number');

export const availabilityRequestSchema = z.object({
  slug: slugSchema,
  branchId: uuidSchema,
  date: dateSchema,
  // Total duration of the chosen services, so the engine can size the slot correctly.
  durationMinutes: z.number().int().min(5).max(600).nullable().optional(),
});

export const verifyPhoneRequestSchema = z.object({
  idToken: z.string().min(20).max(4096),
});

/**
 * A service as submitted by the client.
 *
 * ⚠️ These values are NOT trusted. The handler re-fetches the authoritative service rows
 * from the database by id and rebuilds the snapshot server-side, so a tampered price or
 * duration in the request body is discarded. The ids are the only meaningful input.
 */
export const selectedServiceSchema = z.object({
  id: uuidSchema,
  name: z.string().max(200).optional(),
  default_price: z.number().nonnegative().optional(),
  duration_minutes: z.number().int().positive().optional(),
});

export const createBookingRequestSchema = z.object({
  slug: slugSchema,
  branchId: uuidSchema,
  date: dateSchema,
  startTime: timeSchema,
  phone: phoneSchema,
  customerName: z.string().trim().max(120).optional().or(z.literal('')),
  serviceIds: z.array(uuidSchema).min(1, 'choose at least one service').max(15),
  customerNotes: z.string().trim().max(500).optional().or(z.literal('')),
  /**
   * Firebase ID token from a just-completed SMS verification.
   *
   * Optional: a returning customer inside the 30-day window has no token and is
   * authorised by the signed httpOnly cookie instead. When present it takes precedence,
   * and the phone in the token must match `phone` above.
   */
  firebaseIdToken: z.string().min(20).max(4096).optional(),
  /**
   * The offer the customer was shown, recorded so staff can apply it at the counter.
   *
   * ⚠️ Not trusted, and not a price. create_booking() re-checks eligibility against this
   * branch and this customer (offer_is_eligible_for, migration 009) and stores NULL if the
   * check fails — so submitting another salon's offer id changes nothing. It never affects
   * estimated_total either: the recorded amount is always the full price.
   */
  intendedOfferId: uuidSchema.optional(),
});

export type AvailabilityRequest = z.infer<typeof availabilityRequestSchema>;
export type VerifyPhoneRequest = z.infer<typeof verifyPhoneRequestSchema>;
export type CreateBookingRequest = z.infer<typeof createBookingRequestSchema>;
