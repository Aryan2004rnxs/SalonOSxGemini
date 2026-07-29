require('dotenv').config();
const express = require('express');
const cors = require('cors');
const whatsappRoutes = require('./routes/whatsapp');
const { initScheduler } = require('./scheduler/reminderScheduler');

const app = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors());
app.use(express.json());

// Routes
app.use('/api/whatsapp', whatsappRoutes);

// Health check
app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok', timestamp: new Date() });
});

// Start the server
app.listen(PORT, () => {
    console.log(`WhatsApp Bridge running on port ${PORT}`);
    // Initialize scheduled tasks (like appointment reminders)
    initScheduler();
});
