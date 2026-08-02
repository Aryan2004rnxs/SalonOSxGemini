/**
 * Security regression tests for the bridge's /send auth path.
 *
 * Each test here corresponds to a hole that was actually exploitable, and asserts the
 * specific request that used to get through now does not. They run against a real Express
 * app with the real middleware and controller; only the database and YCloud are stubbed,
 * because the bugs were in the authorisation logic, not in either of those.
 *
 * Run: npm test  (from services/whatsapp-bridge)
 */
process.env.INTERNAL_SERVICE_KEY = 'test-key-of-sufficient-length-0123456789abcdef';
process.env.SUPABASE_URL = 'https://stub.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'stub-service-role-key';
process.env.YCLOUD_API_KEY = ''; // ycloudService mocks sends when this is empty

const assert = require('node:assert/strict');
const { test } = require('node:test');
const Module = require('node:module');

const SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY;

/*
 * Stub dbService before anything requires it.
 *
 * Patching the module loader rather than the exports object, because the controller
 * captures `db` at require time — reassigning properties afterwards would be a test that
 * passes for the wrong reason.
 */
const dbPath = require.resolve('../services/dbService');
const sent = [];
const debits = [];
const refunds = [];

const dbStub = {
    supabase: null,
    findCustomerByPhone: async () => null,
    getOrCreateConversation: async () => ({ id: 'convo-1' }),
    saveMessage: async () => ({ id: 'msg-1' }),
    updateMessageStatus: async () => {},
    getUpcomingAppointments: async () => [],
    deductWalletCredit: async (branchId, count) => { debits.push({ branchId, count }); return true; },
    refundWalletCredit: async (branchId, count) => { refunds.push({ branchId, count }); return true; },
    getConversationBranch: async (id) => (id === 'convo-branch-b' ? { id, branch_id: 'branch-B' } : { id, branch_id: 'branch-A' }),
    getAppointmentDispatchContext: async (id) =>
        id === 'appt-1'
            ? { id, org_id: 'org-1', branch_id: 'branch-REAL', customer_phone: '+919876500001' }
            : null,
    checkWhatsAppPermissions: async () => true,
    optOutPhoneFromMarketing: async () => true,
    filterOptedInTargets: async (t) => t
};

const ycloudPath = require.resolve('../services/ycloudService');
const ycloudStub = {
    sendWhatsAppMessage: async (to, text) => { sent.push({ kind: 'text', to, text }); return { id: 'y-1' }; },
    sendWhatsAppTemplate: async (to, template, lang, vars) => { sent.push({ kind: 'template', to, template, vars }); return { id: 'y-2' }; }
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    const resolved = (() => {
        try { return Module._resolveFilename(request, parent, isMain); } catch { return null; }
    })();
    if (resolved === dbPath) return dbStub;
    if (resolved === ycloudPath) return ycloudStub;
    return origLoad.apply(this, arguments);
};

const express = require('express');
const { authenticateToken } = require('../middleware/authMiddleware');
const controller = require('../controllers/whatsappController');

const app = express();
app.use(express.json({ limit: '64kb' }));
app.post('/send', authenticateToken, controller.handleSendMessage);

let server, base;

test.before(async () => {
    await new Promise((resolve) => {
        server = app.listen(0, () => {
            base = `http://127.0.0.1:${server.address().port}`;
            resolve();
        });
    });
});

test.after(() => server?.close());

function reset() { sent.length = 0; debits.length = 0; refunds.length = 0; }

/** POST /send with the given headers/body. */
async function post(body, headers = {}) {
    const res = await fetch(`${base}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body)
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
}

const svcHeaders = (extra = {}) => ({
    'X-Internal-Service-Key': SERVICE_KEY,
    'X-Timestamp': Date.now().toString(),
    ...extra
});

// ─────────────────────────────────────────────────────────────────────────────
// The messageType allow-list bypass
// ─────────────────────────────────────────────────────────────────────────────

test('omitting messageType no longer reaches the free-text sender', async () => {
    reset();
    // This is the original exploit: no messageType, so the old guard
    // `if (messageType && !allowedTypes.includes(...))` never ran, and the
    // if/else chain fell through to sendWhatsAppMessage(to, text).
    const { status } = await post(
        { to: '+919999999999', text: 'arbitrary text from a leaked key' },
        svcHeaders()
    );

    assert.equal(status, 403, 'service key must not be allowed to send type "manual"');
    assert.equal(sent.length, 0, 'nothing may be sent to YCloud');
});

test('an unknown messageType is rejected rather than sent as free text', async () => {
    reset();
    const { status } = await post(
        { to: '+919999999999', text: 'hi', messageType: 'not_a_real_type' },
        svcHeaders()
    );
    assert.equal(status, 400);
    assert.equal(sent.length, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// Branch identity / wallet targeting
// ─────────────────────────────────────────────────────────────────────────────

test('a service-key caller cannot choose which branch pays', async () => {
    reset();
    const { status } = await post(
        {
            appointmentId: 'appt-1',
            branchId: 'branch-VICTIM',   // attacker-supplied, must be ignored
            text: 'Booking confirmed',
            messageType: 'booking_confirmation',
            templateVariables: ['A', 'B', 'C', 'D', 'E', 'F', 'G']
        },
        svcHeaders()
    );

    assert.equal(status, 200);
    assert.equal(debits.length, 1);
    assert.equal(debits[0].branchId, 'branch-REAL',
        'the wallet debited must come from the appointment row, not the request body');
});

test('a service-key caller cannot redirect the message to another number', async () => {
    reset();
    const { status } = await post(
        {
            appointmentId: 'appt-1',
            to: '+919111100000',        // attacker-supplied recipient
            text: 'Booking confirmed',
            messageType: 'booking_confirmation',
            templateVariables: ['A', 'B', 'C', 'D', 'E', 'F', 'G']
        },
        svcHeaders()
    );

    assert.equal(status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, '+919876500001',
        'recipient must be the phone on the appointment, not the one in the body');
});

test('a service-key send without an appointmentId is refused', async () => {
    reset();
    const { status } = await post(
        {
            to: '+919876500001',
            text: 'Booking confirmed',
            messageType: 'booking_confirmation',
            templateVariables: ['A']
        },
        svcHeaders()
    );
    assert.equal(status, 400);
    assert.equal(debits.length, 0);
});

test('an unknown appointmentId is refused', async () => {
    reset();
    const { status } = await post(
        {
            appointmentId: 'appt-does-not-exist',
            text: 'x',
            messageType: 'booking_confirmation',
            templateVariables: ['A']
        },
        svcHeaders()
    );
    assert.equal(status, 404);
    assert.equal(debits.length, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// Replay window
// ─────────────────────────────────────────────────────────────────────────────

test('X-Timestamp is mandatory, so replay protection cannot be skipped', async () => {
    reset();
    const { status } = await post(
        { appointmentId: 'appt-1', text: 'x', messageType: 'booking_confirmation', templateVariables: ['A'] },
        { 'X-Internal-Service-Key': SERVICE_KEY } // no X-Timestamp
    );
    assert.equal(status, 401);
});

test('a stale timestamp is refused', async () => {
    reset();
    const stale = (Date.now() - 10 * 60 * 1000).toString();
    const { status } = await post(
        { appointmentId: 'appt-1', text: 'x', messageType: 'booking_confirmation', templateVariables: ['A'] },
        { 'X-Internal-Service-Key': SERVICE_KEY, 'X-Timestamp': stale }
    );
    assert.equal(status, 401);
});

test('a non-numeric timestamp is refused', async () => {
    reset();
    const { status } = await post(
        { appointmentId: 'appt-1', text: 'x', messageType: 'booking_confirmation', templateVariables: ['A'] },
        { 'X-Internal-Service-Key': SERVICE_KEY, 'X-Timestamp': 'not-a-number' }
    );
    assert.equal(status, 401);
});

// ─────────────────────────────────────────────────────────────────────────────
// Key handling
// ─────────────────────────────────────────────────────────────────────────────

test('the retired hardcoded fallback key is rejected', async () => {
    reset();
    const { status } = await post(
        { appointmentId: 'appt-1', text: 'x', messageType: 'booking_confirmation', templateVariables: ['A'] },
        { 'X-Internal-Service-Key': 'salonos-internal-bridge-key', 'X-Timestamp': Date.now().toString() }
    );
    assert.equal(status, 401, 'the old default must not authenticate anything');
});

test('a wrong key is rejected', async () => {
    reset();
    const { status } = await post(
        { appointmentId: 'appt-1', text: 'x', messageType: 'booking_confirmation', templateVariables: ['A'] },
        { 'X-Internal-Service-Key': 'wrong', 'X-Timestamp': Date.now().toString() }
    );
    assert.equal(status, 401);
});

test('no credentials at all is rejected', async () => {
    reset();
    const { status } = await post({ to: '+919876500001', text: 'x' });
    assert.equal(status, 401);
    assert.equal(sent.length, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// Wallet refund on provider failure
// ─────────────────────────────────────────────────────────────────────────────

test('a debited credit is refunded when the provider throws', async () => {
    reset();
    const original = ycloudStub.sendWhatsAppTemplate;
    ycloudStub.sendWhatsAppTemplate = async () => { throw new Error('YCloud is down'); };
    try {
        const { status } = await post(
            {
                appointmentId: 'appt-1',
                text: 'Booking confirmed',
                messageType: 'booking_confirmation',
                templateVariables: ['A', 'B', 'C', 'D', 'E', 'F', 'G']
            },
            svcHeaders()
        );
        assert.equal(status, 502);
        assert.equal(debits.length, 1, 'the credit was taken');
        assert.deepEqual(refunds, [{ branchId: 'branch-REAL', count: 1 }], 'and must be given back');
    } finally {
        ycloudStub.sendWhatsAppTemplate = original;
    }
});

test('a template type sent without variables is refused and refunded', async () => {
    reset();
    const { status } = await post(
        { appointmentId: 'appt-1', text: 'plain text', messageType: 'booking_confirmation' },
        svcHeaders()
    );
    assert.equal(status, 400, 'must not silently downgrade to a free-text send');
    assert.equal(sent.length, 0);
    assert.deepEqual(refunds, [{ branchId: 'branch-REAL', count: 1 }]);
});
