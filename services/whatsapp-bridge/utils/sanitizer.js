/**
 * Utility functions for phone normalization and template parameter sanitization
 */

/**
 * Normalizes phone numbers to standard E.164 format (+91XXXXXXXXXX for India)
 */
function normalizePhoneToE164(phoneNumber) {
    if (!phoneNumber || typeof phoneNumber !== 'string') return '';

    // Strip out all whitespace, dashes, parens
    let cleaned = phoneNumber.replace(/[\s\-\(\)]/g, '');

    // Remove leading zeroes
    cleaned = cleaned.replace(/^0+/, '');

    // If starts with +, keep + and digits
    if (cleaned.startsWith('+')) {
        const digitsOnly = cleaned.substring(1).replace(/\D/g, '');
        return '+' + digitsOnly;
    }

    // Pure digits
    const digitsOnly = cleaned.replace(/\D/g, '');

    // If 10 digits (e.g. 9876543210), prepend +91
    if (digitsOnly.length === 10) {
        return '+91' + digitsOnly;
    }

    // If 12 digits starting with 91 (e.g. 919876543210), prepend +
    if (digitsOnly.length === 12 && digitsOnly.startsWith('91')) {
        return '+' + digitsOnly;
    }

    return '+' + digitsOnly;
}

/**
 * Sanitizes template variables to prevent injection and visual spoofing
 */
function sanitizeTemplateVariables(variables) {
    if (!Array.isArray(variables)) return [];

    return variables.map(varItem => {
        if (typeof varItem !== 'string') {
            return String(varItem || '');
        }

        // Strip multiline control characters (\r, \n, \t)
        let cleaned = varItem.replace(/[\r\n\t]/g, ' ').trim();

        // Enforce maximum parameter length (100 chars)
        if (cleaned.length > 100) {
            cleaned = cleaned.substring(0, 100);
        }

        return cleaned;
    });
}

module.exports = {
    normalizePhoneToE164,
    sanitizeTemplateVariables
};
