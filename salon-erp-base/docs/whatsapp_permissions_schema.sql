-- ====================================================================
-- 💬 TIER 9: WHATSAPP SETTINGS & PERMISSIONS LAYER 
-- ====================================================================

DO $$ BEGIN
    CREATE TYPE whatsapp_setup_type AS ENUM ('UNIVERSAL', 'PRIVATE');
    CREATE TYPE whatsapp_private_status AS ENUM ('NONE', 'PENDING', 'APPROVED', 'REJECTED');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

-- 1. Admin Permissions Table (Premium Control & Setup state)
CREATE TABLE IF NOT EXISTS public.admin_whatsapp_permissions (
    branch_id UUID PRIMARY KEY REFERENCES public.branches(id) ON DELETE CASCADE,
    is_premium_enabled BOOLEAN DEFAULT FALSE,
    setup_type whatsapp_setup_type DEFAULT 'UNIVERSAL',
    private_number TEXT,
    private_status whatsapp_private_status DEFAULT 'NONE',
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Manager Settings Table (Granular controls)
CREATE TABLE IF NOT EXISTS public.branch_whatsapp_settings (
    branch_id UUID PRIMARY KEY REFERENCES public.branches(id) ON DELETE CASCADE,
    is_enabled BOOLEAN DEFAULT TRUE,
    enable_billing_messages BOOLEAN DEFAULT TRUE,
    enable_campaign_messages BOOLEAN DEFAULT TRUE,
    enable_booking_messages BOOLEAN DEFAULT TRUE,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ====================================================================
-- 🔒 RLS POLICIES
-- ====================================================================

ALTER TABLE public.admin_whatsapp_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branch_whatsapp_settings ENABLE ROW LEVEL SECURITY;

-- admin_whatsapp_permissions
-- Only readable by owners and managers of that branch
CREATE POLICY "AdminWAPerms_Select" ON public.admin_whatsapp_permissions FOR SELECT 
USING (
    branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid 
    OR 
    (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
);

-- NO UPDATE/INSERT POLICY FOR REGULAR USERS. ONLY DEVELOPERS (SERVICE ROLE) CAN UPDATE.
-- Note: Owners will use an RPC to request a private number.

-- branch_whatsapp_settings
-- Readable and updatable by owners and managers
CREATE POLICY "BranchWASettings_Select" ON public.branch_whatsapp_settings FOR SELECT 
USING (
    branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid 
    OR 
    (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
);

CREATE POLICY "BranchWASettings_Update" ON public.branch_whatsapp_settings FOR UPDATE 
USING (
    branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid 
    OR 
    (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
);

CREATE POLICY "BranchWASettings_Insert" ON public.branch_whatsapp_settings FOR INSERT 
WITH CHECK (
    branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid 
    OR 
    (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
);

-- ====================================================================
-- ⚡ AUTO-CREATE TRIGGERS
-- ====================================================================

-- Trigger function to create settings and permissions row on new branch creation
CREATE OR REPLACE FUNCTION public.handle_new_branch_whatsapp_setup() 
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO public.admin_whatsapp_permissions (branch_id, is_premium_enabled, setup_type, private_status)
    VALUES (NEW.id, FALSE, 'UNIVERSAL', 'NONE');
    
    INSERT INTO public.branch_whatsapp_settings (branch_id, is_enabled, enable_billing_messages, enable_campaign_messages, enable_booking_messages)
    VALUES (NEW.id, TRUE, TRUE, TRUE, TRUE);
    
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Create the trigger on the branches table
DROP TRIGGER IF EXISTS on_branch_created_whatsapp_setup ON public.branches;
CREATE TRIGGER on_branch_created_whatsapp_setup
    AFTER INSERT ON public.branches
    FOR EACH ROW
    EXECUTE FUNCTION public.handle_new_branch_whatsapp_setup();

-- RPC for Users to request a private number
CREATE OR REPLACE FUNCTION public.request_private_whatsapp_number(p_branch_id UUID, p_phone_number TEXT)
RETURNS void AS $$
BEGIN
    -- Verify caller has access to this branch as OWNER or MANAGER
    IF NOT (
        p_branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid 
        OR 
        (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
    ) THEN
        RAISE EXCEPTION 'Unauthorized';
    END IF;

    -- Update the admin table using SECURITY DEFINER privileges (bypassing RLS)
    UPDATE public.admin_whatsapp_permissions
    SET setup_type = 'PRIVATE',
        private_number = p_phone_number,
        private_status = 'PENDING',
        updated_at = NOW()
    WHERE branch_id = p_branch_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;
