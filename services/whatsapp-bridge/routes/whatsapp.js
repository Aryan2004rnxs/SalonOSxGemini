const express = require('express');
const router = express.Router();
const whatsappController = require('../controllers/whatsappController');
const { authenticateToken } = require('../middleware/authMiddleware');
const { rateLimiter } = require('../middleware/rateLimiter');

// Inbound webhook from YCloud (Public for YCloud servers)
router.post('/webhook', whatsappController.handleWebhook);

// Outbound message (Staff sending manually, invoice receipts, or booking portal confirmation)
router.post('/send', authenticateToken, rateLimiter, whatsappController.handleSendMessage);

// Outbound bulk message for Campaigns (Path 1 JWT staff/owners only)
router.post('/campaign/send', authenticateToken, rateLimiter, whatsappController.handleSendBulkCampaign);

/*
 * Appointment reminder dispatch, for an external scheduler to poke.
 *
 * Deliberately outside authenticateToken: it uses its own CRON_TRIGGER_KEY (checked in the
 * handler) because the service-key path requires a fresh X-Timestamp that a generic cron
 * service cannot produce. Not rate-limited either — the handler takes no caller input and
 * claim_due_reminders() bounds the work, so a flood of calls costs one cheap query each and
 * finds nothing left to send.
 */
router.post('/run-reminders', whatsappController.handleRunReminders);

module.exports = router;
