const { createClient } = require('@supabase/supabase-js');
const WebSocket = require('ws');

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseServiceKey) {
    console.error('Missing Supabase credentials in .env');
}

const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    realtime: { transport: WebSocket }
});

async function findCustomerByPhone(phoneNumber) {
    // Normalise phone number to look for formats like 919876543210 or 9876543210
    const strippedPhone = phoneNumber.replace('+', '');
    const { data, error } = await supabase
        .from('customers')
        // branches(slug) is needed to build a booking.hivance.app link: the new portal
        // is slug-addressed, not UUID-addressed.
        .select('*, organizations(name, slug), branches(slug)')
        .or(`phone_number.eq.${strippedPhone},phone_number.eq.+${strippedPhone}`)
        .limit(1)
        .maybeSingle();

    if (error && error.code !== 'PGRST116') throw error; // PGRST116 is 'no rows returned'
    
    if (!data) {
        // Fallback for unknown customers: fetch the first org just for MVP context, 
        // or return null for org so the AI prompts them to use the directory.
        // For now, we will return null for org_id and let the directory handle it.
        return {
            id: null,
            org_id: null,
            org_name: null,
            branch_id: null,
            branch_slug: null,
            phone_number: strippedPhone
        };
    }

    return {
        ...data,
        org_name: data.organizations?.name || null,
        // Prefer the branch slug (books directly); fall back to the org slug, which
        // renders a branch picker for multi-branch salons.
        branch_slug: data.branches?.slug || data.organizations?.slug || null
    };
}

async function getOrCreateConversation(orgId, branchId, customerId, phoneNumber) {
    // Check for existing conversation
    let { data: conversation, error: selectErr } = await supabase
        .from('whatsapp_conversations')
        .select('*')
        .eq('org_id', orgId)
        .eq('phone_number', phoneNumber)
        .maybeSingle();

    if (selectErr) throw selectErr;

    if (!conversation) {
        // Create new conversation
        const { data: newConv, error: insertErr } = await supabase
            .from('whatsapp_conversations')
            .insert([{
                org_id: orgId,
                branch_id: branchId || null,
                customer_id: customerId || null,
                phone_number: phoneNumber,
                status: 'OPEN',
                unread_count: 0
            }])
            .select()
            .single();

        if (insertErr) throw insertErr;
        return newConv;
    }

    return conversation;
}

async function saveMessage(conversationId, direction, text, status, ycloudMessageId = null, sentByUserId = null) {
    const { data, error } = await supabase
        .from('whatsapp_messages')
        .insert([{
            conversation_id: conversationId,
            direction,
            message_text: text,
            status,
            ycloud_message_id: ycloudMessageId,
            sent_by_user_id: sentByUserId
        }])
        .select()
        .single();
    
    if (error) throw error;
    
    // Update conversation last_message
    await supabase
        .from('whatsapp_conversations')
        .update({ 
            last_message: text,
            last_message_at: new Date().toISOString(),
            status: 'OPEN',
            unread_count: direction === 'INBOUND' ? undefined /* need raw sql or read/increment */ : 0 
        })
        .eq('id', conversationId);

    return data;
}

async function updateMessageStatus(ycloudMessageId, newStatus) {
    const { error } = await supabase
        .from('whatsapp_messages')
        .update({ status: newStatus })
        .eq('ycloud_message_id', ycloudMessageId);
        
    if (error) throw error;
}

/**
 * A customer's phone number can exist under several org rows (one per salon they've
 * booked with — customers.UNIQUE(org_id, phone_number)). We share one WhatsApp number
 * across every org, so a customer replying STOP has no way to mean "just this salon" —
 * they don't know other salons are behind the same number. Flip every row for this
 * phone, across every org, no .limit(1)/.single(): a stray unmatched customer is a
 * silent zero-row update, not an error.
 */
async function optOutPhoneFromMarketing(phoneNumber) {
    const strippedPhone = phoneNumber.replace('+', '');
    const { error } = await supabase
        .from('customers')
        .update({ accepts_marketing: false })
        .or(`phone_number.eq.${strippedPhone},phone_number.eq.+${strippedPhone}`);

    if (error) throw error;
}

/**
 * Drops opted-out phones from a campaign target list before send. This is the one
 * marketing broadcast path (handleSendBulkCampaign) — utility sends (booking
 * confirmations, cancellations, receipts) never call this, since STOP only withdraws
 * consent for marketing, not for messages tied to a transaction the customer started.
 */
async function filterOptedInTargets(targets) {
    const phones = targets.map(t => t.phoneNumber?.replace('+', '')).filter(Boolean);
    if (phones.length === 0) return targets;

    const { data, error } = await supabase
        .from('customers')
        .select('phone_number, accepts_marketing')
        .in('phone_number', phones);

    if (error) throw error;

    const optedOut = new Set(
        (data || []).filter(c => c.accepts_marketing === false).map(c => c.phone_number)
    );
    return targets.filter(t => !optedOut.has(t.phoneNumber?.replace('+', '')));
}

async function getUpcomingAppointments() {
    // Mock implementation for reminders: fetch invoices/appointments for tomorrow
    // This requires an appointments table or analyzing invoices depending on setup
    return [];
}

async function deductWalletCredit(branchId, count = 1) {
    if (!branchId) return false;
    
    // We use a raw RPC or increment if supported, but for now we'll fetch and update
    // In production, an RPC function `decrement_wallet` is safer for concurrency
    const { data: branch, error: fetchErr } = await supabase
        .from('branches')
        .select('message_wallet_balance')
        .eq('id', branchId)
        .single();
        
    if (fetchErr || !branch) return false;
    
    if (branch.message_wallet_balance < count) {
        return false; // Not enough balance
    }
    
    const { error: updateErr } = await supabase
        .from('branches')
        .update({ message_wallet_balance: branch.message_wallet_balance - count })
        .eq('id', branchId);
        
    if (updateErr) return false;
    return true;
}

async function checkWhatsAppPermissions(branchId, messageType) {
    if (!branchId) return true; // If no branch provided, default true (or maybe false depending on strictness)
    
    // 1. Check Admin Premium Permissions
    const { data: adminPerms, error: adminErr } = await supabase
        .from('admin_whatsapp_permissions')
        .select('*')
        .eq('branch_id', branchId)
        .maybeSingle();
        
    if (adminErr) {
        console.error('Error fetching admin permissions:', adminErr);
        return false;
    }
    
    // If no row exists or premium is not enabled, block.
    if (!adminPerms || !adminPerms.is_premium_enabled) {
        return false;
    }
    
    // If Private Setup is requested, ensure it is APPROVED.
    if (adminPerms.setup_type === 'PRIVATE' && adminPerms.private_status !== 'APPROVED') {
        return false;
    }
    
    // 2. Check Manager Settings (Granular)
    const { data: managerSettings, error: managerErr } = await supabase
        .from('branch_whatsapp_settings')
        .select('*')
        .eq('branch_id', branchId)
        .maybeSingle();
        
    if (managerErr) {
        console.error('Error fetching manager settings:', managerErr);
        return false;
    }
    
    // If no settings exist, default block (or assume true if we want loose fallback)
    if (!managerSettings || !managerSettings.is_enabled) {
        return false;
    }
    
    // Check specific type
    if (messageType === 'billing' && !managerSettings.enable_billing_messages) return false;
    if (messageType === 'campaign' && !managerSettings.enable_campaign_messages) return false;
    if ((messageType === 'booking' || messageType === 'booking_confirmation') && !managerSettings.enable_booking_messages) return false;
    
    // Manual messages or types not explicitly handled above are allowed if is_enabled is true
    return true;
}

module.exports = {
    supabase,
    findCustomerByPhone,
    getOrCreateConversation,
    saveMessage,
    updateMessageStatus,
    getUpcomingAppointments,
    deductWalletCredit,
    checkWhatsAppPermissions,
    optOutPhoneFromMarketing,
    filterOptedInTargets
};
