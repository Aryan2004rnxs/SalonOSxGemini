const jwt = require('jsonwebtoken');
const jwksClient = require('jwks-rsa');
const crypto = require('crypto');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const JWKS_URI = `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`;
const ISSUER = `${SUPABASE_URL}/auth/v1`;

/**
 * The shared secret the booking portal authenticates with.
 *
 * There is deliberately no fallback value. A default like 'salonos-internal-bridge-key'
 * turns a forgotten environment variable into a published credential: the service keeps
 * booting, everything looks healthy, and the key guarding every outbound message is a
 * string sitting in the repository. Refusing to start is the louder, safer failure — and
 * it fails on deploy, in front of whoever is deploying, rather than silently in
 * production.
 */
const INTERNAL_SERVICE_KEY = (process.env.INTERNAL_SERVICE_KEY || '').trim();

if (!INTERNAL_SERVICE_KEY) {
    throw new Error(
        'INTERNAL_SERVICE_KEY is not set. The booking portal authenticates to this ' +
        'service with it, and there is no default. Generate one with ' +
        '`openssl rand -hex 32` and set it here and in the portal.'
    );
}

if (INTERNAL_SERVICE_KEY.length < 32) {
    throw new Error(
        'INTERNAL_SERVICE_KEY is too short to be a credential (needs >= 32 characters). ' +
        'Generate one with `openssl rand -hex 32`.'
    );
}

/** Pre-hashed once at boot so the comparison below is a fixed-length operation. */
const SERVICE_KEY_DIGEST = crypto.createHash('sha256').update(INTERNAL_SERVICE_KEY).digest();

/** How far a request's X-Timestamp may be from our clock before it is refused. */
const REPLAY_WINDOW_MS = 5 * 60 * 1000;

/**
 * Compare a caller-supplied key against ours without leaking its length or content
 * through timing.
 *
 * `!==` on strings returns as soon as it finds a differing byte, so the time it takes
 * is a function of how many leading characters were correct. That is a usable oracle:
 * an attacker guesses one character at a time instead of the whole key at once.
 *
 * Both sides are hashed to a fixed 32 bytes first, because timingSafeEqual throws on
 * length mismatch — which would itself reveal the real key's length.
 */
function keyMatches(candidate) {
    if (typeof candidate !== 'string' || candidate.length === 0) return false;
    const candidateDigest = crypto.createHash('sha256').update(candidate).digest();
    return crypto.timingSafeEqual(candidateDigest, SERVICE_KEY_DIGEST);
}

// Setup JWKS client for verification of ES256 tokens minted by auth-bridge
let client;
if (SUPABASE_URL) {
    client = jwksClient({
        jwksUri: JWKS_URI,
        cache: true,
        rateLimit: true,
        jwksRequestsPerMinute: 10
    });
}

function getKey(header, callback) {
    if (!client) {
        return callback(new Error('JWKS client not initialized (SUPABASE_URL missing)'));
    }
    client.getSigningKey(header.kid, (err, key) => {
        if (err) return callback(err);
        const signingKey = key.getPublicKey();
        callback(null, signingKey);
    });
}

/**
 * Dual-Path Authentication Middleware
 * Path 1: Bearer JWT (hub.hivance.app) -> Verified via JWKS
 * Path 2: Service Key (booking.hivance.app) -> Verified via INTERNAL_SERVICE_KEY + Timestamp
 */
async function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const serviceKeyHeader = req.headers['x-internal-service-key'];
    const timestampHeader = req.headers['x-timestamp'];

    // ─────────────────────────────────────────────────────────────────
    // PATH 2: Booking Portal (Server-to-Server Service Key)
    // ─────────────────────────────────────────────────────────────────
    if (serviceKeyHeader) {
        if (!keyMatches(serviceKeyHeader)) {
            return res.status(401).json({ error: 'Invalid service authentication key' });
        }

        /*
         * The replay window is mandatory.
         *
         * It used to be guarded by `if (timestampHeader)`, which made it opt-in for the
         * attacker: anyone replaying a captured request simply dropped X-Timestamp and
         * the check never ran. A protection you can skip by omitting a header is not a
         * protection. The portal has always sent this header, so requiring it costs
         * legitimate callers nothing.
         *
         * Note this bounds the lifetime of a captured request; it does not make each one
         * single-use. Full replay defence needs a nonce store, which is deliberately not
         * built here — the window is short, the body is signed by TLS in transit, and
         * every /send is separately rate-limited per recipient phone.
         */
        if (!timestampHeader) {
            return res.status(401).json({ error: 'Missing X-Timestamp header' });
        }

        const timestamp = Number(timestampHeader);
        if (!Number.isFinite(timestamp)) {
            return res.status(401).json({ error: 'Malformed X-Timestamp header' });
        }
        if (Math.abs(Date.now() - timestamp) > REPLAY_WINDOW_MS) {
            return res.status(401).json({ error: 'Request expired (replay protection)' });
        }

        req.user = {
            authPath: 'SERVICE_KEY',
            /*
             * The only message types this path may send. Enforced in the controller
             * against the RESOLVED type, not the raw body field — see the note there
             * about why `if (messageType && ...)` was bypassable.
             */
            allowedTypes: ['booking_confirmation', 'booking_cancellation']
        };
        return next();
    }

    // ─────────────────────────────────────────────────────────────────
    // PATH 1: Staff / Hub Users (Bearer JWT)
    // ─────────────────────────────────────────────────────────────────
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Missing or malformed Authorization header' });
    }

    const token = authHeader.split('Bearer ')[1].trim();
    if (!token) {
        return res.status(401).json({ error: 'Empty authorization token' });
    }

    jwt.verify(token, getKey, {
        algorithms: ['ES256'],
        audience: 'authenticated',
        issuer: ISSUER
    }, (err, decoded) => {
        if (err) {
            console.error('[authMiddleware] JWT verification failed:', err.message);
            return res.status(401).json({ error: `Unauthorized: ${err.message}` });
        }

        const appMeta = decoded.app_metadata || {};
        req.user = {
            userId: decoded.sub,
            branchId: appMeta.branch_id || null,
            orgId: appMeta.org_id || null,
            role: appMeta.role || null,
            authPath: 'JWT'
        };
        return next();
    });
}

module.exports = {
    authenticateToken
};
