const admin = require('firebase-admin');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

// Initialize Firebase Admin SDK
admin.initializeApp();

const ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:4173',
  'https://salonos.alterget.com',
  'https://salonos-500214.web.app',
  'https://salonos-500214.firebaseapp.com'
];

// Core Environment Configurations
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Securely parse and initialize the Asymmetric Private Key
let privateSigningKey;
try {
  const jwkObject = JSON.parse(process.env.SUPABASE_JWK);
  privateSigningKey = crypto.createPrivateKey({ key: jwkObject, format: 'jwk' });
} catch (err) {
  console.error('CRITICAL: Failed to initialize Supabase Asymmetric Private Key:', err.message);
}

// ─── Rate Limiter (Per-instance memory shield) ───
const rateLimits = new Map();
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 5;

function isRateLimited(key) {
  const now = Date.now();
  const entry = rateLimits.get(key);
  if (!entry || now - entry.start > RATE_WINDOW_MS) {
    rateLimits.set(key, { start: now, count: 1 });
    return false;
  }
  if (entry.count >= RATE_MAX) return true;
  entry.count++;
  return false;
}

// Memory clean up loop for rate limiter
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimits) {
    if (now - entry.start > RATE_WINDOW_MS * 2) rateLimits.delete(key);
  }
}, 300_000);

// ─── CORS helper ───
function setCors(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
  } else if (!origin) {
    // Allows server-to-server testing or secure desktop agents
  } else {
    return false;
  }
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.set('Access-Control-Max-Age', '3600');
  res.set('Vary', 'Origin');
  return true;
}

// ─── Get Supabase admin client ───
function getSupabaseAdmin() {
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
}

// ─── Mint an Asymmetric Supabase-compatible JWT (ES256) ───
function mintSupabaseJwt(supabaseUid, phoneNumber, appMetadata) {
  if (!privateSigningKey) {
    throw new Error('Signing identity is uninitialized');
  }

  const now = Math.floor(Date.now() / 1000);
  const payload = {
    aud: 'authenticated',
    exp: now + 3600,
    iat: now,
    iss: `${SUPABASE_URL}/auth/v1`,
    sub: supabaseUid,
    phone: phoneNumber,
    role: 'authenticated',
    app_metadata: {
      ...appMetadata,
      provider: 'phone',
      providers: ['phone']
    },
    user_metadata: {
      phone_number: phoneNumber.replace('+91', '')
    },
    session_id: crypto.randomUUID()
  };

  return {
    // UPDATED: Now signs with high-security ES256 and the private key object
    token: jwt.sign(payload, privateSigningKey, { algorithm: 'ES256' }),
    expires_at: now + 3600
  };
}

// ─── Validate Firebase token and extract phone ───
async function validateFirebaseToken(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw { status: 401, message: 'Missing authorization' };
  }

  const token = authHeader.split('Bearer ')[1];
  if (!token || token.length > 5000) {
    throw { status: 401, message: 'Invalid token format' };
  }

  const decoded = await admin.auth().verifyIdToken(token, true);

  if (!decoded.phone_number) {
    throw { status: 403, message: 'Phone authentication required' };
  }

  if (!/^\+91[6-9]\d{9}$/.test(decoded.phone_number)) {
    throw { status: 400, message: 'Invalid phone number' };
  }

  return decoded;
}

// ════════════════════════════════════════════════════════════════
// ENDPOINT 1: handlePhoneAuthBridge
// ════════════════════════════════════════════════════════════════
exports.handlePhoneAuthBridge = async (req, res) => {
  if (!setCors(req, res)) return res.status(403).json({ error: 'Forbidden' });
  if (req.method === 'OPTIONS') return res.status(204).send('');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const decoded = await validateFirebaseToken(req.headers.authorization);
    const phoneNumber = decoded.phone_number;

    if (isRateLimited(phoneNumber)) {
      return res.status(429).json({ error: 'Too many requests' });
    }

    const supabase = getSupabaseAdmin();
    const phoneDigits = phoneNumber.replace('+91', '');

    const { data: existingUser } = await supabase
      .from('users')
      .select('id')
      .eq('phone_number', phoneDigits)
      .single();

    let supabaseUid;
    let appMetadata = {};
    let isNewUser = false;

    if (!existingUser) {
      const { data: newUser, error: createError } = await supabase.auth.admin.createUser({
        phone: phoneNumber,
        phone_confirm: true,
        user_metadata: {
          phone_number: phoneDigits,
          full_name: 'New User'
        }
      });

      if (createError) {
        if (createError.message?.includes('already been registered')) {
          const { data: retry } = await supabase
            .from('users')
            .select('id')
            .eq('phone_number', phoneDigits)
            .single();
          if (retry) {
            supabaseUid = retry.id;
            const { data: authUser } = await supabase.auth.admin.getUserById(supabaseUid);
            appMetadata = authUser?.user?.app_metadata || {};
          } else {
            throw createError;
          }
        } else {
          throw createError;
        }
      } else {
        supabaseUid = newUser.user.id;
        isNewUser = true;
      }
    } else {
      supabaseUid = existingUser.id;
      const { data: authUser } = await supabase.auth.admin.getUserById(supabaseUid);
      appMetadata = authUser?.user?.app_metadata || {};
    }

    const { token, expires_at } = mintSupabaseJwt(supabaseUid, phoneNumber, appMetadata);

    return res.status(200).json({
      token,
      user_id: supabaseUid,
      is_new_user: isNewUser,
      expires_at
    });

  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.message });
    }
    if (error.code === 'auth/id-token-expired') {
      return res.status(401).json({ error: 'Token expired' });
    }
    if (error.code === 'auth/id-token-revoked') {
      return res.status(401).json({ error: 'Session revoked' });
    }
    console.error('Auth bridge error:', error.code || error.message || 'UNKNOWN');
    return res.status(500).json({ error: 'Authentication failed' });
  }
};

// ════════════════════════════════════════════════════════════════
// ENDPOINT 2: handleTokenRefresh
// ════════════════════════════════════════════════════════════════
exports.handleTokenRefresh = async (req, res) => {
  if (!setCors(req, res)) return res.status(403).json({ error: 'Forbidden' });
  if (req.method === 'OPTIONS') return res.status(204).send('');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const decoded = await validateFirebaseToken(req.headers.authorization);
    const phoneNumber = decoded.phone_number;

    if (isRateLimited(`refresh:${phoneNumber}`)) {
      return res.status(429).json({ error: 'Too many requests' });
    }

    const supabase = getSupabaseAdmin();
    const phoneDigits = phoneNumber.replace('+91', '');

    const { data: existingUser } = await supabase
      .from('users')
      .select('id')
      .eq('phone_number', phoneDigits)
      .single();

    if (!existingUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    const { data: authUser } = await supabase.auth.admin.getUserById(existingUser.id);
    const appMetadata = authUser?.user?.app_metadata || {};

    const { token, expires_at } = mintSupabaseJwt(existingUser.id, phoneNumber, appMetadata);

    return res.status(200).json({ token, expires_at });

  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.message });
    }
    if (error.code === 'auth/id-token-expired') {
      return res.status(401).json({ error: 'Token expired' });
    }
    console.error('Token refresh error:', error.code || error.message || 'UNKNOWN');
    return res.status(500).json({ error: 'Refresh failed' });
  }
};