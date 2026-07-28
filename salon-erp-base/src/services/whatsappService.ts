// src/services/whatsappService.ts
import { supabase } from '../lib/supabase';

// URL of the new whatsapp-bridge service (adjust for production)
const WHATSAPP_API_URL = import.meta.env.VITE_WHATSAPP_API_URL || 'http://localhost:3001/api/whatsapp';

export interface WhatsAppConversation {
    id: string;
    org_id: string;
    branch_id: string;
    customer_id: string;
    phone_number: string;
    last_message: string;
    last_message_at: string;
    status: 'OPEN' | 'CLOSED' | 'SNOOZED';
    unread_count: number;
    created_at: string;
    customer?: {
        full_name: string;
    };
}

export interface WhatsAppMessage {
    id: string;
    conversation_id: string;
    direction: 'INBOUND' | 'OUTBOUND';
    message_text: string;
    message_type: string;
    status: 'SENT' | 'DELIVERED' | 'READ' | 'RECEIVED' | 'FAILED';
    ycloud_message_id: string;
    sent_by_user_id?: string;
    created_at: string;
}

/**
 * Fetch all conversations for the current branch/org
 */
export async function getConversations(): Promise<WhatsAppConversation[]> {
    const { data, error } = await supabase
        .from('whatsapp_conversations')
        .select(`
            *,
            customer:customers(full_name)
        `)
        .order('last_message_at', { ascending: false });

    if (error) {
        console.error('Error fetching conversations:', error);
        throw error;
    }

    return data as WhatsAppConversation[];
}

/**
 * Fetch messages for a specific conversation
 */
export async function getMessages(conversationId: string): Promise<WhatsAppMessage[]> {
    const { data, error } = await supabase
        .from('whatsapp_messages')
        .select('*')
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: true });

    if (error) {
        console.error('Error fetching messages:', error);
        throw error;
    }

    return data as WhatsAppMessage[];
}

/**
 * Send a message via the Node.js backend
 */
export async function sendMessage(conversationId: string, to: string, text: string, staffUserId: string) {
    try {
        const response = await fetch(`${WHATSAPP_API_URL}/send`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                conversationId,
                to,
                text,
                staffUserId
            }),
        });

        if (!response.ok) {
            throw new Error(`Failed to send message: ${response.statusText}`);
        }

        const data = await response.json();
        return data;
    } catch (error) {
        console.error('SendMessage error:', error);
        throw error;
    }
}
