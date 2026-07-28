import { signInWithPhoneNumber, RecaptchaVerifier, onAuthStateChanged } from 'firebase/auth';
import type { ConfirmationResult, User } from 'firebase/auth';
import { getFirebaseAuth } from './firebase';
import { supabase } from './supabase';

const AUTH_BRIDGE_URL = "https://asia-south1-salonos-500214.cloudfunctions.net/handlePhoneAuthBridge";
const REFRESH_URL = "https://asia-south1-salonos-500214.cloudfunctions.net/handleTokenRefresh";

let confirmationResult: ConfirmationResult | null = null;
let recaptchaVerifier: RecaptchaVerifier | null = null;

const TOKEN_EXPIRY_KEY = 'hivance-token-expires';
const REFRESH_BUFFER_MS = 30 * 60 * 1000; // 30 minutes buffer (for 48h token)
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let foregroundInterval: ReturnType<typeof setInterval> | null = null;

/**
 * Pre-render the invisible reCAPTCHA verifier so it's ready before the user clicks.
 * Call this on LoginPage mount.
 */
export function initRecaptcha(containerId: string): void {
  if (recaptchaVerifier) {
    recaptchaVerifier.clear();
    recaptchaVerifier = null;
  }

  recaptchaVerifier = new RecaptchaVerifier(getFirebaseAuth(), containerId, {
    size: 'invisible',
    callback: () => {},
    'expired-callback': () => {
      recaptchaVerifier?.clear();
      recaptchaVerifier = null;
    }
  });

  recaptchaVerifier.render().catch(() => {});
}

/**
 * Send OTP to Indian phone number via Firebase.
 * Expects initRecaptcha to have been called already.
 */
export async function sendOtp(phoneNumber: string, recaptchaContainerId: string): Promise<void> {
  if (!recaptchaVerifier) {
    initRecaptcha(recaptchaContainerId);
  }

  const digits = phoneNumber.replace(/\D/g, '').slice(-10);
  const formatted = `+91${digits}`;

  confirmationResult = await signInWithPhoneNumber(getFirebaseAuth(), formatted, recaptchaVerifier!);
}

/**
 * Verify OTP and establish full Supabase session.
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

  const { error: sessionError } = await supabase.auth.setSession({
    access_token: token,
    refresh_token: token
  });

  if (sessionError) {
    throw new Error(`Failed to establish session: ${sessionError.message}`);
  }

  localStorage.setItem(TOKEN_EXPIRY_KEY, expires_at.toString());
  scheduleTokenRefresh(expires_at);

  confirmationResult = null;

  return { isNewUser: is_new_user, userId: user_id };
}

/**
 * Wait for Firebase to load its persisted auth state.
 * Resolves with the user (or null) once Firebase has initialized.
 */
function waitForFirebaseUser(timeoutMs: number): Promise<User | null> {
  const auth = getFirebaseAuth();

  if (auth.currentUser) {
    return Promise.resolve(auth.currentUser);
  }

  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      unsubscribe();
      resolve(null);
    }, timeoutMs);

    const unsubscribe = onAuthStateChanged(auth, (user) => {
      clearTimeout(timeout);
      unsubscribe();
      resolve(user);
    });
  });
}

/**
 * Silently refresh the Supabase JWT using Firebase's session context.
 */
export async function refreshSupabaseToken(): Promise<boolean> {
  const firebaseUser = await waitForFirebaseUser(4000);
  if (!firebaseUser) return false;

  try {
    const firebaseIdToken = await firebaseUser.getIdToken(true);

    const response = await fetch(REFRESH_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${firebaseIdToken}` }
    });

    if (!response.ok) return false;

    const { token, expires_at } = await response.json();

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

function scheduleTokenRefresh(expiresAt: number) {
  if (refreshTimer) clearTimeout(refreshTimer);

  const now = Math.floor(Date.now() / 1000);
  const msUntilRefresh = (expiresAt - now) * 1000 - REFRESH_BUFFER_MS;

  if (msUntilRefresh <= 0) {
    refreshSupabaseToken();
    return;
  }

  // Cap setTimeout at 4 hours to avoid mobile OS killing long timers
  const cappedMs = Math.min(msUntilRefresh, 4 * 60 * 60 * 1000);

  refreshTimer = setTimeout(() => {
    refreshSupabaseToken();
  }, cappedMs);
}

function shouldRefresh(): boolean {
  const expiresAt = parseInt(localStorage.getItem(TOKEN_EXPIRY_KEY) || '0');
  if (expiresAt <= 0) return false;
  const now = Math.floor(Date.now() / 1000);
  const remainingMs = (expiresAt - now) * 1000;
  return remainingMs <= REFRESH_BUFFER_MS;
}

function isTokenExpired(): boolean {
  const expiresAt = parseInt(localStorage.getItem(TOKEN_EXPIRY_KEY) || '0');
  if (expiresAt <= 0) return true;
  const now = Math.floor(Date.now() / 1000);
  return expiresAt <= now;
}

export function initTokenRefresh() {
  const expiresAt = parseInt(localStorage.getItem(TOKEN_EXPIRY_KEY) || '0');
  if (expiresAt > 0) {
    if (isTokenExpired()) {
      setTimeout(() => { refreshSupabaseToken(); }, 0);
    } else if (shouldRefresh()) {
      setTimeout(() => { refreshSupabaseToken(); }, 0);
    } else {
      scheduleTokenRefresh(expiresAt);
    }
  }

  // Foreground periodic check every 5 minutes
  if (foregroundInterval) clearInterval(foregroundInterval);
  foregroundInterval = setInterval(() => {
    if (document.visibilityState === 'visible' && shouldRefresh()) {
      refreshSupabaseToken();
    }
  }, 5 * 60 * 1000);

  document.addEventListener('visibilitychange', handleVisibilityRefresh);
}

function handleVisibilityRefresh() {
  if (document.visibilityState !== 'visible') return;

  const expiresAt = parseInt(localStorage.getItem(TOKEN_EXPIRY_KEY) || '0');
  if (expiresAt <= 0) return;

  if (isTokenExpired() || shouldRefresh()) {
    refreshSupabaseToken();
  } else {
    scheduleTokenRefresh(expiresAt);
  }
}

export async function logout(): Promise<void> {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  if (foregroundInterval) {
    clearInterval(foregroundInterval);
    foregroundInterval = null;
  }
  document.removeEventListener('visibilitychange', handleVisibilityRefresh);
  try {
    await getFirebaseAuth().signOut();
  } catch {
    // No-op
  }
  await supabase.auth.signOut();
  localStorage.removeItem(TOKEN_EXPIRY_KEY);
}
