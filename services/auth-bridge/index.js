const admin = require('firebase-admin');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

admin.initializeApp();

const ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:4173',
  'https://salonos.alterget.com',
  'https://salonos-500214.web.app',
  'https://salonos-500214.firebaseapp.com'
];

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// ─── Senior Architectural Fix: Dynamic JWK Parsing ───
let privateSigningKey;
let jwkKeyId;

try {
  const jwkObject = JSON.parse(process.env.SUPABASE_JWK);
  jwkKeyId = jwkObject.kid; // Completely secure: extracting key ID dynamically from environment secret payload
  privateSigningKey = crypto.createPrivateKey({ key: jwkObject, format: 'jwk' });

  if (!jwkKeyId) {
    console.warn('WARNING: JWK configuration is missing an embedded "kid" metadata property.');
  }
} catch (err) {
  console.error('CRITICAL: Asymmetric Cryptography initialization failure:', err.message);
}

// ─── Rate Limiter ───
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

function setCors(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
  }
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.set('Access-Control-Max-Age', '3600');
  res.set('Vary', 'Origin');
  return true;
}

function getSupabaseAdmin() {
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
}

function mintSupabaseJwt(supabaseUid, phoneNumber, appMetadata) {
  if (!privateSigningKey) {
    throw new Error('Signing engine offline: private key component missing');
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

  // Explicit option mapping hooks the token to your specific dashboard signature context
  return {
    token: jwt.sign(payload, privateSigningKey, {
      algorithm: 'ES256',
      keyid: jwkKeyId
    }),
    expires_at: now + 3600
  };
}

async function validateFirebaseToken(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw { status: 401, message: 'Missing authorization' };
  }
  const token = authHeader.split('Bearer ')[1];
  return await admin.auth().verifyIdToken(token, true);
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

    if (isRateLimited(phoneNumber)) return res.status(429).json({ error: 'Too many requests' });

    const supabase = getSupabaseAdmin();
    const phoneDigits = phoneNumber.replace('+91', '');

    let { data: existingUser } = await supabase
      .from('users')
      .select('id')
      .eq('phone_number', phoneDigits)
      .maybeSingle();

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
        if (createError.message?.includes('already been registered') || createError.status === 422) {
          const { data: usersList } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
          const matchedAuthUser = usersList?.users?.find(u => u.phone === phoneNumber || u.phone === phoneDigits);

          if (matchedAuthUser) {
            supabaseUid = matchedAuthUser.id;
            appMetadata = matchedAuthUser.app_metadata || {};
          } else {
            throw createError;
          }
        } else {
          throw createError;
        }
      } else {
        supabaseUid = newUser.user.id;
        appMetadata = newUser.user.app_metadata || {};
        isNewUser = true;
      }

      // Senior Structural Fix: Concurrency safe profile bootstrapping via upsert
      await supabase.from('users').upsert({
        id: supabaseUid,
        phone_number: phoneDigits,
        full_name: 'New User'
      }, { onConflict: 'id' });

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
    if (error.status) return res.status(error.status).json({ error: error.message });
    return res.status(500).json({ error: error.message || 'Authentication failed' });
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

    if (isRateLimited(`refresh:${phoneNumber}`)) return res.status(429).json({ error: 'Too many requests' });

    const supabase = getSupabaseAdmin();
    const phoneDigits = phoneNumber.replace('+91', '');

    let { data: existingUser } = await supabase
      .from('users')
      .select('id')
      .eq('phone_number', phoneDigits)
      .maybeSingle();

    if (!existingUser) {
      const { data: usersList } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
      const matchedAuthUser = usersList?.users?.find(u => u.phone === phoneNumber || u.phone === phoneDigits);
      if (!matchedAuthUser) return res.status(404).json({ error: 'User mapping lost' });

      existingUser = { id: matchedAuthUser.id };

      // Self-heal profile discrepancy reactively
      await supabase.from('users').upsert({
        id: existingUser.id,
        phone_number: phoneDigits,
        full_name: 'New User'
      }, { onConflict: 'id' });
    }

    const { data: authUser } = await supabase.auth.admin.getUserById(existingUser.id);
    const appMetadata = authUser?.user?.app_metadata || {};

    const { token, expires_at } = mintSupabaseJwt(existingUser.id, phoneNumber, appMetadata);
    return res.status(200).json({ token, expires_at });

  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    return res.status(500).json({ error: 'Refresh execution failed' });
  }
};