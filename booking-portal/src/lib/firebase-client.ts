'use client';

import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  signInWithPhoneNumber,
  RecaptchaVerifier,
  type Auth,
  type ConfirmationResult,
} from 'firebase/auth';
import { initializeAppCheck, ReCaptchaV3Provider } from 'firebase/app-check';

/**
 * Firebase Phone Auth — CUSTOMER project.
 *
 * ============================================================================
 * WHY THIS IS A SEPARATE FIREBASE PROJECT FROM THE STAFF APP
 * ============================================================================
 * The staff app (hub.hivance.app) uses project `salonos-500214`. Its auth-bridge
 * takes ANY verified phone from that project and creates a Supabase auth user
 * plus a `public.users` row — and App.tsx routes a user with no membership
 * straight to OrgSetupPage, the "create your salon" wizard.
 *
 * So if salon customers verified against the staff project, every customer who
 * booked a haircut could create a salon organisation inside the ERP. That is a
 * privilege-escalation path, not just untidy data.
 *
 * Two separate projects makes the isolation STRUCTURAL rather than conditional:
 * admin.auth().verifyIdToken() rejects a token minted by a different project
 * outright, so no forgotten `if` can bridge the two audiences.
 *
 * ============================================================================
 * FIREBASE IS A VERIFICATION ORACLE HERE, NOT AN IDENTITY PROVIDER
 * ============================================================================
 * We use it to answer one question — "is this person holding this SIM?" — then
 * discard the token. Customers NEVER become Supabase auth users. Their durable
 * identity is `public.customers (org_id, phone_number)`, which create_booking()
 * upserts. That is per-org by design: a customer of one salon is not implicitly
 * a customer of another.
 *
 * The NEXT_PUBLIC_ config values below are safe to expose. Firebase client keys
 * are public identifiers, not secrets — access is controlled by authorised
 * domains, App Check, and Security Rules. The Admin credentials (server-only)
 * are the actual secret, and they live in firebase-admin.ts.
 */

const config = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};

export function isFirebaseConfigured(): boolean {
  return Boolean(config.apiKey && config.authDomain && config.projectId);
}

let cachedApp: FirebaseApp | null = null;
let appCheckInitialized = false;

/**
 * App Check attests that Phone Auth calls come from our actual site, not a script
 * replaying our public config from a different origin. It sits in front of the
 * reCAPTCHA-per-send verifier below — that one stops a single bot from mass-sending
 * SMS, this one stops abuse from a cloned page. See FIREBASE_SETUP.md Step 6: it stays
 * in monitor mode (no enforcement) until traffic looks normal, so start it even before
 * enforcement is switched on in the console.
 *
 * No-ops if the site key isn't set — local/preview environments should keep working
 * without one, and enforcement being off means nothing actually depends on this yet.
 */
function ensureAppCheck(app: FirebaseApp): void {
  if (appCheckInitialized) return;
  appCheckInitialized = true;

  const siteKey = process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY;
  if (!siteKey) return;

  if (process.env.NODE_ENV !== 'production') {
    // Lets `next dev` / previews pass App Check once enforcement is on, without a real
    // reCAPTCHA attestation. Firebase prints a debug token to the console on first run —
    // register it under App Check → Manage debug tokens. Never set in production.
    (self as typeof self & { FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean }).FIREBASE_APPCHECK_DEBUG_TOKEN =
      true;
  }

  initializeAppCheck(app, {
    provider: new ReCaptchaV3Provider(siteKey),
    isTokenAutoRefreshEnabled: true,
  });
}

function getApp(): FirebaseApp {
  if (cachedApp) {
    ensureAppCheck(cachedApp);
    return cachedApp;
  }
  if (!isFirebaseConfigured()) {
    throw new Error(
      'Firebase is not configured. Set NEXT_PUBLIC_FIREBASE_* in your environment.'
    );
  }
  // Reuse an existing app across Fast Refresh / re-renders rather than re-initialising.
  cachedApp = getApps()[0] ?? initializeApp(config);
  ensureAppCheck(cachedApp);
  return cachedApp;
}

function getAuthInstance(): Auth {
  const auth = getAuth(getApp());
  // Firebase decides SMS language from this. Indian numbers get English copy.
  auth.languageCode = 'en';
  return auth;
}

let verifier: RecaptchaVerifier | null = null;
let confirmation: ConfirmationResult | null = null;

/**
 * Create the invisible reCAPTCHA. Firebase requires it for phone auth — it is the
 * bot protection that stops someone burning your SMS quota.
 *
 * Rendered ahead of the click so the first tap has no visible delay.
 */
export function initRecaptcha(containerId: string): void {
  clearRecaptcha();
  verifier = new RecaptchaVerifier(getAuthInstance(), containerId, {
    size: 'invisible',
    callback: () => {},
    'expired-callback': () => clearRecaptcha(),
  });
  // Fire and forget: a render failure surfaces on the actual send attempt.
  void verifier.render().catch(() => {});
}

export function clearRecaptcha(): void {
  try {
    verifier?.clear();
  } catch {
    // Already torn down — nothing to do.
  }
  verifier = null;
}

export type SendResult = { ok: true } | { ok: false; code: string; message: string };

/** Send the SMS code. `phone` is 10 digits; +91 is added here. */
export async function sendSmsCode(phone: string, containerId: string): Promise<SendResult> {
  try {
    if (!verifier) initRecaptcha(containerId);
    const e164 = `+91${phone.replace(/\D/g, '').slice(-10)}`;
    confirmation = await signInWithPhoneNumber(getAuthInstance(), e164, verifier!);
    return { ok: true };
  } catch (err) {
    // A failed attempt can leave the reCAPTCHA in a state that rejects the next
    // send, so always rebuild it.
    clearRecaptcha();
    return { ok: false, ...describeError(err) };
  }
}

export type VerifyResult =
  | { ok: true; idToken: string }
  | { ok: false; code: string; message: string };

/**
 * Confirm the code and return the Firebase ID token.
 *
 * The token goes to our server, which verifies it with the Admin SDK and reads the
 * phone number from it. We sign the user out immediately afterwards: there is no
 * reason to keep a Firebase session in the browser once the number is attested,
 * and not keeping one means nothing to steal.
 */
export async function verifySmsCode(code: string): Promise<VerifyResult> {
  if (!confirmation) {
    return {
      ok: false,
      code: 'no-pending-code',
      message: 'Request a new code and try again.',
    };
  }
  try {
    const credential = await confirmation.confirm(code);
    const idToken = await credential.user.getIdToken(true);
    confirmation = null;

    // Drop the client-side session — the server has what it needs.
    try {
      await getAuthInstance().signOut();
    } catch {
      // Non-fatal.
    }

    return { ok: true, idToken };
  } catch (err) {
    return { ok: false, ...describeError(err) };
  }
}

/**
 * Firebase error codes → copy a customer can act on.
 * Never surface the raw code: "auth/invalid-verification-code" means nothing to them.
 */
function describeError(err: unknown): { code: string; message: string } {
  const code = (err as { code?: string })?.code ?? 'unknown';

  const messages: Record<string, string> = {
    'auth/invalid-phone-number': 'That number doesn’t look right. Check and try again.',
    'auth/invalid-verification-code': 'That code isn’t correct. Check the SMS and try again.',
    'auth/code-expired': 'That code has expired. Request a new one.',
    'auth/too-many-requests':
      'Too many attempts. Please wait a few minutes before trying again.',
    'auth/quota-exceeded': 'We can’t send codes right now. Please call the salon to book.',
    'auth/captcha-check-failed': 'Security check failed. Reload the page and try again.',
    'auth/missing-phone-number': 'Enter your mobile number first.',
    'auth/network-request-failed': 'No connection. Check your network and try again.',
    'auth/operation-not-allowed':
      'Phone sign-in isn’t enabled for this site. Please call the salon.',
  };

  return {
    code,
    message: messages[code] ?? 'We couldn’t verify your number. Please try again.',
  };
}
