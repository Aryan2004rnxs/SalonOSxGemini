const { createClient } = require('@supabase/supabase-js');
const WebSocket = require('ws');

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

/*
 * Fail at boot, not at the first query.
 *
 * This used to console.error and carry on, which meant the process started, passed its
 * health check, accepted traffic, and only then failed inside createClient with
 * "supabaseUrl is required" — a 500 per request with the real cause buried in a stack
 * trace. Every code path in this file needs these two values, so a missing one is a
 * configuration error that should stop the deploy.
 */
if (!supabaseUrl || !supabaseServiceKey) {
    throw new Error(
        'Missing Supabase credentials: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are ' +
        'both required. The bridge reads and writes with the service role and cannot ' +
        'run without them.'
    );
}

const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    realtime: { transport: WebSocket }
});

/**
 * Phone numbers are matched with a bare (no `+`) and a `+`-prefixed form because the
 * column holds both, depending on which screen created the row.
 *
 * Built from digits only. `normalizePhoneToE164` runs before every call here, but this
 * value is interpolated into a PostgREST filter expression — a comma or a dot in it would
 * be read as filter syntax rather than data. Stripping to digits makes that structurally
 * impossible instead of relying on the caller having sanitised first.
 */
function phoneOrFilter(phoneNumber) {
    const digits = String(phoneNumber || '').replace(/\D/g, '');
    if (!digits) return null;
    return `phone_number.eq.${digits},phone_number.eq.+${digits}`;
}

async function findCustomerByPhone(phoneNumber) {
    const digits = String(phoneNumber || '').replace(/\D/g, '');
    const filter = phoneOrFilter(phoneNumber);
    if (!filter) return null;

    const { data, error } = await supabase
        .from('customers')
        // branches(slug) is needed to build a booking.hivance.app link: the new portal
        // is slug-addressed, not UUID-addressed.
        .select('*, organizations(name, slug), branches(slug)')
        .or(filter)
        .limit(1)
        .maybeSingle();

    if (error && error.code !== 'PGRST116') throw error; // PGRST116 is 'no rows returned'

    /*
     * Unknown number -> null.
     *
     * This used to return a synthetic object with null ids, which meant the caller's
     * `if (!customer) return;` guard could never fire — the object was truthy. Every
     * stranger who messaged the WhatsApp number fell through to the AI reply path, so an
     * unrecognised sender cost a Gemini call and an outbound message. Returning null lets
     * that guard do the job it was written for; callers that want to greet strangers can
     * decide to, explicitly.
     */
    if (!data) return null;

    return {
        ...data,
        phone_number: data.phone_number || digits,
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

    /*
     * Refresh the conversation preview.
     *
     * Inbound goes through an RPC because the unread count has to be incremented, and
     * PostgREST has no expression syntax for `unread_count = unread_count + 1`. The old
     * code passed `undefined` for it, which the client library drops from the JSON body
     * entirely — so the column was never written and the hub's unread badge has never
     * counted anything. Read-then-write would also have raced two inbound messages
     * arriving together.
     *
     * Outbound has nothing to increment: staff replying is what clears the badge, so it
     * resets to zero and can stay a plain update.
     */
    if (direction === 'INBOUND') {
        const { error: bumpErr } = await supabase.rpc('bump_conversation_on_inbound', {
            p_conversation_id: conversationId,
            p_last_message: text
        });
        // A failed preview update must not lose the message that was already stored.
        if (bumpErr) console.error('[saveMessage] bump_conversation_on_inbound failed:', bumpErr.message);
    } else {
        const { error: updErr } = await supabase
            .from('whatsapp_conversations')
            .update({
                last_message: text,
                last_message_at: new Date().toISOString(),
                status: 'OPEN',
                unread_count: 0
            })
            .eq('id', conversationId);
        if (updErr) console.error('[saveMessage] conversation update failed:', updErr.message);
    }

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
    const filter = phoneOrFilter(phoneNumber);
    if (!filter) return false;

    // .select() makes the update report which rows it touched, so the caller can tell
    // "we opted them out" from "this number was never on file" — the latter must not
    // trigger a confirmation reply.
    const { data, error } = await supabase
        .from('customers')
        .update({ accepts_marketing: false })
        .or(filter)
        .select('id');

    if (error) throw error;
    return Array.isArray(data) && data.length > 0;
}

/**
 * Drops opted-out phones from a campaign target list before send. This is the one
 * marketing broadcast path (handleSendBulkCampaign) — utility sends (booking
 * confirmations, cancellations, receipts) never call this, since STOP only withdraws
 * consent for marketing, not for messages tied to a transaction the customer started.
 */
async function filterOptedInTargets(targets) {
    const digitsOf = (p) => String(p || '').replace(/\D/g, '');

    // Both stored forms are queried, since the column holds '+91…' and '91…' alike. The
    // old version only sent the bare form, so a customer stored with a leading + was
    // treated as having no preference on record and kept receiving marketing after STOP.
    const digits = targets.map(t => digitsOf(t.phoneNumber)).filter(Boolean);
    if (digits.length === 0) return targets;

    const candidates = [...new Set([...digits, ...digits.map(d => `+${d}`)])];

    const { data, error } = await supabase
        .from('customers')
        .select('phone_number, accepts_marketing')
        .in('phone_number', candidates);

    if (error) throw error;

    const optedOut = new Set(
        (data || [])
            .filter(c => c.accepts_marketing === false)
            .map(c => digitsOf(c.phone_number))
    );
    return targets.filter(t => !optedOut.has(digitsOf(t.phoneNumber)));
}

async function getUpcomingAppointments() {
    // Mock implementation for reminders: fetch invoices/appointments for tomorrow
    // This requires an appointments table or analyzing invoices depending on setup
    return [];
}

/**
 * Debit a branch's message wallet. Returns false if nothing was taken.
 *
 * Delegates to the `decrement_message_wallet` RPC (migration 010), which does the balance
 * test inside the UPDATE's WHERE clause. The previous implementation read the balance and
 * wrote back `read - count` in two separate statements: two concurrent sends both read the
 * same number, both subtracted one from it, and one message went out free. Campaign sends
 * fan out in a loop over the same branch, so that window was hit routinely rather than
 * rarely.
 */
async function deductWalletCredit(branchId, count = 1) {
    if (!branchId || !Number.isInteger(count) || count < 1) return false;

    const { data, error } = await supabase.rpc('decrement_message_wallet', {
        p_branch_id: branchId,
        p_count: count
    });

    if (error) {
        console.error('[deductWalletCredit] RPC failed:', error.message);
        return false;
    }
    return data === true;
}

/**
 * Return credits after a send that was already paid for failed at the provider.
 *
 * Credits are debited before the YCloud call, because a send that goes out unpaid is worse
 * than one that is charged and refunded. That ordering is only defensible if the refund
 * actually happens — otherwise a provider outage quietly bills salons for messages no
 * customer received.
 */
async function refundWalletCredit(branchId, count = 1) {
    if (!branchId || !Number.isInteger(count) || count < 1) return false;

    const { data, error } = await supabase.rpc('refund_message_wallet', {
        p_branch_id: branchId,
        p_count: count
    });

    if (error) {
        // Logged loudly: this is money owed to a salon that we failed to return.
        console.error('[refundWalletCredit] REFUND FAILED', { branchId, count, error: error.message });
        return false;
    }
    return data === true;
}

/**
 * Resolve which branch a conversation belongs to.
 *
 * Used to verify that a staff member's token grants them access to the conversation they
 * are posting into, rather than taking the branch from the request body.
 */
async function getConversationBranch(conversationId) {
    if (!conversationId) return null;

    const { data, error } = await supabase
        .from('whatsapp_conversations')
        .select('id, org_id, branch_id')
        .eq('id', conversationId)
        .maybeSingle();

    if (error) {
        console.error('[getConversationBranch] lookup failed:', error.message);
        return null;
    }
    return data || null;
}

/**
 * Resolve the branch that owns an appointment, and the phone number recorded on it.
 *
 * This is how the booking-portal path gets its branch identity. The portal authenticates
 * with a shared service key, so anything it puts in the request body is only as
 * trustworthy as that key — and a key that can name its own branchId can debit any
 * salon's wallet. The appointment id is a claim we can check: the row states which branch
 * it belongs to and which number booked it, so both are read from the database instead.
 */
async function getAppointmentDispatchContext(appointmentId) {
    if (!appointmentId) return null;

    const { data, error } = await supabase
        .from('appointments')
        .select('id, org_id, branch_id, customer_phone')
        .eq('id', appointmentId)
        .maybeSingle();

    if (error) {
        console.error('[getAppointmentDispatchContext] lookup failed:', error.message);
        return null;
    }
    return data || null;
}

async function checkWhatsAppPermissions(branchId, messageType) {
    if (!branchId) return false; // Branch identity is mandatory
    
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
    refundWalletCredit,
    getConversationBranch,
    getAppointmentDispatchContext,
    checkWhatsAppPermissions,
    optOutPhoneFromMarketing,
    filterOptedInTargets
};
