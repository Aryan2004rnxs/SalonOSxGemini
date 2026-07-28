const express = require('express');
const router = express.Router();
const whatsappController = require('../controllers/whatsappController');

// Inbound webhook from YCloud
router.post('/webhook', whatsappController.handleWebhook);

// Outbound message from Frontend (Staff sending message manually or Automated Receipt)
router.post('/send', whatsappController.handleSendMessage);

// Outbound bulk message for Campaigns
router.post('/campaign/send', whatsappController.handleSendBulkCampaign);

module.exports = router;
