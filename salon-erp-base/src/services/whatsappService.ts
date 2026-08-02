// src/services/whatsappService.ts
import { supabase } from '../lib/supabase';

// URL of the new whatsapp-bridge service (adjust for production)
const WHATSAPP_API_URL = import.meta.env.VITE_WHATSAPP_BRIDGE_URL || 'http://localhost:3001/api/whatsapp';

/** Shared so every caller resolves the same base URL. */
export const WHATSAPP_BRIDGE_URL = WHATSAPP_API_URL;

/**
 * POST to the bridge with the signed-in user's Supabase access token attached.
 *
 * The bridge derives the sending branch from this token's claims, so a request without it
 * has no identity to bill or authorise and is rejected. Several call sites used to build
 * their own `fetch` with only a Content-Type header, which worked purely because the
 * bridge's routes were unauthenticated; the moment auth was switched on, those sends would
 * have started failing at 401 with no visible cause. Routing every call through one helper
 * is what stops that from recurring.
 *
 * Throws if there is no session — the caller is not signed in, and sending someone else's
 * message anonymously is not a fallback we want.
 */
export async function bridgePost(path: string, body: unknown): Promise<Response> {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) {
        throw new Error('Not signed in: cannot send WhatsApp messages without a session.');
    }

    return fetch(`${WHATSAPP_API_URL.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify(body),
    });
}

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
/*
 * branchId is deliberately absent from this signature. The bridge derives the sending
 * branch from the caller's access token, so a client-supplied branch is not consulted —
 * keeping the parameter would imply the caller can choose, which is exactly the confusion
 * that let the service-key path bill the wrong salon.
 */
export async function sendMessage(conversationId: string, to: string, text: string, staffUserId: string, messageType: string = 'manual') {
    try {
        // branchId is intentionally not sent: the bridge reads it from the access token's
        // claims, so passing one here would be ignored at best and misleading at worst.
        const response = await bridgePost('send', {
            conversationId,
            to,
            text,
            staffUserId,
            messageType
        });

        if (!response.ok) {
            const detail = await response.json().catch(() => null);
            throw new Error(detail?.error || `Failed to send message: ${response.statusText}`);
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

/**
 * Send Invoice Update Notifications (Edit, Void, Refund)
 */
export async function sendInvoiceUpdateNotification(invoiceId: string, actionType: 'EDIT' | 'VOID' | 'REFUND', staffUserId: string) {
    try {
        // 1. Fetch invoice details
        const { data: invoice, error: invoiceError } = await supabase
            .from('invoices')
            .select(`
                id, branch_id, total_amount,
                customers ( full_name, phone_number )
            `)
            .eq('id', invoiceId)
            .single();

        if (invoiceError || !invoice) {
            console.error('Invoice not found or error fetching for notification:', invoiceError);
            return;
        }

        const customerInfo = Array.isArray(invoice.customers) ? invoice.customers[0] : invoice.customers;
        const phone = customerInfo?.phone_number;
        if (!phone) {
            // Walk-in without a phone number; nowhere to send the message
            return;
        }

        // 2. Fetch branch and organization name
        const { data: branch, error: branchError } = await supabase
            .from('branches')
            .select('name, organizations(name)')
            .eq('id', invoice.branch_id)
            .single();
            
        if (branchError) {
            console.error('Error fetching branch:', branchError);
        }
            
        const branchData = branch as any;
        const orgName = branchData?.organizations?.name;
        const branchName = branchData?.name;
        // If they have multiple branches, it's nice to show both, else just the org name
        const salonName = orgName ? (orgName === branchName ? orgName : `${orgName}`) : 'Our Salon';
        const customerName = customerInfo?.full_name || 'Customer';
        const totalAmount = Number(invoice.total_amount).toLocaleString('en-IN');

        // 3. Determine message payload
        let messageType = '';
        let templateVariables: string[] = [];

        if (actionType === 'EDIT') {
            messageType = 'invoice_edit';
            templateVariables = [customerName, salonName, totalAmount];
        } else if (actionType === 'VOID') {
            messageType = 'invoice_void';
            templateVariables = [customerName, salonName, totalAmount];
        } else if (actionType === 'REFUND') {
            messageType = 'invoice_refund';
            templateVariables = [customerName, salonName, totalAmount];
        }

        // 4. Send via bridge (branch comes from the token, not from the invoice row)
        await bridgePost('send', {
            to: phone,
            text: `Invoice update notification for ${actionType}`, // fallback text
            staffUserId,
            messageType,
            templateVariables,
        });
    } catch (error) {
        console.error('Failed to send invoice update notification:', error);
    }
}

