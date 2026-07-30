const axios = require('axios');

const YCLOUD_API_KEY = process.env.YCLOUD_API_KEY;
const YCLOUD_WABA_NUMBER = process.env.YCLOUD_WABA_NUMBER; // Your WhatsApp number (e.g. 9422767020)

const ycloudApi = axios.create({
    baseURL: 'https://api.ycloud.com/v2',
    headers: {
        'X-API-Key': YCLOUD_API_KEY,
        'Content-Type': 'application/json'
    }
});

/**
 * Send a WhatsApp text message using YCloud
 * @param {string} to - The recipient phone number
 * @param {string} text - The message body
 * @returns {Promise<Object>} The API response (contains message ID)
 */
async function sendWhatsAppMessage(to, text) {
    if (!YCLOUD_API_KEY) {
        console.warn('YCLOUD_API_KEY not set. Mocking send message:', text);
        return { id: `mock-${Date.now()}`, status: 'sent' };
    }
    
    // Automatically prepend India country code if it's a 10-digit number
    let formattedTo = to.replace(/\D/g, '');
    if (formattedTo.length === 10) {
        formattedTo = '91' + formattedTo;
    }

    try {
        const response = await ycloudApi.post('/whatsapp/messages', {
            from: YCLOUD_WABA_NUMBER,
            to: formattedTo,
            type: 'text',
            text: {
                body: text
            }
        });
        return response.data;
    } catch (error) {
        console.error('Error sending WhatsApp message via YCloud:', error.response?.data || error.message);
        throw error;
    }
}

async function sendWhatsAppTemplate(to, templateName, languageCode, variables) {
    if (!YCLOUD_API_KEY) {
        console.warn('YCLOUD_API_KEY not set. Mocking send template:', templateName);
        return { id: `mock-${Date.now()}`, status: 'sent' };
    }

    let formattedTo = to.replace(/\D/g, '');
    if (formattedTo.length === 10) {
        formattedTo = '91' + formattedTo;
    }

    const parameters = variables.map(val => ({
        type: 'text',
        text: String(val)
    }));

    try {
        const response = await ycloudApi.post('/whatsapp/messages', {
            from: YCLOUD_WABA_NUMBER,
            to: formattedTo,
            type: 'template',
            template: {
                name: templateName,
                language: { code: languageCode },
                components: [
                    {
                        type: 'body',
                        parameters: parameters
                    }
                ]
            }
        });
        return response.data;
    } catch (error) {
        console.error('Error sending WhatsApp template via YCloud:', error.response?.data || error.message);
        throw error;
    }
}

module.exports = {
    sendWhatsAppMessage,
    sendWhatsAppTemplate
};
