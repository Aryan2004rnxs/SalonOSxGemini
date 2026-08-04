const crypto = require('crypto');
const db = require('../services/dbService');
const ycloud = require('../services/ycloudService');
const ai = require('../services/aiService');
const { normalizePhoneToE164, sanitizeTemplateVariables } = require('../utils/sanitizer');
const { runReminderBatch } = require('../scheduler/reminderScheduler');

/**
 * Handle incoming webhooks from YCloud
 */
exports.handleWebhook = async (req, res) => {
    try {
        const payload = req.body;
        
        // YCloud sends verification challenges sometimes
        if (payload.type === 'verification') {
            return res.status(200).send(payload.challenge);
        }

        // 1. Immediately acknowledge the webhook to prevent YCloud from retrying and causing loops
        res.status(200).send('OK');

        // Webhooks can contain messages or status updates
        if (payload.type === 'whatsapp.inbound_message.received' || payload.type === 'message.received') {
            const msgObj = payload.whatsappInboundMessage || payload.message;
            if (msgObj && (!msgObj.direction || msgObj.direction === 'inbound' || msgObj.direction === 'in')) {
                await handleIncomingMessage(msgObj);
            }
        } else if (payload.type === 'whatsapp.message.updated' || payload.type === 'message.status_updated') {
            const statObj = payload.whatsappMessage || payload.message;
            await handleStatusUpdate(statObj);
        } else {
            console.log('Unhandled webhook type:', payload.type);
        }
    } catch (error) {
        console.error('Webhook processing error:', error);
    }
};

const OPT_OUT_PATTERN = /^\s*(stop|unsubscribe)[\s.!]*$/i;

/** Longest inbound message we will read. Anything past this is not a customer talking. */
const MAX_INBOUND_TEXT = 4096;

async function handleIncomingMessage(message) {
    const rawFromPhone = message.from;
    const fromPhone = normalizePhoneToE164(rawFromPhone);
    const rawText = typeof message.text?.body === 'string' ? message.text.body : '';
    const text = rawText.slice(0, MAX_INBOUND_TEXT);
    const messageId = message.id;

    if (!fromPhone || !text) return;

    /*
     * 0. Opt-out short-circuit.
     *
     * Withdrawing consent is honoured for any number that asks, whether or not we have a
     * customer row for it — someone who has been messaged but never booked still gets to
     * say stop, and making them prove they are on file first would be the wrong answer to
     * "leave me alone".
     *
     * The confirmation reply is only sent if a row actually changed. Replying regardless
     * would turn the unauthenticated webhook into a way to send a WhatsApp message to any
     * number on demand, by POSTing a forged "STOP" that appears to come from it.
     */
    if (OPT_OUT_PATTERN.test(text)) {
        try {
            const wasOnFile = await db.optOutPhoneFromMarketing(fromPhone);
            if (wasOnFile) {
                await ycloud.sendWhatsAppMessage(
                    fromPhone,
                    "You won't receive offers or promotions from us again. You'll still get messages about appointments you book."
                );
            } else {
                console.log(`[webhook] STOP from ${fromPhone}, which is not on file — nothing to opt out`);
            }
        } catch (err) {
            console.error('Failed to process opt-out for', fromPhone, err.response?.data || err.message);
        }
        return;
    }

    // 1. Find Customer
    const customer = await db.findCustomerByPhone(fromPhone);

    /*
     * Unknown numbers get nothing.
     *
     * This guard existed but could never fire: findCustomerByPhone returned a synthetic
     * object for unrecognised numbers, which is truthy. Every stranger who messaged the
     * shared WhatsApp number therefore reached the AI reply path, costing a Gemini call
     * and an outbound message each time — and the webhook that delivers those messages is
     * unauthenticated, so the sender did not even have to be real.
     *
     * findCustomerByPhone now returns null, so this stops them.
     */
    if (!customer || !customer.org_id) {
        console.warn(`[webhook] ignoring message from unknown number ${fromPhone}`);
        return;
    }

    // 2. Create or Get Conversation
    let conversation = null;
    let aiResponse = null;

    if (customer.org_id) {
        conversation = await db.getOrCreateConversation(
            customer.org_id, 
            customer.branch_id, 
            customer.id, 
            fromPhone
        );

        // 3. Save Incoming Message
        await db.saveMessage(conversation.id, 'INBOUND', text, 'RECEIVED', messageId);
    }

    // 4. AI Reply
    try {
        aiResponse = await ai.generateReply(text, customer, conversation);
        if (aiResponse) {
            const sentMsg = await ycloud.sendWhatsAppMessage(fromPhone, aiResponse);
            if (conversation) {
                await db.saveMessage(conversation.id, 'OUTBOUND', aiResponse, 'SENT', sentMsg.id, null);
            }
        }
    } catch (aiError) {
        console.error('Failed to generate or send AI reply:', aiError.response?.data || aiError.message);
    }
}

async function handleStatusUpdate(statusData) {
    const messageId = statusData.id;
    const newStatus = statusData.status; // sent, delivered, read, failed
    
    if (messageId && newStatus) {
        await db.updateMessageStatus(messageId, newStatus.toUpperCase());
    }
}

/**
 * Every message type this endpoint can send, and the template each one maps to.
 *
 * A single table rather than an if/else chain, because the chain had no final `else` that
 * refused: an unrecognised type fell through to a free-text send. Anything not listed here
 * is now rejected outright.
 *
 * `template: null` means free text — only staff, only when they typed it themselves.
 */
/*
 * `button` names the dynamic URL suffix each template expects, per
 * WHATSAPP_MESSAGE_DESIGN.md §8. The base path is fixed at approval time — the caller sends
 * only the varying part:
 *
 *   'manage'  → booking.hivance.app/m/  + manage token   (T1, T2, T4)
 *   'receipt' → booking.hivance.app/r/  + public_token   (T5–T8)
 *   'slug'    → booking.hivance.app/    + salon slug     (T3, T9 — nothing left to manage)
 *   null      → no dynamic button
 *
 * Every language is en_IN. A template registered under one code and sent with another simply
 * fails, which is why the stray 'en' in the campaign path below was a real bug.
 */
const MESSAGE_TYPES = {
    manual:               { template: null,                                  language: null,    button: null },

    // ---- Bookings (T1–T4) ----
    booking_confirmation: { template: 'hivance_booking_confirmed_v1',         language: 'en_IN', button: 'manage' },
    booking_rescheduled:  { template: 'hivance_booking_rescheduled_v1',       language: 'en_IN', button: 'manage' },
    booking_cancellation: { template: 'hivance_booking_cancelled_v1',         language: 'en_IN', button: 'slug' },
    booking_reminder:     { template: 'hivance_booking_reminder_v1',          language: 'en_IN', button: 'manage' },

    // ---- Bills (T5–T8) ----
    billing:              { template: 'hivance_receipt_v1',                   language: 'en_IN', button: 'receipt' },
    invoice_edit:         { template: 'hivance_bill_corrected_v1',            language: 'en_IN', button: 'receipt' },
    invoice_void:         { template: 'hivance_bill_cancelled_v1',            language: 'en_IN', button: 'receipt' },
    invoice_refund:       { template: 'hivance_refund_issued_v1',             language: 'en_IN', button: 'receipt' },

    // ---- Marketing (T9) ----
    campaign:             { template: 'hivance_salon_offer_v1',               language: 'en_IN', button: 'slug' },

    /*
     * DEPRECATED. `booking` mapped to template:null, so it fell through to a free-text send —
     * and WhatsApp only permits free-form business messages inside the 24-hour window that
     * opens when the CUSTOMER messages first. Almost no reschedule happens inside it, so the
     * send was rejected, the error went to a log nobody reads, and the staff app still toasted
     * "Appointment rescheduled" while the customer was never told.
     *
     * Kept as an alias to the rescheduled template rather than deleted, so an older client
     * still sending `booking` gets a message that actually delivers instead of a 400.
     */
    booking:              { template: 'hivance_booking_rescheduled_v1',       language: 'en_IN', button: 'manage' }
};

/**
 * Handle outgoing messages from the hub (staff JWT) or the booking portal (service key)
 */
exports.handleSendMessage = async (req, res) => {
    let debitedBranchId = null;

    try {
        const { conversationId, to, text, staffUserId, templateVariables, appointmentId } = req.body;

        /*
         * Resolve the message type before anything is authorised against it.
         *
         * The old check was `if (messageType && !allowedTypes.includes(messageType))`,
         * which the caller could defeat by simply not sending the field: the guard was
         * skipped, and the send fell through the template chain to the free-text branch.
         * The portal's key — restricted on paper to booking confirmations — could post any
         * text to any number.
         *
         * So: absent means 'manual' explicitly, unknown types are refused, and the
         * per-path allow-list is then applied to the resolved value. There is no longer a
         * value of this field that skips a check.
         */
        const messageType = typeof req.body.messageType === 'string' && req.body.messageType
            ? req.body.messageType
            : 'manual';

        if (!Object.prototype.hasOwnProperty.call(MESSAGE_TYPES, messageType)) {
            return res.status(400).json({ error: `Unknown messageType: ${messageType}` });
        }

        // ── Branch identity: derived from verified state, never from the request body ──
        let branchId = null;
        let recipientOverride = null;

        if (req.user?.authPath === 'JWT') {
            branchId = req.user.branchId;

            /*
             * A staff token carries its own branch, so it cannot name another one. It can
             * still name someone else's conversation, though, so if one is given we check
             * the conversation actually belongs to this branch — otherwise a logged-in
             * user at salon A could append messages to salon B's thread.
             */
            if (conversationId) {
                const convo = await db.getConversationBranch(conversationId);
                if (!convo) {
                    return res.status(404).json({ error: 'Conversation not found.' });
                }
                if (convo.branch_id && convo.branch_id !== branchId) {
                    return res.status(403).json({ error: 'Conversation belongs to another branch.' });
                }
            }

            /*
             * Booking notices (reschedule / cancellation from the hub's booking sheet)
             * identify the customer by appointment id rather than by a phone number in the
             * body, so the recipient is read from the appointment row here too.
             *
             * The branch still comes from the token — that was never in question on this
             * path — but the destination number was, and a recipient the client names is a
             * recipient nothing verifies. The appointment must belong to the caller's own
             * branch, otherwise a staff member at salon A could message salon B's customer.
             *
             * `to` remains supported for the inbox's own free-text replies, which have a
             * conversation rather than an appointment.
             */
            if (appointmentId) {
                const appt = await db.getAppointmentDispatchContext(appointmentId);
                if (!appt) {
                    return res.status(404).json({ error: 'Appointment not found.' });
                }
                if (appt.branch_id !== branchId) {
                    return res.status(403).json({ error: 'Appointment belongs to another branch.' });
                }
                recipientOverride = appt.customer_phone;
            }
        } else if (req.user?.authPath === 'SERVICE_KEY') {
            if (!req.user.allowedTypes.includes(messageType)) {
                return res.status(403).json({ error: `Service key is not authorized for messageType: ${messageType}` });
            }

            /*
             * The portal must prove which branch it is sending for.
             *
             * It used to pass branchId in the body, which the service key vouched for and
             * nothing verified — one leaked key could drain any salon's wallet, for any
             * branch id it cared to guess. An appointment id is different: the row records
             * which branch owns it, so the branch is read from the database.
             *
             * The recipient comes from the same row. The portal only ever messages the
             * number that made the booking, so taking `to` from the body would let a
             * stolen key redirect a salon's paid confirmation to an arbitrary phone.
             */
            if (!appointmentId) {
                return res.status(400).json({
                    error: 'appointmentId is required for service-key sends.'
                });
            }

            const appt = await db.getAppointmentDispatchContext(appointmentId);
            if (!appt) {
                return res.status(404).json({ error: 'Appointment not found.' });
            }
            if (!appt.branch_id) {
                return res.status(422).json({ error: 'Appointment has no branch.' });
            }

            branchId = appt.branch_id;
            recipientOverride = appt.customer_phone;
        } else {
            // Unreachable while authenticateToken guards this route; explicit so that
            // removing the middleware fails closed rather than sending unauthenticated.
            return res.status(401).json({ error: 'Unauthenticated.' });
        }

        if (!branchId) {
            return res.status(403).json({ error: 'Branch identity missing or invalid in request context.' });
        }

        const recipient = recipientOverride || to;
        if (!recipient || !text) {
            return res.status(400).json({ error: 'Missing required fields (to, text)' });
        }

        const normalizedTo = normalizePhoneToE164(recipient);
        if (!normalizedTo) {
            return res.status(400).json({ error: 'Recipient phone number is not valid.' });
        }

        const sanitizedVars = templateVariables ? sanitizeTemplateVariables(templateVariables) : null;

        /*
         * 1. Mandatory permissions check.
         *
         * `code` is the important part. "Not enabled" is a CONFIGURATION STATE, not a fault —
         * is_premium_enabled defaults FALSE on every newly created branch
         * (handle_new_branch_whatsapp_setup), so a brand-new salon books fine and silently
         * sends nothing until someone turns messaging on.
         *
         * Without a machine-readable code, callers can only see "403" and cannot tell that
         * apart from a genuine authorisation failure — which is exactly how this cost a
         * debugging session. The hub uses this code to show staff "WhatsApp isn't switched on
         * for this branch" instead of a generic error.
         */
        const hasPermission = await db.checkWhatsAppPermissions(branchId, messageType);
        if (!hasPermission) {
            return res.status(403).json({
                error: 'WhatsApp messaging is not enabled for this branch.',
                code: 'MESSAGING_NOT_ENABLED',
                messageType,
            });
        }

        // 2. Mandatory Wallet Credit Check & Debit
        //    Debited before the send so a message never goes out unpaid; refunded below if
        //    the provider rejects it.
        const hasCredit = await db.deductWalletCredit(branchId, 1);
        if (!hasCredit) {
            return res.status(402).json({ error: 'Insufficient message wallet balance.' });
        }
        debitedBranchId = branchId;

        // 3. Send via YCloud, using the resolved type's template
        const spec = MESSAGE_TYPES[messageType];

        /*
         * The button's dynamic URL suffix, resolved from the DATABASE rather than the request.
         *
         * This is the same discipline the recipient phone already follows: a suffix taken from
         * the body would let a caller point a salon's "Manage booking" button at any token they
         * named — including another customer's booking, in a message that salon paid for. The
         * appointment/invoice id is a claim we can verify; a token in a request body is not.
         *
         * A missing suffix is non-fatal. The button then resolves to its static base, which is
         * a real page (the portal root or the salon page) rather than a broken link — a degraded
         * button must never cost the customer the whole message.
         */
        let buttonSuffix = null;
        if (spec.button) {
            try {
                buttonSuffix = await db.resolveButtonSuffix(spec.button, {
                    appointmentId,
                    invoiceId: req.body.invoiceId,
                    branchId
                });
            } catch (err) {
                console.error('[send] could not resolve button suffix', {
                    messageType, kind: spec.button, error: err.message
                });
            }
        }

        let ycloudRes;
        if (spec.template && sanitizedVars) {
            ycloudRes = await ycloud.sendWhatsAppTemplate(
                normalizedTo, spec.template, spec.language, sanitizedVars,
                // Sanitized like any other variable — it is caller-adjacent data going into a URL.
                { buttonSuffix: buttonSuffix ? sanitizeTemplateVariables([buttonSuffix])[0] : null }
            );
        } else if (spec.template) {
            // A template type with no variables cannot be sent as one, and silently
            // downgrading it to free text is how a template-only path becomes an
            // arbitrary-text path.
            await db.refundWalletCredit(branchId, 1);
            debitedBranchId = null;
            return res.status(400).json({ error: `messageType '${messageType}' requires templateVariables.` });
        } else {
            ycloudRes = await ycloud.sendWhatsAppMessage(normalizedTo, text);
        }

        // The send succeeded, so the debit stands.
        debitedBranchId = null;

        // 4. Save in DB if conversation is present
        let savedMessage = null;
        if (conversationId) {
            savedMessage = await db.saveMessage(
                conversationId,
                'OUTBOUND',
                text,
                'SENT',
                ycloudRes?.id || null,
                // staffUserId is a display hint from the client; the token's subject is the
                // identity we can actually stand behind, so it wins.
                req.user?.userId || staffUserId || null
            );
        }

        res.status(200).json({ success: true, message: savedMessage });
    } catch (error) {
        console.error('Error sending manual message:', error.response?.data || error.message);

        /*
         * Give the credit back if we charged for a message that never left.
         *
         * Debit-then-send is the right order — an unpaid send is worse than a refunded one
         * — but only if the refund is real. Without this, every YCloud outage silently
         * billed salons for messages no customer received.
         */
        if (debitedBranchId) {
            await db.refundWalletCredit(debitedBranchId, 1);
        }

        if (!res.headersSent) {
            res.status(502).json({ error: 'Failed to send message' });
        }
    }
};

/**
 * Handle bulk outgoing messages for Campaigns (Path 1 JWT staff/owners only)
 */
exports.handleSendBulkCampaign = async (req, res) => {
    try {
        // Path 2 service keys are not allowed to trigger bulk campaigns
        if (req.user?.authPath === 'SERVICE_KEY') {
            return res.status(403).json({ error: 'Campaign sending is restricted to authenticated staff users.' });
        }

        const branchId = req.user?.branchId;
        if (!branchId) {
            return res.status(403).json({ error: 'Branch identity missing in user token.' });
        }

        const { targets } = req.body;
        if (!targets || !Array.isArray(targets) || targets.length === 0) {
            return res.status(400).json({ error: 'Missing or invalid targets array' });
        }

        // 1. Mandatory Permissions Check
        const hasPermission = await db.checkWhatsAppPermissions(branchId, 'campaign');
        if (!hasPermission) {
            return res.status(403).json({ error: 'WhatsApp campaign messaging is disabled or restricted for this branch.' });
        }

        // 2. Filter Opted-In Targets FIRST before checking or debiting wallet balance
        const optedInTargets = await db.filterOptedInTargets(targets);
        const skipped = targets.length - optedInTargets.length;
        if (skipped > 0) {
            console.log(`[campaign] skipping ${skipped} opted-out recipient(s)`);
        }

        if (optedInTargets.length === 0) {
            return res.status(200).json({ success: true, message: 'No opted-in recipients to send.', skipped, sent: 0 });
        }

        // 3. Deduct Wallet Credit ONLY for actual opted-in recipients
        const hasCredit = await db.deductWalletCredit(branchId, optedInTargets.length);
        if (!hasCredit) {
            return res.status(402).json({ error: `Insufficient message wallet balance for ${optedInTargets.length} campaign messages.` });
        }

        // 4. Return initial 200 OK response
        res.status(200).json({ success: true, message: `Started sending ${optedInTargets.length} campaign messages`, skipped });

        /*
         * Resolved once, outside the loop: the slug and the banner are per-BRANCH, not per
         * recipient, so looking them up per target would be N identical queries.
         *
         * headerImageUrl is optional — T9's image header is only sent when the caller supplies a
         * banner. Without one the template must be approved with a static or no header, so this
         * stays undefined rather than guessing a URL.
         */
        const campaignSuffix = await db
            .resolveButtonSuffix('slug', { branchId })
            .catch(() => null);

        /*
         * NO header image.
         *
         * The design doc originally specified an image header for T9, but the template actually
         * SUBMITTED and approved uses a Text header ("Special offer"). Sending an image
         * parameter to a text-header template is rejected by Meta outright — so passing one
         * here would break every campaign send.
         *
         * sendWhatsAppTemplate() still supports headerImageUrl for a future media template;
         * this path simply must not use it. Kept as an explicit null with this note rather than
         * deleted, so nobody re-adds it from the doc without re-submitting the template.
         */
        const campaignHeaderImage = null;

        // 5. Asynchronously process campaign dispatches in background
        //    The whole list was debited up front, so every failure below owes a refund.
        let failed = 0;

        for (const target of optedInTargets) {
            try {
                const targetPhone = normalizePhoneToE164(target.phoneNumber);
                if (!targetPhone) {
                    failed++;
                    console.error('[campaign] unusable phone number, skipping:', target.phoneNumber);
                    continue;
                }

                const vars = target.templateVariables ? sanitizeTemplateVariables(target.templateVariables) : null;

                /*
                 * Template name and language come from MESSAGE_TYPES, not hardcoded here.
                 *
                 * This previously sent 'salon_marketing_offer' with language 'en' while every
                 * other path used 'en_IN'. A template is registered under ONE language code —
                 * sending it with a different one fails outright, so this call could only ever
                 * have worked if a separate 'en' template existed. Reading from the table means
                 * the campaign path and the /send path can no longer drift.
                 *
                 * T9's image header and slug button (§8) come from the same options object the
                 * transactional path uses.
                 */
                const campaignSpec = MESSAGE_TYPES.campaign;

                let ycloudRes;
                if (vars) {
                    ycloudRes = await ycloud.sendWhatsAppTemplate(
                        targetPhone,
                        campaignSpec.template,
                        campaignSpec.language,
                        vars,
                        {
                            // Resolved from the branch, never from the per-target payload: a
                            // caller-supplied suffix could point a salon's own "Book now" button
                            // at somebody else's page.
                            buttonSuffix: campaignSuffix,
                            headerImageUrl: campaignHeaderImage,
                        }
                    );
                } else {
                    ycloudRes = await ycloud.sendWhatsAppMessage(targetPhone, target.message);
                }

                // Log send to whatsapp_messages for YCloud webhook status tracking
                if (target.orgId && target.customerId && ycloudRes?.id) {
                    try {
                        const conversation = await db.getOrCreateConversation(
                            target.orgId, 
                            branchId, 
                            target.customerId, 
                            targetPhone
                        );
                        await db.saveMessage(
                            conversation.id,
                            'OUTBOUND',
                            target.message || 'Campaign Message',
                            'SENT',
                            ycloudRes.id,
                            req.user?.userId || null
                        );
                    } catch (dbErr) {
                        console.error('[campaign] Failed to log campaign message row:', dbErr.message);
                    }
                }
            } catch (err) {
                failed++;
                console.error(`Failed to send campaign message to ${target.phoneNumber}`, err.response?.data || err.message);
            }
        }

        /*
         * Refund the recipients who never got a message.
         *
         * The wallet was debited for the full opted-in list before the loop started, so a
         * partial failure — a bad number, a provider outage halfway through — left the
         * salon paying for messages that were never sent. One refund for the total rather
         * than one per failure: fewer writes, and the count is exact either way.
         */
        if (failed > 0) {
            const refunded = await db.refundWalletCredit(branchId, failed);
            console.log(`[campaign] ${failed} send(s) failed; ${refunded ? 'refunded' : 'REFUND FAILED for'} ${failed} credit(s)`);
        }

    } catch (error) {
        console.error('Error starting bulk campaign:', error);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Failed to start campaign' });
        }
    }
};

/**
 * POST /api/whatsapp/run-reminders — external trigger for the reminder batch.
 *
 * Exists because this service runs on Render's free tier, which sleeps an idle instance and
 * takes the in-process interval down with it. That happens precisely overnight, when the
 * salon is closed and nothing else is calling us — which is exactly when the next day's
 * reminders come due. An external scheduler hitting this endpoint is what makes reminders
 * happen at all on that tier; the interval is only a warm-instance optimisation.
 *
 * Authenticated by CRON_TRIGGER_KEY rather than the portal's service-key path, because that
 * path mandates a fresh X-Timestamp for replay protection and a generic cron service cannot
 * compute one. Separating the credential also means this endpoint cannot be used to send
 * arbitrary messages even if its key leaks: the only thing it can do is ask the database for
 * reminders that are already due, which is bounded work with no caller-supplied input at all.
 *
 * Idempotent and safe to call as often as you like — claim_due_reminders() hands each booking
 * to exactly one caller, so a redundant hit simply finds nothing to do.
 */
exports.handleRunReminders = async (req, res) => {
    const configured = (process.env.CRON_TRIGGER_KEY || '').trim();

    if (!configured || configured.length < 32) {
        // Fail closed and say why: an unauthenticated endpoint that dispatches paid messages
        // is worse than one that is switched off.
        console.error('[reminders] CRON_TRIGGER_KEY is unset or too short; refusing to run');
        return res.status(503).json({ error: 'Reminder trigger is not configured.' });
    }

    const supplied = (req.headers['x-cron-key'] || '').toString().trim();

    // Length-guarded before timingSafeEqual, which throws on a length mismatch rather than
    // returning false.
    const supplied_buf = Buffer.from(supplied);
    const configured_buf = Buffer.from(configured);
    const ok = supplied_buf.length === configured_buf.length &&
        crypto.timingSafeEqual(supplied_buf, configured_buf);

    if (!ok) {
        return res.status(401).json({ error: 'Invalid trigger key.' });
    }

    const summary = await runReminderBatch();
    return res.status(200).json({ ok: true, ...summary });
};
