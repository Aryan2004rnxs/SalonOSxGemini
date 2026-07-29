import 'server-only';

import { createHmac, timingSafeEqual } from 'node:crypto';
import { cookies } from 'next/headers';

/**
 * Remembered phone verification — a 30-day cookie so a returning customer books
 * without re-doing SMS OTP.
 *
 * ============================================================================
 * WHY THIS IS SAFE
 * ============================================================================
 * The cookie carries a phone number and an expiry, signed with HMAC-SHA256 using a
 * server-only secret. It is:
 *
 *   httpOnly   — JavaScript cannot read it, so XSS cannot exfiltrate it
 *   secure     — HTTPS only in production
 *   sameSite   — 'lax', so it is not sent on cross-site POSTs (CSRF mitigation)
 *   signed     — a forged or edited value fails verification
 *   scoped     — no privileges attached; it only pre-fills the "verified" state
 *
 * The blast radius if one leaked is deliberately small: an attacker could create a
 * booking in that person's name at a salon. They could not read booking history (no
 * such endpoint), could not cancel anything (no such endpoint), and could not reach
 * the staff app (customers have no Supabase identity at all). Compare that with a
 * Firebase refresh token, which is why we discard those instead.
 *
 * ============================================================================
 * WHY 30 DAYS
 * ============================================================================
 * Repeat bookings are the entire point of this product — a salon customer returns
 * every 3–6 weeks. Forcing OTP every visit adds an SMS cost and ~30 seconds of
 * friction to exactly the behaviour we want. 30 days covers a typical return cycle
 * while staying short enough that a shared or lost phone stops working reasonably soon.
 */

const COOKIE_NAME = 'hv_phone';
const MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 30 days

function secret(): string {
  const s = process.env.PHONE_SESSION_SECRET;
  if (!s || s.length < 32) {
    throw new Error(
      'PHONE_SESSION_SECRET must be at least 32 characters. Generate with: openssl rand -hex 32'
    );
  }
  return s;
}

function sign(payload: string): string {
  return createHmac('sha256', secret()).update(payload).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Issue the cookie after a successful Firebase verification.
 * Payload is `phone.expiresAtMs`, signed. No JSON, no encryption — there is nothing
 * secret in it, only something that must not be forged.
 */
export async function rememberPhone(phone: string): Promise<void> {
  const expiresAt = Date.now() + MAX_AGE_SECONDS * 1000;
  const payload = `${phone}.${expiresAt}`;
  const value = `${payload}.${sign(payload)}`;

  const jar = await cookies();
  jar.set(COOKIE_NAME, value, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: MAX_AGE_SECONDS,
  });
}

/**
 * Read the remembered phone, or null if absent, expired, or tampered with.
 * Any failure is treated as "not verified" — the customer simply does OTP again.
 */
export async function getRememberedPhone(): Promise<string | null> {
  const jar = await cookies();
  const raw = jar.get(COOKIE_NAME)?.value;
  if (!raw) return null;

  const parts = raw.split('.');
  if (parts.length !== 3) return null;

  const [phone, expiresAtStr, signature] = parts as [string, string, string];
  const payload = `${phone}.${expiresAtStr}`;

  if (!safeEqual(signature, sign(payload))) return null;

  const expiresAt = Number(expiresAtStr);
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return null;

  // Re-validate the shape even though we signed it — defence against a secret that
  // was reused across an environment where format assumptions differ.
  if (!/^[6-9]\d{9}$/.test(phone)) return null;

  return phone;
}

/**
 * True when the request already carries a valid remembered verification for exactly
 * this number. Checked server-side in /api/bookings, so a client cannot claim it.
 */
export async function hasRememberedPhone(phone: string): Promise<boolean> {
  const remembered = await getRememberedPhone();
  return remembered !== null && remembered === phone;
}

/** Clear the cookie — used by the "not you?" affordance. */
export async function forgetPhone(): Promise<void> {
  const jar = await cookies();
  jar.delete(COOKIE_NAME);
}
