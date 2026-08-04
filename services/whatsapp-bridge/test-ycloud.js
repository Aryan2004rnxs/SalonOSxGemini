require('dotenv').config();
const { sendWhatsAppTemplate } = require('./services/ycloudService');

async function run() {
    try {
        console.log('Sending...');
        const res = await sendWhatsAppTemplate(
            '+919876543210',
            'hivance_booking_confirmed_v1',
            'en_IN',
            ['My Salon', 'Aryan', '16 August 2026', '4:00 PM', 'Haircut', 'HV-123', '+91 12345 67890'],
            { buttonSuffix: 'k3n8xq2m' }
        );
        console.log('Success:', res);
    } catch (e) {
        console.error('Error:', e.response?.data || e.message);
    }
}
run();
