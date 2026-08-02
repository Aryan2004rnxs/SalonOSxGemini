const { normalizePhoneToE164 } = require('../utils/sanitizer');

/*
 * In-memory fixed-window counters.
 *
 * Scope, stated plainly: these live in one process's heap. They reset on every Render
 * deploy or restart, and if the service is ever scaled past one instance each instance
 * counts separately. That makes this a guard against runaway loops and casual abuse, not a
 * billing control — the wallet debit in dbService is the thing that actually bounds spend,
 * and it is in Postgres for exactly that reason.
 *
 * Moving these to Redis or a Supabase table is the upgrade path when there is more than
 * one instance.
 */
const portalHourlyLimits = new Map(); // phone -> { count, windowStart }
const portalDailyLimits = new Map();  // phone -> { count, windowStart }
const hubDailyLimits = new Map();     // branchId/userId -> { count, windowStart }
const hubMinuteLimits = new Map();    // branchId/userId -> { count, windowStart }

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/*
 * Portal limits, per recipient phone number.
 *
 * The hourly and daily caps used to both be 5, which made the hourly one dead code — you
 * could never reach it without also hitting the daily one, so in practice a customer got 5
 * messages a day with no shorter-term protection at all. The daily figure is what bounds
 * how often one number can be messaged; the hourly figure is what stops a retry loop
 * emptying that allowance in a burst.
 */
const PORTAL_HOURLY_MAX = 3;
const PORTAL_DAILY_MAX = 10;
const HUB_MINUTE_MAX = 20;
const HUB_DAILY_MAX = 100;

/**
 * Cleanup expired entries periodically (every 15 minutes)
 */
setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of portalHourlyLimits.entries()) {
        if (now - entry.windowStart > HOUR_MS) portalHourlyLimits.delete(key);
    }
    for (const [key, entry] of portalDailyLimits.entries()) {
        if (now - entry.windowStart > DAY_MS) portalDailyLimits.delete(key);
    }
    for (const [key, entry] of hubDailyLimits.entries()) {
        if (now - entry.windowStart > DAY_MS) hubDailyLimits.delete(key);
    }
    for (const [key, entry] of hubMinuteLimits.entries()) {
        if (now - entry.windowStart > MINUTE_MS) hubMinuteLimits.delete(key);
    }
}, 15 * 60 * 1000);

/**
 * Test one fixed window and count the request if it is allowed.
 *
 * Returns true when the caller is over the limit. Two behaviours worth naming, because the
 * inlined version of this had neither:
 *
 *  - An expired window is replaced, so a window does not stay "full" forever once its
 *    first request is older than the period.
 *  - A rejected request does not increment. Counting rejections would extend the window
 *    every time someone retried, so a client in a retry loop could lock a key out
 *    indefinitely rather than for the window it actually exceeded.
 */
function overLimit(store, key, max, windowMs, now) {
    const entry = store.get(key);

    if (!entry || now - entry.windowStart >= windowMs) {
        store.set(key, { count: 1, windowStart: now });
        return false;
    }
    if (entry.count >= max) {
        return true;
    }
    entry.count += 1;
    return false;
}

function rateLimiter(req, res, next) {
    const now = Date.now();
    const isServicePath = req.user?.authPath === 'SERVICE_KEY';

    // ─────────────────────────────────────────────────────────────────
    // PATH 2: Booking Portal — per recipient phone number
    // ─────────────────────────────────────────────────────────────────
    if (isServicePath) {
        const phone = normalizePhoneToE164(req.body.to || req.body.phoneNumber || '');

        /*
         * Keyed on the recipient, never on req.ip.
         *
         * Every portal request arrives from the same server, so an IP fallback would put
         * all customers in one bucket: the tenth booking of the hour anywhere would be
         * refused a confirmation because nine other people had already booked. And behind
         * Render's proxy req.ip is the proxy unless trust proxy is configured, so it is
         * not a meaningful key here anyway.
         *
         * No phone means the request is malformed; the controller will reject it.
         */
        if (!phone) return next();

        if (overLimit(portalHourlyLimits, phone, PORTAL_HOURLY_MAX, HOUR_MS, now)) {
            return res.status(429).json({
                error: `Hourly message limit reached for this number (max ${PORTAL_HOURLY_MAX} per hour).`
            });
        }
        if (overLimit(portalDailyLimits, phone, PORTAL_DAILY_MAX, DAY_MS, now)) {
            return res.status(429).json({
                error: `Daily message limit reached for this number (max ${PORTAL_DAILY_MAX} per day).`
            });
        }

        return next();
    }

    // ─────────────────────────────────────────────────────────────────
    // PATH 1: Staff / Hub — per branch (100/day, 20/min anti-loop)
    // ─────────────────────────────────────────────────────────────────
    const hubKey = req.user?.branchId || req.user?.userId;

    // A verified token always carries one of these. If neither is present the token is not
    // one we can attribute usage to, so it does not get to send.
    if (!hubKey) {
        return res.status(403).json({ error: 'Token carries no branch or user identity.' });
    }

    if (overLimit(hubMinuteLimits, hubKey, HUB_MINUTE_MAX, MINUTE_MS, now)) {
        return res.status(429).json({
            error: 'Too many messages sent in a short interval. Please wait a minute before trying again.'
        });
    }
    if (overLimit(hubDailyLimits, hubKey, HUB_DAILY_MAX, DAY_MS, now)) {
        return res.status(429).json({
            error: `You have reached your daily message limit of ${HUB_DAILY_MAX} messages. Please contact Hivance support to increase your daily limit.`
        });
    }

    return next();
}

module.exports = {
    rateLimiter
};
