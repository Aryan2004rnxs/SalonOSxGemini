-- ====================================================================
-- 💬 TIER 8: WHATSAPP INTEGRATION LAYER
-- ====================================================================

-- 1. Updates to existing tables
-- We add a message_wallet_balance to branches to manage WhatsApp messaging credits.
ALTER TABLE public.branches ADD COLUMN IF NOT EXISTS message_wallet_balance INTEGER DEFAULT 300;

DO $$ BEGIN
    CREATE TYPE whatsapp_message_status AS ENUM ('SENT', 'DELIVERED', 'READ', 'RECEIVED', 'FAILED');
    CREATE TYPE whatsapp_message_direction AS ENUM ('INBOUND', 'OUTBOUND');
    CREATE TYPE whatsapp_conversation_status AS ENUM ('OPEN', 'CLOSED', 'SNOOZED');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS public.whatsapp_conversations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES public.branches(id) ON DELETE CASCADE,
    customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
    phone_number TEXT NOT NULL,
    last_message TEXT,
    last_message_at TIMESTAMPTZ DEFAULT NOW(),
    status whatsapp_conversation_status DEFAULT 'OPEN',
    unread_count INTEGER DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(org_id, phone_number)
);

CREATE TABLE IF NOT EXISTS public.whatsapp_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id UUID NOT NULL REFERENCES public.whatsapp_conversations(id) ON DELETE CASCADE,
    direction whatsapp_message_direction NOT NULL,
    message_text TEXT,
    message_type TEXT DEFAULT 'text',
    status whatsapp_message_status DEFAULT 'RECEIVED',
    ycloud_message_id TEXT UNIQUE,
    sent_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL, -- For staff replies
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Index for fast queries
CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_conversation_id ON public.whatsapp_messages(conversation_id);


-- ====================================================================
-- 🔒 WHATSAPP RLS POLICIES
-- ====================================================================

ALTER TABLE public.whatsapp_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_messages ENABLE ROW LEVEL SECURITY;

-- CONVERSATIONS
-- Select: Owners can see all org conversations. Managers/Staff can see branch conversations.
CREATE POLICY "Conversations_Select" ON public.whatsapp_conversations FOR SELECT 
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
    AND (
        (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
        OR
        (branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid)
    )
);

-- UPDATE: Owners and Managers/Staff in branch can update conversation state (e.g. mark read)
CREATE POLICY "Conversations_Update" ON public.whatsapp_conversations FOR UPDATE 
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
    AND (
        (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
        OR
        (branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid)
    )
);

-- DELETE: Only Owners
CREATE POLICY "Conversations_Delete" ON public.whatsapp_conversations FOR DELETE 
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
    AND (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
);

-- MESSAGES
-- Select: Can view messages if they can view the parent conversation
CREATE POLICY "Messages_Select" ON public.whatsapp_messages FOR SELECT 
USING (
    conversation_id IN (
        SELECT id FROM public.whatsapp_conversations 
        WHERE org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
        AND (
            (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
            OR
            (branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid)
        )
    )
);

-- Insert: Staff can send messages (which inserts into messages) 
CREATE POLICY "Messages_Insert" ON public.whatsapp_messages FOR INSERT 
WITH CHECK (
    conversation_id IN (
        SELECT id FROM public.whatsapp_conversations 
        WHERE org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
        AND (
            (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
            OR
            (branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid)
        )
    )
);

-- NOTE: The Node.js Backend using the Supabase Service Role Key bypasses RLS,
-- so Webhook inserts (incoming messages) do not need an RLS policy for anonymous/public.
