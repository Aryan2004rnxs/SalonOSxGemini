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

module.exports = router;
