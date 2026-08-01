const db = require('../services/dbService');
const ycloud = require('../services/ycloudService');
const ai = require('../services/aiService');

/**
 * Handle incoming webhooks from YCloud
 */
exports.handleWebhook = async (req, res) => {
    try {
        const payload = req.body;
        
        // YCloud sends verification challenges sometimes (if they do, respond appropriately)
        if (payload.type === 'verification') {
            return res.status(200).send(payload.challenge);
        }

        // 1. Immediately acknowledge the webhook to prevent YCloud from retrying and causing spam loops
        res.status(200).send('OK');

        // Webhooks can contain messages or status updates
        if (payload.type === 'whatsapp.inbound_message.received' || payload.type === 'message.received') {
            const msgObj = payload.whatsappInboundMessage || payload.message;
            // Only process if it's explicitly inbound or not from our own system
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

// Matches a message that is ONLY an opt-out keyword (plus stray punctuation/whitespace),
// not a sentence that happens to contain the word — "stop" inside a longer question
// should still reach the AI reply, not silently unsubscribe someone.
const OPT_OUT_PATTERN = /^\s*(stop|unsubscribe)[\s.!]*$/i;

async function handleIncomingMessage(message) {
    const fromPhone = message.from; // User's phone number
    const text = message.text?.body || '';
    const messageId = message.id;

    if (!fromPhone || !text) return;

    // 0. Opt-out short-circuit. Marketing-only per WhatsApp's own template categories —
    // booking confirmations/cancellations/reminders are Utility, not Marketing, and are
    // sent on separate code paths that never check accepts_marketing.
    if (OPT_OUT_PATTERN.test(text)) {
        try {
            await db.optOutPhoneFromMarketing(fromPhone);
            await ycloud.sendWhatsAppMessage(
                fromPhone,
                "You won't receive offers or promotions from us again. You'll still get messages about appointments you book."
            );
        } catch (err) {
            console.error('Failed to process opt-out for', fromPhone, err.response?.data || err.message);
        }
        return;
    }

    // 1. Find Customer
    const customer = await db.findCustomerByPhone(fromPhone);

    // If no customer is found, we might want to create a Lead or associate with a default Org.
    // For now, we will drop the message or use a central Org. 
    // Assuming HIVANCE creates customers first, or we define a fallback Org here.
    if (!customer) {
        console.warn(`Message from unknown customer ${fromPhone}. Create customer first or define fallback logic.`);
        // Note: For MVP, if customer doesn't exist, we can't tie it to a branch easily.
        // We could insert a basic record into whatsapp_conversations if we relax org_id foreign key, 
        // but org_id is NOT NULL in conversations right now.
        return;
    }

    // 2. Create or Get Conversation if we know the organization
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
    } else {
        console.log(`Unknown customer ${fromPhone}, skipping conversation save.`);
    }

    // 4. (Optional) AI Reply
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
 * Handle manual outgoing messages sent from the React Frontend
 */
exports.handleSendMessage = async (req, res) => {
    try {
        const { conversationId, to, text, staffUserId, branchId, messageType, templateVariables } = req.body;
        console.log(`[whatsappController] Received send message request for ${to}, messageType: ${messageType}`);

        if (!to || !text) {
            return res.status(400).json({ error: 'Missing required fields (to, text)' });
        }

        // Check Permissions
        if (branchId) {
            const hasPermission = await db.checkWhatsAppPermissions(branchId, req.body.messageType || 'manual');
            if (!hasPermission) {
                return res.status(403).json({ error: 'WhatsApp messaging is disabled or restricted for this branch/type.' });
            }
        }

        // Check wallet balance
        if (branchId) {
            const hasCredit = await db.deductWalletCredit(branchId, 1);
            if (!hasCredit) {
                return res.status(402).json({ error: 'Insufficient message wallet balance.' });
            }
        }

        // Send via YCloud
        let ycloudRes;
        if (req.body.messageType === 'billing' && req.body.templateVariables) {
            ycloudRes = await ycloud.sendWhatsAppTemplate(to, 'salon_walkin_receipt', 'en_IN', req.body.templateVariables);
        } else if (req.body.messageType === 'booking_confirmation' && req.body.templateVariables) {
            ycloudRes = await ycloud.sendWhatsAppTemplate(to, 'salon_booking_confirmation', 'en_IN', req.body.templateVariables);
        } else if (req.body.messageType === 'invoice_edit' && req.body.templateVariables) {
            ycloudRes = await ycloud.sendWhatsAppTemplate(to, 'salon_invoice_edit', 'en_IN', req.body.templateVariables);
        } else if (req.body.messageType === 'invoice_void' && req.body.templateVariables) {
            ycloudRes = await ycloud.sendWhatsAppTemplate(to, 'salon_invoice_void', 'en_IN', req.body.templateVariables);
        } else if (req.body.messageType === 'invoice_refund' && req.body.templateVariables) {
            ycloudRes = await ycloud.sendWhatsAppTemplate(to, 'salon_invoice_refund', 'en_IN', req.body.templateVariables);
        } else {
            ycloudRes = await ycloud.sendWhatsAppMessage(to, text);
        }

        // Save in DB if it's part of a conversation
        let savedMessage = null;
        if (conversationId) {
            savedMessage = await db.saveMessage(
                conversationId, 
                'OUTBOUND', 
                text, 
                'SENT', 
                ycloudRes.id, 
                null
            );
        }

        res.status(200).json({ success: true, message: savedMessage });
    } catch (error) {
        console.error('Error sending manual message:', error);
        res.status(500).json({ error: 'Failed to send message' });
    }
};

/**
 * Handle bulk outgoing messages for Campaigns
 */
exports.handleSendBulkCampaign = async (req, res) => {
    try {
        const { targets, branchId } = req.body;

        if (!targets || !Array.isArray(targets) || targets.length === 0) {
            return res.status(400).json({ error: 'Missing or invalid targets array' });
        }

        // Check Permissions
        if (branchId) {
            const hasPermission = await db.checkWhatsAppPermissions(branchId, req.body.messageType || 'campaign');
            if (!hasPermission) {
                return res.status(403).json({ error: 'WhatsApp campaign messaging is disabled or restricted for this branch.' });
            }
        }

        // Check wallet balance for bulk send
        if (branchId) {
            const hasCredit = await db.deductWalletCredit(branchId, targets.length);
            if (!hasCredit) {
                return res.status(402).json({ error: 'Insufficient message wallet balance for campaign.' });
            }
        }

        // Drop anyone who has opted out of marketing before we report a count or send
        // anything — this is a Marketing-category send, so accepts_marketing applies.
        const optedInTargets = await db.filterOptedInTargets(targets);
        const skipped = targets.length - optedInTargets.length;
        if (skipped > 0) {
            console.log(`[campaign] skipping ${skipped} opted-out recipient(s)`);
        }

        // Send messages asynchronously in the background so we don't block the response
        // In production, use a job queue like BullMQ
        res.status(200).json({ success: true, message: `Started sending ${optedInTargets.length} messages`, skipped });

        for (const target of optedInTargets) {
            try {
                // Send via YCloud
                if (target.templateVariables) {
                    await ycloud.sendWhatsAppTemplate(target.phoneNumber, 'salon_marketing_offer', 'en', target.templateVariables);
                } else {
                    await ycloud.sendWhatsAppMessage(target.phoneNumber, target.message);
                }
                
                // If we want to log these to whatsapp_messages, we need the conversation_id
                // For now, campaigns are treated as broadcasts and tracked in active_campaigns
            } catch (err) {
                console.error(`Failed to send campaign message to ${target.phoneNumber}`, err.response?.data || err.message);
            }
        }

    } catch (error) {
        console.error('Error starting bulk campaign:', error);
        // Do not return 500 if we already returned 200
        if (!res.headersSent) {
            res.status(500).json({ error: 'Failed to start campaign' });
        }
    }
};
