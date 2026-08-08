// src/services/whatsappService.ts
import { supabase } from '../lib/supabase';
import * as fmt from '../lib/messageFormat';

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
    is_test_account?: boolean;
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
                id, branch_id, total_amount, created_at,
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
        // 2. Salon identity, preferring the owner's public display name over the raw branch name.
        //    salon_profiles is where the customer-facing name and phone live; branches.name is an
        //    internal label ("Main Branch" for most salons).
        const { data: profile } = await supabase
            .from('salon_profiles')
            .select('display_name, public_phone, whatsapp_number')
            .eq('branch_id', invoice.branch_id)
            .maybeSingle();

        const { data: branch, error: branchError } = await supabase
            .from('branches')
            .select('name, organizations(name)')
            .eq('id', invoice.branch_id)
            .single();

        if (branchError) {
            console.error('Error fetching branch:', branchError);
        }

        const branchData = branch as any;
        const salonName = fmt.nonEmpty(
            profile?.display_name?.trim() || branchData?.organizations?.name,
            'Your salon'
        );
        const salonPhone = fmt.contactNumber(profile?.public_phone || profile?.whatsapp_number);

        /*
         * 3. T6 / T7 / T8 variables (WHATSAPP_MESSAGE_DESIGN.md §8).
         *
         * All three templates share ONE shape, which is why they can share this block:
         *
         *   {{1}} salon name   {{2}} amount   {{3}} original bill date   {{4}} salon phone
         *
         * The previous payload was [customerName, salonName, totalAmount] — a different order,
         * a variable the templates don't have, and no date or phone. Against the approved
         * templates that would have printed the customer's name where the salon belongs and left
         * the closing sentence with no number to call.
         *
         * The amount carries no ₹: the templates supply the symbol, so including it here would
         * render "₹₹1,200".
         */
        const amount = fmt.inr(invoice.total_amount);
        const billDate = fmt.mediumDate(String(invoice.created_at).slice(0, 10));

        const MESSAGE_TYPE_BY_ACTION = {
            EDIT: 'invoice_edit',
            VOID: 'invoice_void',
            REFUND: 'invoice_refund',
        } as const;

        const messageType = MESSAGE_TYPE_BY_ACTION[actionType];
        const templateVariables = [salonName, amount, billDate, salonPhone];

        /*
         * 4. Send via the bridge.
         *
         * `invoiceId` is what lets the bridge resolve this bill's public_token for the `View bill`
         * button (migration 015) — read from the database rather than sent as a URL, so a caller
         * cannot aim a salon's button at another customer's bill.
         *
         * `to` is still sent because an invoice notification has no appointment to derive the
         * recipient from; the branch comes from the staff token either way.
         */
        await bridgePost('send', {
            to: phone,
            invoiceId,
            text: `Your bill at ${salonName} was updated. Amount: ₹${amount}.`,
            staffUserId,
            messageType,
            templateVariables,
        });
    } catch (error) {
        console.error('Failed to send invoice update notification:', error);
    }
}

export interface BookingConfirmationArgs {
    appointmentId: string;
    branchId: string;
    salonName: string | null;
    customerName: string | null;
    /** YYYY-MM-DD */
    date: string;
    /** HH:MM[:SS] */
    startTime: string;
    services: string[];
    referenceCode: string | null;
}

/**
 * Confirm a staff-created booking to the customer, immediately.
 *
 * ============================================================================
 * WHY THIS EXISTS
 * ============================================================================
 * Only the public portal sent booking confirmations. A booking made by staff — a phone-in, or a
 * rebooking at the chair — told the customer nothing at all. They had agreed a date out loud and
 * then received silence, so the salon's own records and the customer's memory were the only two
 * copies of the appointment.
 *
 * Sending it in the same breath as making the booking is what makes on-the-spot rebooking work.
 * The customer agreed to this date seconds ago, so the message reads as a receipt for something
 * they just did. The same message arriving days later reads as the salon booking them unprompted
 * — which is the reason a delayed "recall reminder" is the wrong design and this is the right one.
 *
 * After this, the appointment is an ordinary booking: the existing reminder scheduler
 * (claim_due_reminders, migration 012) owns the pre-visit nudge. Nothing else to maintain.
 *
 * ============================================================================
 * WHY IT NEVER THROWS
 * ============================================================================
 * The appointment is already committed by the time this runs. A wallet balance of zero, a cold
 * Render instance or a flaky counter connection must not make a booking that DID happen look
 * like it failed — the stylist would rebook, and the customer would get two appointments.
 * Failures are logged and swallowed.
 */
export async function sendBookingConfirmation(args: BookingConfirmationArgs): Promise<void> {
    try {
        // The customer-facing identity, same precedence the invoice path uses: the owner's
        // public display name beats the internal branch label ("Main Branch" for most salons).
        const { data: profile } = await supabase
            .from('salon_profiles')
            .select('display_name, public_phone, whatsapp_number')
            .eq('branch_id', args.branchId)
            .maybeSingle();

        const salonName = fmt.nonEmpty(
            profile?.display_name?.trim() || args.salonName,
            'Your salon'
        );
        const salonPhone = fmt.contactNumber(profile?.public_phone || profile?.whatsapp_number);

        /*
         * hivance_booking_confirmed_v1 requires exactly 7 variables, in this order
         * (WHATSAPP_MESSAGE_DESIGN.md §8 — same contract the portal sends):
         *
         *   {{1}} salon display name        {{5}} service summary
         *   {{2}} customer first name       {{6}} reference code
         *   {{3}} long date                 {{7}} salon public phone
         *   {{4}} time
         *
         * The manage-link button is resolved by the bridge from the appointment row, so it is
         * not a variable here. .toUpperCase() on the time so '4:00 pm' matches the approved
         * sample '4:00 PM' — a mismatch against the registered template is rejected outright.
         */
        const templateVariables = [
            salonName,
            fmt.firstName(args.customerName),
            fmt.longDate(args.date),
            fmt.clockTime(args.startTime).toUpperCase(),
            fmt.serviceSummary(args.services),
            fmt.nonEmpty(args.referenceCode, 'Your booking'),
            salonPhone,
        ];

        /*
         * `appointmentId` and no `to`.
         *
         * The bridge reads the recipient AND the branch from the appointment row, and rejects an
         * appointment belonging to another branch. Passing a phone number from here would make
         * the destination something the client asserts rather than something the database
         * verifies — the same reasoning that keeps branchId out of the portal's request body.
         */
        const res = await bridgePost('send', {
            appointmentId: args.appointmentId,
            text:
                `Your appointment at ${salonName} is confirmed for ` +
                `${fmt.longDate(args.date)} at ${fmt.clockTime(args.startTime)}.`,
            messageType: 'booking_confirmation',
            templateVariables,
        });

        if (!res.ok) {
            // Read the body: the bridge explains itself (insufficient wallet, template mismatch,
            // branch conflict), and losing that leaves only "it didn't arrive".
            const detail = await res.text().catch(() => '');
            console.error('[sendBookingConfirmation] bridge rejected the send', res.status, detail);
        }
    } catch (error) {
        console.error('[sendBookingConfirmation] failed', error);
    }
}

