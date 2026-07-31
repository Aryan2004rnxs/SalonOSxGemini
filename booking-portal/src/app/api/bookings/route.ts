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
    phone,
    customerName: customerName?.trim() || null,
    salonName,
    branchName: branch.branch_name,
    date,
    startTime,
    referenceCode: result.out_reference_code,
    branchId,
    appointmentId: result.out_appointment_id,
    googleMapsUrl: branch.google_maps_url,
    contactNumber: branch.public_phone || branch.whatsapp_number,
  });

  // NEEDS_APPROVAL is returned with out_success = true: the row exists but the salon
  // confirms manually, so the UI must not promise a confirmed slot.
  const needsApproval = result.out_error_code === 'NEEDS_APPROVAL';

  return NextResponse.json({
    ok: true,
    appointmentId: result.out_appointment_id,
    referenceCode: result.out_reference_code,
    needsApproval,
    message: needsApproval ? result.out_error_message : null,
    whatsappDebug: whatsappStatus,
  });
}

/** Fire-and-forget confirmation message. Errors are logged, never thrown. */
async function sendConfirmation(args: {
  phone: string;
  customerName: string | null;
  salonName: string;
  branchName: string;
  date: string;
  startTime: string;
  referenceCode: string | null;
  branchId: string;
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

  try {
    const res = await fetch(`${bridgeUrl.replace(/\/+$/, '')}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ 
        to: args.phone, 
        text, 
        branchId: args.branchId,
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
