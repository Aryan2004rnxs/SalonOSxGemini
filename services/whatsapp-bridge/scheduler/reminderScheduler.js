const db = require('../services/dbService');
const ycloud = require('../services/ycloudService');
const { sanitizeTemplateVariables } = require('../utils/sanitizer');
const fmt = require('../utils/messageFormat');

/**
 * Appointment reminder dispatch.
 *
 * ============================================================================
 * WHAT THIS REPLACES
 * ============================================================================
 * A setInterval whose body was a comment describing what it should do, calling a
 * getUpcomingAppointments() that returned []. So `appointments.reminder_sent_at` existed in
 * the schema since migration 001 and was never written by anything, and no customer has ever
 * been reminded of a booking.
 *
 * ============================================================================
 * WHY THE DATABASE DECIDES AND THIS ONLY SENDS
 * ============================================================================
 * Choosing who is due needs the salon's timezone and its per-branch reminder_lead_hours, and
 * it must be safe against two workers running at once. That is a transaction, so it lives in
 * claim_due_reminders() (migration 012). Sending needs a wallet debit, a per-branch
 * permission check and a template — all of which live here. Neither half can do the other's
 * job, so the split is along the only seam that exists.
 *
 * ============================================================================
 * WHY THERE ARE TWO TRIGGERS
 * ============================================================================
 * The bridge runs on Render's free tier, which sleeps an idle instance and takes any
 * in-process timer down with it. A setInterval alone would therefore stop firing exactly
 * when the salon is closed and nothing else is hitting the service — i.e. overnight, which
 * is when tomorrow's reminders are due.
 *
 * So the same runner is reachable two ways:
 *   1. the interval below, which covers a warm instance for free, and
 *   2. POST /api/whatsapp/run-reminders, for an external scheduler (cron-job.org, GitHub
 *      Actions, Render Cron) to poke on a fixed schedule regardless of sleep state.
 *
 * Both are safe to run simultaneously and safe to run often: the claim is atomic, so a
 * concurrent second run finds nothing left to take. RUN_LOCK below additionally stops one
 * instance from overlapping with itself if a batch outlives the interval.
 */

/** How often a warm instance checks. Cheap: one RPC that usually returns zero rows. */
const INTERVAL_MS = 15 * 60 * 1000;

/** Bookings claimed per run. Bounded so one tick can't spend an unbounded amount of wallet. */
const BATCH_SIZE = 25;

let intervalId = null;

/**
 * Guards against overlapping runs within one process.
 *
 * Not a correctness guarantee — claim_due_reminders() is what makes double-sending
 * impossible — but without it a slow YCloud could have three batches in flight at once,
 * each holding wallet debits, which turns a provider slowdown into a spend spike.
 */
let running = false;

/**
 * The T4 `hivance_booking_reminder_v1` variables, in template order.
 *
 * ORDER IS THE CONTRACT with the approved template — a variable inserted anywhere but the end
 * shifts every later one, printing a phone number where a reference belongs. Matches
 * WHATSAPP_MESSAGE_DESIGN.md §8 T4 exactly:
 *
 *   {{1}} salon display name
 *   {{2}} relative day — 'tomorrow' / 'today' / 'on Saturday, 16 August'
 *   {{3}} time
 *   {{4}} service summary
 *   {{5}} reference code
 *   {{6}} salon public phone
 *
 * Every value goes through the shared formatter, which guarantees each one is non-empty — a
 * blank variable renders as an empty line and can make Meta reject the send outright.
 */
function reminderVariables(row) {
    // "Today" in the SALON's timezone, so an IST evening booking is not called "tomorrow" by a
    // container running UTC. claim_due_reminders() returns the branch's zone for this reason.
    const salonToday = new Intl.DateTimeFormat('en-CA', {
        timeZone: row.timezone || 'Asia/Kolkata',
        year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());

    const serviceNames = Array.isArray(row.services)
        ? row.services.map((s) => s?.name).filter(Boolean)
        : [];

    return [
        fmt.nonEmpty(row.salon_name, 'Your salon'),
        fmt.relativeDay(row.appointment_date, salonToday),
        fmt.clockTime(row.start_time),
        fmt.serviceSummary(serviceNames),
        fmt.nonEmpty(row.reference_code, 'Your booking'),
        fmt.contactNumber(row.contact_number),
    ];
}

/**
 * Send one claimed reminder.
 *
 * Mirrors handleSendMessage's ordering deliberately: permissions, then debit, then send, then
 * refund on provider failure. Credits are debited before the call because a message that goes
 * out unpaid is worse than one charged and returned — which is only defensible if the refund
 * actually happens, hence the catch.
 *
 * The booking is already marked as reminded by the time we get here. A failure therefore
 * means this customer simply isn't reminded, which is the deliberate at-most-once trade.
 */
async function sendOne(row) {
    const branchId = row.branch_id;
    const phone = row.customer_phone;

    if (!branchId || !phone) {
        console.warn('[reminders] skipping row with no branch or phone', { id: row.appointment_id });
        return false;
    }

    // 'booking_reminder', not 'booking': the branch's enable_booking_messages toggle covers both,
    // but naming the real type means the permission check and the template can never diverge.
    const permitted = await db.checkWhatsAppPermissions(branchId, 'booking_reminder');
    if (!permitted) {
        // Not an error: the branch has reminders switched off or its plan doesn't include them.
        return false;
    }

    const paid = await db.deductWalletCredit(branchId, 1);
    if (!paid) {
        console.warn('[reminders] insufficient wallet balance', { branchId });
        return false;
    }

    try {
        /*
         * A TEMPLATE, not free text.
         *
         * This previously called sendWhatsAppMessage() with a composed string. WhatsApp only
         * permits free-form business messages inside the 24-hour service window that opens when
         * the CUSTOMER messages first — and a reminder, by definition, is unsolicited. So every
         * one of those sends was rejected by the provider. An approved Utility template is the
         * only thing that can legitimately reach a customer who has not written to us.
         *
         * The manage token is fetched here so the button resolves to this specific booking; a
         * failure returns null and the button falls back to its static base rather than costing
         * the customer the whole reminder.
         */
        const suffix = await db.resolveButtonSuffix('manage', {
            appointmentId: row.appointment_id,
            branchId,
        });

        const vars = sanitizeTemplateVariables(reminderVariables(row));

        const res = await ycloud.sendWhatsAppTemplate(
            phone,
            'hivance_booking_reminder_v1',
            'en_IN',
            vars,
            { buttonSuffix: suffix ? sanitizeTemplateVariables([suffix])[0] : null }
        );

        // ycloudService throws on a provider error rather than returning one, so the catch below
        // is the real failure path. This only covers a malformed 200.
        if (!res) {
            await db.refundWalletCredit(branchId, 1);
            console.error('[reminders] provider returned no payload', { id: row.appointment_id });
            return false;
        }
        return true;
    } catch (err) {
        await db.refundWalletCredit(branchId, 1);
        console.error('[reminders] send failed', { id: row.appointment_id, error: err.message });
        return false;
    }
}

/**
 * Claim a batch and send it. Safe to call from anywhere, at any frequency.
 *
 * Returns a small summary so the HTTP trigger can answer with something meaningful and the
 * interval can log a line worth reading.
 */
async function runReminderBatch() {
    if (running) {
        return { skipped: true, reason: 'a batch is already running' };
    }
    running = true;

    try {
        const due = await db.claimDueReminders(BATCH_SIZE);
        if (due.length === 0) {
            return { claimed: 0, sent: 0, failed: 0 };
        }

        let sent = 0;
        // Sequential, not Promise.all: these are wallet-debiting provider calls against a
        // shared per-branch balance, and a whole batch fired at once is both a rate-limit
        // risk and much harder to reason about when one fails.
        for (const row of due) {
            if (await sendOne(row)) sent += 1;
        }

        const summary = { claimed: due.length, sent, failed: due.length - sent };
        console.log('[reminders] batch complete', summary);
        return summary;
    } catch (err) {
        console.error('[reminders] batch failed', err);
        return { error: err.message };
    } finally {
        running = false;
    }
}

function initScheduler() {
    if (intervalId) return;

    console.log(`[reminders] scheduler started (every ${INTERVAL_MS / 60000} min while warm)`);

    // Deliberately no immediate run at boot. On a free tier the instance wakes on request,
    // so a boot-time batch would fire on every cold start — several times a day, each one
    // racing whatever woke it. The interval and the HTTP trigger are enough.
    intervalId = setInterval(runReminderBatch, INTERVAL_MS);

    // Don't hold the event loop open on shutdown.
    if (typeof intervalId.unref === 'function') intervalId.unref();
}

function stopScheduler() {
    if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
    }
}

module.exports = {
    initScheduler,
    stopScheduler,
    runReminderBatch
};
