import { signInWithPhoneNumber, RecaptchaVerifier } from 'firebase/auth';
import type { ConfirmationResult } from 'firebase/auth';
import { getFirebaseAuth } from './firebase';
import { supabase } from './supabase';

const AUTH_BRIDGE_URL = import.meta.env.VITE_AUTH_BRIDGE_URL;
const REFRESH_URL = import.meta.env.VITE_AUTH_REFRESH_URL;

let confirmationResult: ConfirmationResult | null = null;
let recaptchaVerifier: RecaptchaVerifier | null = null;

const TOKEN_EXPIRY_KEY = 'salonos-token-expires';
const REFRESH_BUFFER_MS = 5 * 60 * 1000;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Send OTP to Indian phone number via Firebase
 */
export async function sendOtp(phoneNumber: string, recaptchaContainerId: string): Promise<void> {
  if (recaptchaVerifier) {
    recaptchaVerifier.clear();
    recaptchaVerifier = null;
  }

  recaptchaVerifier = new RecaptchaVerifier(getFirebaseAuth(), recaptchaContainerId, {
    size: 'invisible',
    callback: () => {},
    'expired-callback': () => {
      recaptchaVerifier?.clear();
      recaptchaVerifier = null;
    }
  });

  const digits = phoneNumber.replace(/\D/g, '').slice(-10);
  const formatted = `+91${digits}`;

  confirmationResult = await signInWithPhoneNumber(getFirebaseAuth(), formatted, recaptchaVerifier);
}

/**
 * Verify OTP and establish full Supabase session
 */
export async function verifyOtpAndLogin(otpCode: string): Promise<{
  isNewUser: boolean;
  userId: string;
}> {
  if (!confirmationResult) {
    throw new Error('No pending verification. Call sendOtp first.');
  }

  const userCredential = await confirmationResult.confirm(otpCode);
  const firebaseIdToken = await userCredential.user.getIdToken(true);

  const response = await fetch(AUTH_BRIDGE_URL, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${firebaseIdToken}` }
  });

  if (!response.ok) {
    const err = await response.json().catch(() => ({ error: 'Bridge request failed' }));
    throw new Error(err.error || `Auth failed: ${response.status}`);
  }

  const { token, user_id, is_new_user, expires_at } = await response.json();

  // FIX: Provide the token value to satisfy the SDK presence check
  const { error: sessionError } = await supabase.auth.setSession({
    access_token: token,
    refresh_token: token
  });

  if (sessionError) {
    console.error('Failed to establish Supabase session:', sessionError);
    throw new Error(`Failed to establish session: ${sessionError.message}`);
  }

  localStorage.setItem(TOKEN_EXPIRY_KEY, expires_at.toString());
  scheduleTokenRefresh(expires_at);

  confirmationResult = null;

  return { isNewUser: is_new_user, userId: user_id };
}

/**
 * Silently refresh the Supabase JWT using Firebase's still-valid session.
 * Firebase ID tokens last 1 hour and auto-refresh via the SDK.
 * We use the fresh Firebase token to get a new Supabase JWT from our bridge.
 */
export async function refreshSupabaseToken(): Promise<boolean> {
  let firebaseUser;
  try {
    firebaseUser = getFirebaseAuth().currentUser;
  } catch {
    return false;
  }
  if (!firebaseUser) return false;

  try {
    const firebaseIdToken = await firebaseUser.getIdToken(true);

    const response = await fetch(REFRESH_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${firebaseIdToken}` }
    });

    if (!response.ok) return false;

    const { token, expires_at } = await response.json();

    // FIX: Provide the token value to satisfy the SDK presence check
    await supabase.auth.setSession({
      access_token: token,
      refresh_token: token
    });

    localStorage.setItem(TOKEN_EXPIRY_KEY, expires_at.toString());
    scheduleTokenRefresh(expires_at);
    return true;
  } catch {
    return false;
  }
}

/**
 * Schedule automatic token refresh 5 minutes before expiry
 */
function scheduleTokenRefresh(expiresAt: number) {
  if (refreshTimer) clearTimeout(refreshTimer);

  const now = Math.floor(Date.now() / 1000);
  const msUntilRefresh = (expiresAt - now) * 1000 - REFRESH_BUFFER_MS;

  if (msUntilRefresh <= 0) {
    refreshSupabaseToken();
    return;
  }

  refreshTimer = setTimeout(() => {
    refreshSupabaseToken();
  }, msUntilRefresh);
}

/**
 * Restore refresh timer on app restart (if session exists)
 */
export function initTokenRefresh() {
  const expiresAt = parseInt(localStorage.getItem(TOKEN_EXPIRY_KEY) || '0');
  if (expiresAt > 0) {
    const now = Math.floor(Date.now() / 1000);
    if (expiresAt > now) {
      scheduleTokenRefresh(expiresAt);
    }
  }
}

/**
 * Full logout — clears Firebase + Supabase + local state
 */
export async function logout(): Promise<void> {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  try {
    await getFirebaseAuth().signOut();
  } catch {
    // Firebase not initialized — that's fine during logout
  }
  await supabase.auth.signOut();
  localStorage.removeItem(TOKEN_EXPIRY_KEY);
}
