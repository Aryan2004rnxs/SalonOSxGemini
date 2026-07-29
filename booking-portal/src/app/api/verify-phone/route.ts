import { NextResponse } from 'next/server';
import { z } from 'zod';

import { verifyPhoneToken } from '@/lib/firebase-admin';
import { rememberPhone } from '@/lib/phone-session';

export const dynamic = 'force-dynamic';

/**
 * POST /api/verify-phone
 *
 * Exchanges a Firebase ID token for a 30-day remembered-verification cookie.
 *
 * Replaces the old /api/otp/send + /api/otp/verify pair. The SMS round trip now happens
 * client-side against Firebase (which needs reCAPTCHA in the browser), so the server's
 * only job is to verify the resulting token and set the cookie.
 *
 * This is stronger than the previous design: the phone number is cryptographically
 * attested by Google rather than "we found a matching hash in a table", and there is no
 * OTP state of ours to leak or brute-force.
 */

const schema = z.object({
  idToken: z.string().min(20).max(4096),
});

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 });
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'invalid request' }, { status: 400 });
  }

  const result = await verifyPhoneToken(parsed.data.idToken);

  if (!result.ok) {
    // Deliberately vague to the client — the detail is in the server log.
    console.warn('[POST /api/verify-phone] rejected:', result.reason);
    return NextResponse.json(
      { error: 'We could not verify your number. Please try again.' },
      { status: 401 }
    );
  }

  await rememberPhone(result.phone);

  return NextResponse.json(
    { ok: true, phone: result.phone },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
