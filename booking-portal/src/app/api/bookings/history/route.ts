import { NextResponse } from 'next/server';

import { verifyPhoneToken } from '@/lib/firebase-admin';
import { getCustomerBookings } from '@/lib/manage';
import { rememberPhone } from '@/lib/phone-session';
import { bookingHistoryRequestSchema } from '@/lib/schemas';

export const dynamic = 'force-dynamic';

/**
 * POST /api/bookings/history — every booking for a verified phone number.
 *
 * ============================================================================
 * WHY THIS DEMANDS A FRESH SMS AND THE 30-DAY COOKIE IS NOT ENOUGH
 * ============================================================================
 * /api/bookings accepts either a Firebase token or the remembered `hv_phone` cookie, because
 * that cookie's job is exactly to spare a returning customer an SMS when booking.
 *
 * This endpoint accepts ONLY a fresh Firebase token. The difference is what is being handed
 * over. Booking is a write on the holder's own behalf; a history listing is a read of somebody's
 * pattern of visits — which salons, how often, what they spent. On a shared handset, a resold
 * SIM, or a phone left unlocked on a counter, the cookie would hand that history to whoever is
 * holding the device. A cookie designed to remove friction must not quietly become
 * proof-of-identity for someone's personal record.
 *
 * So: identity is attested by Google on this request, or there is no response. This also keeps
 * phone-session.ts's stated blast radius honest — the cookie still authorises nothing.
 *
 * The phone is taken from the VERIFIED TOKEN, never from the request body, so a caller cannot
 * ask for a number they have not proved they hold.
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 });
  }

  const parsed = bookingHistoryRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'invalid request' }, { status: 400 });
  }

  const verification = await verifyPhoneToken(parsed.data.idToken);

  if (!verification.ok) {
    console.warn('[POST /api/bookings/history] token rejected:', verification.reason);
    return NextResponse.json(
      { error: 'We could not verify your number. Please try again.' },
      { status: 401 }
    );
  }

  const bookings = await getCustomerBookings(verification.phone);

  // Refresh the remembered-verification window as a side effect. Someone who just proved their
  // number should not then be asked again at the point of booking — and this cookie still only
  // ever means "this number was verified", never "this session may read history".
  await rememberPhone(verification.phone);

  return NextResponse.json(
    { ok: true, phone: verification.phone, bookings },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
