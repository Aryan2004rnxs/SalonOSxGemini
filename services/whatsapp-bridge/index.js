require('dotenv').config();
const express = require('express');
const cors = require('cors');
const whatsappRoutes = require('./routes/whatsapp');
const { initScheduler } = require('./scheduler/reminderScheduler');

const app = express();
const PORT = process.env.PORT || 3001;

const ALLOWED_ORIGINS = [
  'https://hub.hivance.app',
  'https://www.hub.hivance.app',
  'https://booking.hivance.app',
  'http://localhost:5173',
  'http://localhost:3000',
  'http://localhost:4173'
];

const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (like mobile apps, cURL, or server-to-server YCloud webhooks)
    if (!origin || ALLOWED_ORIGINS.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('CORS policy: Access denied for this origin.'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Internal-Service-Key', 'X-Timestamp', 'X-Signature']
};

// Middleware
app.use(cors(corsOptions));

/*
 * Body size cap.
 *
 * express.json() defaults to 100kb, which is generous for this service: the largest
 * legitimate body is a campaign target list, and a WhatsApp message is capped at 4096
 * characters by WhatsApp itself. An explicit limit keeps a single request from parsing
 * megabytes of JSON on a small Render instance before any auth middleware runs.
 */
app.use(express.json({ limit: '64kb' }));

// Routes
app.use('/api/whatsapp', whatsappRoutes);

// Health check
app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok', timestamp: new Date() });
});

// Generic Error Handler (Mask internal stack traces in production)
app.use((err, req, res, next) => {
    console.error('[Unhandled Error]', err.stack || err.message);
    if (res.headersSent) return next(err);

    // A malformed or oversized JSON body is the client's fault, not ours, and returning
    // 500 for it makes a bad request look like an outage in the logs.
    if (err.type === 'entity.too.large') {
        return res.status(413).json({ error: 'Request body too large.' });
    }
    if (err instanceof SyntaxError && 'body' in err) {
        return res.status(400).json({ error: 'Malformed JSON body.' });
    }
    if (err.message && err.message.startsWith('CORS policy')) {
        return res.status(403).json({ error: err.message });
    }

    /*
     * Never echo an internal error message to the caller.
     *
     * `err.message` here can be a Postgres error, a Supabase URL, or a JWKS failure —
     * details that help an attacker map the service. The real message is logged above.
     */
    res.status(err.status || 500).json({ error: 'Internal server error' });
});

// Start the server
app.listen(PORT, () => {
    console.log(`WhatsApp Bridge running on port ${PORT}`);
    initScheduler();
});
