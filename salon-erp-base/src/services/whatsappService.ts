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
export async function sendMessage(conversationId: string, to: string, text: string, staffUserId: string, branchId: string, messageType: string = 'manual') {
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
                staffUserId,
                branchId,
                messageType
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

/**
 * WhatsApp Settings & Permissions Interfaces
 */
export interface WhatsAppSettings {
    branch_id: string;
    is_enabled: boolean;
    enable_billing_messages: boolean;
    enable_campaign_messages: boolean;
    enable_booking_messages: boolean;
}

export interface WhatsAppPermissions {
    branch_id: string;
    is_premium_enabled: boolean;
    setup_type: 'UNIVERSAL' | 'PRIVATE';
    private_number: string | null;
    private_status: 'NONE' | 'PENDING' | 'APPROVED' | 'REJECTED';
}

/**
 * Fetch WhatsApp Manager Settings
 */
export async function getWhatsAppSettings(branchId: string): Promise<WhatsAppSettings | null> {
    const { data, error } = await supabase
        .from('branch_whatsapp_settings')
        .select('*')
        .eq('branch_id', branchId)
        .maybeSingle();

    if (error) {
        console.error('Error fetching WhatsApp settings:', error);
        return null;
    }
    return data as WhatsAppSettings;
}

/**
 * Update WhatsApp Manager Settings
 */
export async function updateWhatsAppSettings(branchId: string, updates: Partial<WhatsAppSettings>) {
    const { error } = await supabase
        .from('branch_whatsapp_settings')
        .update(updates)
        .eq('branch_id', branchId);

    if (error) {
        console.error('Error updating WhatsApp settings:', error);
        throw error;
    }
}

/**
 * Fetch Admin WhatsApp Permissions
 */
export async function getWhatsAppPermissions(branchId: string): Promise<WhatsAppPermissions | null> {
    const { data, error } = await supabase
        .from('admin_whatsapp_permissions')
        .select('*')
        .eq('branch_id', branchId)
        .maybeSingle();

    if (error) {
        console.error('Error fetching WhatsApp permissions:', error);
        return null;
    }
    return data as WhatsAppPermissions;
}

/**
 * Request a Private WhatsApp Number
 */
export async function requestPrivateNumber(branchId: string, phoneNumber: string) {
    const { error } = await supabase.rpc('request_private_whatsapp_number', {
        p_branch_id: branchId,
        p_phone_number: phoneNumber
    });

    if (error) {
        console.error('Error requesting private WhatsApp number:', error);
        throw error;
    }
}
