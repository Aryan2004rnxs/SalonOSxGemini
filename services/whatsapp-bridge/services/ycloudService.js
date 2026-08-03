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

/**
 * Send an approved template.
 *
 * ============================================================================
 * WHY THERE ARE NOW THREE COMPONENT TYPES
 * ============================================================================
 * This used to send only a `body` component, which silently capped what any template could
 * do. Two of the nine templates in WHATSAPP_MESSAGE_DESIGN.md need more:
 *
 *   • T1/T2/T4/T5–T8 carry a CTA button whose URL is a static base plus one variable —
 *     `booking.hivance.app/m/` + `{{1}}`. Without a `button` component the suffix is never
 *     sent, so every customer's "Manage booking" button resolves to the bare base URL.
 *   • T9 (offers) has an image header. Without a `header` component the media is missing and
 *     Meta rejects the send.
 *
 * Static buttons and static headers need no parameters and were always fine — this only adds
 * what the DYNAMIC parts require.
 *
 * `opts.buttonSuffix` is the variable part of the URL, NOT the whole URL: the base path is
 * fixed at approval time, so sending a full URL here would produce
 * `booking.hivance.app/m/https://booking.hivance.app/m/xyz`.
 */
async function sendWhatsAppTemplate(to, templateName, languageCode, variables, opts = {}) {
    if (!YCLOUD_API_KEY) {
        console.warn('YCLOUD_API_KEY not set. Mocking send template:', templateName);
        return { id: `mock-${Date.now()}`, status: 'sent' };
    }

    let formattedTo = to.replace(/\D/g, '');
    if (formattedTo.length === 10) {
        formattedTo = '91' + formattedTo;
    }

    const parameters = (variables || []).map(val => ({
        type: 'text',
        text: String(val)
    }));

    const components = [];

    // Header first: Meta requires components in header → body → button order.
    if (opts.headerImageUrl) {
        components.push({
            type: 'header',
            parameters: [{ type: 'image', image: { link: opts.headerImageUrl } }]
        });
    }

    if (parameters.length > 0) {
        components.push({ type: 'body', parameters });
    }

    if (opts.buttonSuffix) {
        components.push({
            type: 'button',
            sub_type: 'url',
            // The button's position in the approved template, as a STRING — Meta rejects a
            // number here. '0' because every template in the design doc has exactly one URL
            // button, and it is first.
            index: String(opts.buttonIndex ?? 0),
            parameters: [{ type: 'text', text: String(opts.buttonSuffix) }]
        });
    }

    try {
        const response = await ycloudApi.post('/whatsapp/messages', {
            from: YCLOUD_WABA_NUMBER,
            to: formattedTo,
            type: 'template',
            template: {
                name: templateName,
                language: { code: languageCode },
                components
            }
        });
        return response.data;
    } catch (error) {
        // The provider's payload names the offending component and variable, which is the only
        // way to debug a template rejection — so log the response body, not just the message.
        console.error('Error sending WhatsApp template via YCloud:', {
            template: templateName,
            detail: error.response?.data || error.message
        });
        throw error;
    }
}

module.exports = {
    sendWhatsAppMessage,
    sendWhatsAppTemplate
};
