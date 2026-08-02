import { NextResponse } from 'next/server';

import { verifyPhoneToken } from '@/lib/firebase-admin';
import { hasRememberedPhone, rememberPhone } from '@/lib/phone-session';
import { createBookingRequestSchema } from '@/lib/schemas';
import { getSalonBySlug, getServices, salonDisplayName } from '@/lib/salon';
import { getServiceClient } from '@/lib/supabase-server';
import { formatDateLong, formatTime } from '@/lib/dates';
import type { CreateBookingResult, SelectedService } from '@/lib/types';

export const dynamic = 'force-dynamic';

/**
 * POST /api/bookings — create the appointment.
 *
 * Trust model: the client sends service IDs, a date, a time and a phone. Everything with
 * consequences is re-derived server-side:
 *
 *   • Prices and durations are re-fetched from catalog_items, never taken from the body.
 *     A tampered price cannot reach appointments.estimated_total.
 *   • Phone ownership is proved one of two ways, BOTH checked server-side:
 *       1. a fresh Firebase ID token in this request, or
 *       2. a valid 30-day remembered-verification cookie for exactly this number.
 *     A client cannot assert "already verified" — the cookie is httpOnly and signed.
 *   • Slot validity, capacity, closures, pauses and per-phone limits are all enforced
 *     inside create_booking() under an advisory lock, so two simultaneous requests
 *     cannot both take the last chair.
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 });
  }

  const parsed = createBookingRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid request', details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const {
    slug,
    branchId,
    date,
    startTime,
    phone,
    customerName,
    serviceIds,
    customerNotes,
    firebaseIdToken,
    intendedOfferId,
  } = parsed.data;

  // 1. Resolve and authorize the salon/branch pair.
  const salon = await getSalonBySlug(slug);
  if (!salon) {
    return NextResponse.json({ error: 'salon not found' }, { status: 404 });
  }

  const branch = salon.branches.find((b) => b.branch_id === branchId);
  if (!branch) {
    return NextResponse.json({ error: 'branch does not belong to this salon' }, { status: 403 });
  }

  if (!branch.is_booking_enabled || (salon.extras && !salon.extras.is_accepting_bookings)) {
    return NextResponse.json(
      {
        error:
          salon.extras?.pause_reason ?? 'This salon is not accepting online bookings right now.',
        code: 'NOT_ACCEPTING',
      },
      { status: 409 }
    );
  }

  // 2. Prove the customer owns this number, if the salon requires it.
  //
  //    Accepts either a fresh Firebase token or the remembered-verification cookie.
  //    A fresh token wins and also refreshes the 30-day window, so an active customer
  //    is never asked twice in a row.
  let phoneVerified = false;

  if (branch.require_otp) {
    if (firebaseIdToken) {
      const verification = await verifyPhoneToken(firebaseIdToken);
      if (!verification.ok) {
        console.warn('[POST /api/bookings] token rejected:', verification.reason);
        return NextResponse.json(
          { error: 'We could not verify your number. Please try again.', code: 'PHONE_NOT_VERIFIED' },
          { status: 403 }
        );
      }
      // The token's phone is authoritative; a mismatch means the body was tampered with.
      if (verification.phone !== phone) {
        return NextResponse.json(
          { error: 'The verified number does not match this booking.', code: 'PHONE_MISMATCH' },
          { status: 403 }
        );
      }
      phoneVerified = true;
      await rememberPhone(verification.phone);
    } else {
      phoneVerified = await hasRememberedPhone(phone);
    }

    if (!phoneVerified) {
      return NextResponse.json(
        { error: 'Please verify your phone number first.', code: 'PHONE_NOT_VERIFIED' },
        { status: 403 }
      );
    }
  }

  // 3. Rebuild the service snapshot from authoritative rows. Client-supplied prices and
  //    durations are discarded entirely.
  const catalog = await getServices(branchId);
  const catalogById = new Map(catalog.map((s) => [s.id, s]));

  const services: SelectedService[] = [];
  for (const id of serviceIds) {
    const found = catalogById.get(id);
    if (!found) {
      return NextResponse.json(
        { error: 'One of the selected services is no longer available.', code: 'SERVICE_UNAVAILABLE' },
        { status: 409 }
      );
    }
    services.push({
      id: found.id,
      name: found.name,
      default_price: found.default_price,
      duration_minutes: found.duration_minutes,
    });
  }

  // Deduplicate: the same service twice would double the duration and misprice the slot.
  const uniqueServices = Array.from(new Map(services.map((s) => [s.id, s])).values());

  // 4. Create the booking. All remaining validation lives in the RPC.
  //
  //    p_intended_offer_id records the offer the customer was shown so staff see it at
  //    billing. It is NOT applied here and does NOT reduce estimated_total: the RPC
  //    re-checks eligibility (offer_is_eligible_for) and stores NULL if it fails, so an
  //    offer id belonging to another salon is silently dropped rather than honoured.
  const supabase = getServiceClient();
  const { data, error } = await supabase.rpc('create_booking', {
    p_branch_id: branchId,
    p_date: date,
    p_start_time: startTime,
    p_customer_phone: phone,
    p_customer_name: customerName?.trim() || null,
    p_services: uniqueServices,
    p_customer_notes: customerNotes?.trim() || null,
    p_source: 'PUBLIC_PORTAL',
    p_is_phone_verified: true,
    p_intended_offer_id: intendedOfferId ?? null,
  });

  if (error) {
    console.error('[POST /api/bookings] rpc failed', error.message);
    return NextResponse.json(
      { error: 'Could not complete the booking. Please try again.' },
      { status: 500 }
    );
  }

  const rows = (data ?? []) as CreateBookingResult[];
  const result = rows[0];

  if (!result || !result.out_success) {
    // Genuine conflicts (slot taken, limits hit) rather than server faults.
    const code = result?.out_error_code ?? 'BOOKING_FAILED';
    const status = code === 'SLOT_UNAVAILABLE' ? 409 : 400;
    return NextResponse.json(
      { error: result?.out_error_message ?? 'Could not complete the booking.', code },
      { status }
    );
  }

  // (No verification to burn: the 30-day cookie is deliberately reusable, which is the
  //  whole point of remembering it. Abuse is bounded by create_booking()'s per-phone
  //  daily and active-booking limits instead.)

  // 6. Confirmation WhatsApp.
  // We MUST await this because Vercel serverless functions instantly freeze execution
  // when the response is returned, which kills fire-and-forget promises.
  const salonName = salonDisplayName(branch);
  const whatsappStatus = await sendConfirmation({
    customerName: customerName?.trim() || null,
    salonName,
    branchName: branch.branch_name,
    date,
    startTime,
    referenceCode: result.out_reference_code,
    appointmentId: result.out_appointment_id,
    googleMapsUrl: branch.google_maps_url,
    contactNumber: branch.public_phone || branch.whatsapp_number,
  });

  // NEEDS_APPROVAL is returned with out_success = true: the row exists but the salon
  // confirms manually, so the UI must not promise a confirmed slot.
  const needsApproval = result.out_error_code === 'NEEDS_APPROVAL';

  /**
   * Whether the offer actually landed on the row.
   *
   * create_booking() re-checks the offer through offer_is_eligible_for() and silently
   * stores NULL if it no longer holds — the right call, because a campaign that ended
   * while someone was picking a time must not fail a booking they have already made. But
   * silent on the database side cannot mean silent on the screen: the confirmation would
   * otherwise print "−₹1,200" for a discount no longer on the appointment, and the
   * customer would arrive expecting money off that the counter knows nothing about.
   *
   * Read back rather than inferred, so the ticket states what the appointment says.
   */
  let offerHeld = false;
  if (intendedOfferId && result.out_appointment_id) {
    const { data: row } = await supabase
      .from('appointments')
      .select('intended_campaign_offer_id')
      .eq('id', result.out_appointment_id)
      .maybeSingle();
    offerHeld = row?.intended_campaign_offer_id === intendedOfferId;
  }

  return NextResponse.json({
    ok: true,
    appointmentId: result.out_appointment_id,
    referenceCode: result.out_reference_code,
    needsApproval,
    offerHeld,
    message: needsApproval ? result.out_error_message : null,
  });
}

/**
 * Fire-and-forget confirmation message. Errors are logged, never thrown.
 *
 * Note what is absent: no phone, no branch id. The bridge reads both off the appointment
 * row identified by `appointmentId`, so this function cannot influence who gets messaged or
 * whose wallet pays — see the body comment for why that matters.
 */
async function sendConfirmation(args: {
  customerName: string | null;
  salonName: string;
  branchName: string;
  date: string;
  startTime: string;
  referenceCode: string | null;
  appointmentId: string | null;
  googleMapsUrl?: string | null;
  contactNumber?: string | null;
}): Promise<any> {
  const bridgeUrl = process.env.WHATSAPP_BRIDGE_URL;
  if (!bridgeUrl) return { success: false, error: 'NO_BRIDGE_URL' };

  const greeting = args.customerName ? `Hi ${args.customerName}` : 'Hi';
  let text =
    `${greeting}, your booking at ${args.salonName} is confirmed.\n\n` +
    `Date: ${formatDateLong(args.date)}\n` +
    `Time: ${formatTime(args.startTime)}\n`;
    
  if (args.referenceCode) {
    text += `Reference: ${args.referenceCode}\n`;
  }
  
  if (args.googleMapsUrl) {
    text += `\nDirections: ${args.googleMapsUrl}\n`;
  }
  
  text += `\nTo reschedule or cancel, please contact the salon`;
  if (args.contactNumber) {
    text += ` at ${args.contactNumber}`;
  }
  text += `.\n\nSee you soon!\n\nReply STOP to unsubscribe.`;

  /**
   * The shared secret the bridge authenticates this call with.
   *
   * No fallback literal. The previous `|| 'salonos-internal-bridge-key'` meant that if the
   * variable was ever missing in production, the portal happily authenticated with a string
   * published in the repository — and the bridge, which had the same default, accepted it.
   * A missing secret now fails this one send instead of silently downgrading the whole
   * trust boundary to a known value.
   */
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;
  if (!serviceKey) {
    console.error('[sendConfirmation] INTERNAL_SERVICE_KEY is not set; refusing to call the bridge');
    return { success: false, error: 'NO_SERVICE_KEY' };
  }

  if (!args.appointmentId) {
    // The bridge derives the branch and the recipient from this id, so there is nothing
    // for it to authorise without one.
    console.error('[sendConfirmation] no appointmentId; cannot dispatch');
    return { success: false, error: 'NO_APPOINTMENT_ID' };
  }

  try {
    const timestamp = Date.now().toString();

    const res = await fetch(`${bridgeUrl.replace(/\/+$/, '')}/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': serviceKey,
        'X-Timestamp': timestamp
      },
      body: JSON.stringify({
        /*
         * The branch and the recipient phone are NOT sent.
         *
         * The bridge reads both from the appointment row instead. Sending them would mean a
         * leaked service key could name any branch (debiting that salon's wallet) and any
         * number (redirecting a paid message). The appointment id is a claim the bridge can
         * verify against the database; a branch id in a request body is not.
         */
        appointmentId: args.appointmentId,
        text,
        messageType: 'booking_confirmation',
        templateVariables: [
          args.customerName || 'Customer',
          args.salonName,
          formatDateLong(args.date),
          formatTime(args.startTime),
          args.referenceCode || '-',
          args.googleMapsUrl || '-',
          args.contactNumber || '-'
        ]
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      console.error('[sendConfirmation] bridge returned', res.status, {
        appointmentId: args.appointmentId,
      });
      return { success: false, error: `HTTP ${res.status}` };
    }

    // Record that the customer was notified, so staff can see it and the reminder job
    // does not double-message.
    const supabase = getServiceClient();
    await supabase
      .from('appointments')
      .update({ confirmation_sent_at: new Date().toISOString() })
      .eq('id', args.appointmentId);
  } catch (err: any) {
    console.error('[sendConfirmation] failed', err);
    return { success: false, error: err.message || String(err) };
  }
  return { success: true };
}
