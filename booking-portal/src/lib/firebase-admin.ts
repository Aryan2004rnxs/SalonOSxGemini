import 'server-only';

import { cert, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

/**
 * Server-side Firebase Admin — verifies customer phone tokens.
 *
 * This is the trust boundary for phone verification. The browser sends an ID token;
 * this module proves it was minted by OUR customer project, is unexpired, and carries
 * a verified phone number. Everything else in the booking request is untrusted.
 *
 * Crucially, verifyIdToken() checks the token's `aud`/`iss` against THIS project. A
 * token from the staff project (salonos-500214) is rejected outright, which is what
 * keeps the two audiences structurally separate rather than separated by convention.
 */

let cachedApp: App | null = null;

/**
 * Credentials come from a service-account JSON blob in FIREBASE_ADMIN_CREDENTIALS.
 * Accepts either raw JSON or base64 — Vercel's env UI mangles multi-line values, so
 * base64 is the safer way to store it there.
 */
function loadCredentials(): { projectId: string; clientEmail: string; privateKey: string } {
  const raw = process.env.FIREBASE_ADMIN_CREDENTIALS;
  if (!raw) {
    throw new Error(
      'FIREBASE_ADMIN_CREDENTIALS is not set. See .env.example and FIREBASE_SETUP.md.'
    );
  }

  let json: string = raw.trim();
  if (!json.startsWith('{')) {
    // Assume base64.
    try {
      json = Buffer.from(json, 'base64').toString('utf8');
    } catch {
      throw new Error('FIREBASE_ADMIN_CREDENTIALS is neither valid JSON nor base64.');
    }
  }

  let parsed: Record<string, string>;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('FIREBASE_ADMIN_CREDENTIALS could not be parsed as JSON.');
  }

  const projectId = parsed.project_id;
  const clientEmail = parsed.client_email;
  // Env vars flatten newlines to the literal two characters \n; restore them or the
  // PEM key is invalid.
  const privateKey = parsed.private_key?.replace(/\\n/g, '\n');

  if (!projectId || !clientEmail || !privateKey) {
    throw new Error(
      'FIREBASE_ADMIN_CREDENTIALS is missing project_id, client_email or private_key.'
    );
  }

  return { projectId, clientEmail, privateKey };
}

function getAdminApp(): App {
  if (cachedApp) return cachedApp;

  const existing = getApps();
  if (existing.length > 0) {
    cachedApp = existing[0]!;
    return cachedApp;
  }

  const { projectId, clientEmail, privateKey } = loadCredentials();

  // Guard against the worst misconfiguration: pointing the customer portal at the
  // staff Firebase project, which would re-merge the two audiences.
  const staffProject = process.env.STAFF_FIREBASE_PROJECT_ID ?? 'salonos-500214';
  if (projectId === staffProject) {
    throw new Error(
      `FATAL: booking portal is configured with the STAFF Firebase project ` +
        `("${projectId}"). Customers must use a separate project so they cannot obtain ` +
        `tokens the staff app accepts. See FIREBASE_SETUP.md.`
    );
  }

  cachedApp = initializeApp({ credential: cert({ projectId, clientEmail, privateKey }) });
  return cachedApp;
}

export type PhoneVerification =
  | { ok: true; phone: string }
  | { ok: false; reason: string };

/**
 * Verify a customer's Firebase ID token and extract the phone number.
 *
 * `checkRevoked: true` costs an extra round trip but catches a token revoked between
 * issuance and use. Worth it for a write path.
 *
 * Returns the phone as 10 digits (no +91) to match appointments.customer_phone and the
 * CHECK constraint on it.
 */
export async function verifyPhoneToken(idToken: string): Promise<PhoneVerification> {
  if (!idToken || typeof idToken !== 'string' || idToken.length < 20) {
    return { ok: false, reason: 'missing or malformed token' };
  }

  try {
    const decoded = await getAuth(getAdminApp()).verifyIdToken(idToken, true);

    const e164 = decoded.phone_number;
    if (!e164) {
      // Token is valid but was not minted by a phone sign-in.
      return { ok: false, reason: 'token carries no verified phone number' };
    }

    const digits = e164.replace(/\D/g, '');
    // Indian numbers arrive as +919876543210 → strip the 91 country code.
    const local = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;

    if (!/^[6-9]\d{9}$/.test(local)) {
      return { ok: false, reason: `unsupported phone format: ${e164}` };
    }

    return { ok: true, phone: local };
  } catch (err) {
    const code = (err as { code?: string })?.code ?? 'unknown';
    console.error('[verifyPhoneToken] rejected', { code });
    return { ok: false, reason: `token verification failed (${code})` };
  }
}

export function isFirebaseAdminConfigured(): boolean {
  return Boolean(process.env.FIREBASE_ADMIN_CREDENTIALS);
}
