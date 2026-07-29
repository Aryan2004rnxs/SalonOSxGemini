const { GoogleGenAI } = require('@google/genai');

const geminiApiKey = process.env.GEMINI_API_KEY;
let ai;
if (geminiApiKey) {
    ai = new GoogleGenAI({ apiKey: geminiApiKey });
}

/**
 * Generate an AI reply for an incoming message
 * @param {string} text - User's incoming message
 * @param {Object} customer - The customer record from DB
 * @param {Object} conversation - The conversation record
 * @returns {Promise<string|null>} The AI response, or null if it shouldn't reply
 */
async function generateReply(text, customer, conversation) {
    if (!ai) {
        console.warn('GEMINI_API_KEY not set. Skipping AI reply.');
        return null;
    }

    try {
        const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
        const isUnknown = !customer.org_id;
        
        let systemPrompt = '';
        
        if (isUnknown || !customer.branch_id) {
            systemPrompt = `You are a helpful assistant for Hivance, a salon booking platform.
The customer's phone number is ${customer.phone_number || ''}. 
They just said: "${text}"

Provide a brief, friendly response. If they want to book an appointment, DO NOT ask for date and time. Instead, tell them to easily find a salon and book by clicking this link: ${frontendUrl}/booking - Keep the response under 2 sentences.`;
        } else {
            systemPrompt = `You are a helpful assistant for a salon named ${customer.org_name || 'our salon'}.
The customer's name is ${customer.full_name || 'there'}. 
They just said: "${text}"

Provide a brief, friendly, and helpful response. If they want to book an appointment, DO NOT ask for date and time. Instead, tell them to easily book by clicking this link: ${frontendUrl}/book/${customer.branch_id}?phone=${customer.phone_number || ''} - Keep the response under 2 sentences.`;
        }

        const response = await ai.models.generateContent({
            model: 'gemini-2.5-flash',
            contents: systemPrompt
        });

        return response.text;
    } catch (error) {
        console.error('Error generating AI reply:', error);
        return null;
    }
}

module.exports = {
    generateReply
};
