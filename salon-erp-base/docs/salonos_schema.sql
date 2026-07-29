-- ====================================================================================
-- 🧬 TIER 0: GLOBAL ENUMS (CUSTOM TYPES)
-- ====================================================================================
DO $$ BEGIN
    CREATE TYPE user_role AS ENUM ('OWNER', 'MANAGER', 'STAFF', 'APPRENTICE');
    CREATE TYPE catalog_type AS ENUM ('SERVICE', 'PRODUCT');
    CREATE TYPE payment_method AS ENUM ('CASH', 'UPI', 'CARD', 'WALLET');
    CREATE TYPE invoice_status AS ENUM ('COMPLETED', 'CANCELLED', 'REFUNDED');
    CREATE TYPE log_type AS ENUM ('IN', 'OUT');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

-- ====================================================================================
-- 🏛️ TIER 1: IDENTITY & ACCESS LAYER
-- ====================================================================================

-- 1. Users (Linked to Supabase Auth)
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    phone_number TEXT UNIQUE NOT NULL,
    full_name TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Organizations
CREATE TABLE IF NOT EXISTS organizations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    subscription_tier TEXT,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Branches
CREATE TABLE IF NOT EXISTS branches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 4. Memberships (Payroll & Org Access)
CREATE TABLE IF NOT EXISTS memberships (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    role user_role NOT NULL,
    base_salary DECIMAL(10, 2) DEFAULT 0.00,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(user_id, org_id) -- A user should only have one membership profile per org
);

-- 5. Staff Branch Assignments (Multi-Branch Support)
CREATE TABLE IF NOT EXISTS staff_branch_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(user_id, branch_id)
);

-- ====================================================================================
-- 🛍️ TIER 2: BUSINESS OPERATIONS LAYER
-- ====================================================================================

-- 6. Catalog Items (Services & Products)
CREATE TABLE IF NOT EXISTS catalog_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    type catalog_type NOT NULL,
    default_price DECIMAL(10, 2) NOT NULL,
    cost_price DECIMAL(10, 2), -- COGS
    duration_minutes INTEGER, -- Booking duration
    default_commission_percent DECIMAL(5, 2) DEFAULT 0.00,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 7. Customers
CREATE TABLE IF NOT EXISTS customers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    phone_number TEXT NOT NULL,
    full_name TEXT,
    dob DATE,
    last_visit_date DATE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(org_id, phone_number) -- Prevent duplicate customers in the same org
);

-- ====================================================================================
-- 💳 TIER 3: TRANSACTION LAYER (THE MONEY)
-- ====================================================================================

-- 8. Invoices (The Master Bill)
CREATE TABLE IF NOT EXISTS invoices (
    id UUID PRIMARY KEY, -- Generated on Frontend PWA (Offline-first)
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
    subtotal_amount DECIMAL(10, 2) NOT NULL,
    discount_amount DECIMAL(10, 2) DEFAULT 0.00,
    tax_amount DECIMAL(10, 2) DEFAULT 0.00,
    total_amount DECIMAL(10, 2) NOT NULL,
    status invoice_status DEFAULT 'COMPLETED',
    created_by_user_id UUID NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 9. Invoice Line Items (What was sold)
CREATE TABLE IF NOT EXISTS invoice_line_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    catalog_item_id UUID REFERENCES catalog_items(id) ON DELETE SET NULL,
    item_name TEXT NOT NULL, -- Hardcoded snapshot to prevent historical corruption
    staff_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    quantity INTEGER DEFAULT 1,
    unit_price DECIMAL(10, 2) NOT NULL,
    line_discount_amount DECIMAL(10, 2) DEFAULT 0.00,
    commission_earned DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 10. Invoice Payments (Split Payments)
CREATE TABLE IF NOT EXISTS invoice_payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    payment_method payment_method NOT NULL,
    amount DECIMAL(10, 2) NOT NULL,
    payment_date TIMESTAMPTZ DEFAULT NOW()
);

-- ====================================================================================
-- ⏱️ TIER 4: HR & ATTENDANCE LAYER
-- ====================================================================================

-- 11. Attendance Logs (Append-Only)
CREATE TABLE IF NOT EXISTS attendance_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    log_type log_type NOT NULL,
    timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE pending_staff_invites (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    phone_number TEXT NOT NULL,
    full_name TEXT NOT NULL,
    role user_role NOT NULL,
    invitation_code TEXT NOT NULL, -- The hashed/secure code
    created_by UUID NOT NULL REFERENCES users(id),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '1 hour'),
    is_used BOOLEAN DEFAULT FALSE
);

ALTER TABLE users
  ADD COLUMN email TEXT UNIQUE,
  ALTER COLUMN phone_number DROP NOT NULL,
  ADD CONSTRAINT check_contact_info CHECK (email IS NOT NULL OR phone_number IS NOT NULL);

ALTER TABLE public.organizations 
  ADD COLUMN current_period_end TIMESTAMPTZ;

-- 1. Drop the single branch column
ALTER TABLE public.pending_staff_invites DROP COLUMN branch_id;

-- 2. Add the new array column (branch_ids)
ALTER TABLE public.pending_staff_invites ADD COLUMN branch_ids UUID[] NOT NULL DEFAULT '{}';

ALTER TABLE customers 
DROP COLUMN dob,
ADD COLUMN birth_month SMALLINT CHECK (birth_month >= 1 AND birth_month <= 12),
ADD COLUMN birth_day SMALLINT CHECK (birth_day >= 1 AND birth_day <= 31),
ADD COLUMN birth_year SMALLINT; -- Optional, if they ever do want to provide it!

-- 1. Define the Types
CREATE TYPE salon_type AS ENUM ('MENS', 'WOMENS', 'UNISEX');
CREATE TYPE customer_gender AS ENUM ('MALE', 'FEMALE', 'OTHER', 'UNKNOWN');

-- 2. Update Organizations Table
ALTER TABLE public.organizations 
ADD COLUMN salon_type salon_type DEFAULT 'UNISEX';

-- 3. Update Customers Table
ALTER TABLE public.customers 
ADD COLUMN gender customer_gender DEFAULT 'UNKNOWN',
ADD COLUMN accepts_marketing BOOLEAN DEFAULT TRUE;

-- 1. Define Notification Categories
CREATE TYPE notification_category AS ENUM ('SYSTEM', 'APPROVAL_REQUEST', 'ALERT', 'MARKETING');

-- 2. Create the Notifications Table
CREATE TABLE public.app_notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    
    -- If branch_id is NULL, it's an org-wide blast. If set, it's specific to a branch.
    branch_id UUID REFERENCES branches(id) ON DELETE CASCADE, 
    
    -- If user_id is NULL, it broadcasts to everyone. If set, it's a direct message.
    user_id UUID REFERENCES users(id) ON DELETE CASCADE, 
    
    category notification_category DEFAULT 'SYSTEM',
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    
    -- Stores frontend routing info (e.g., {"route": "/requests/123", "action": "OPEN_MODAL"})
    action_data JSONB, 
    
    is_read BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 1. Define Request Statuses
CREATE TYPE request_status AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- 2. Create the Requests Table
CREATE TABLE public.invoice_edit_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    requested_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    
    -- The text reason the staff member types in
    reason TEXT NOT NULL, 
    
    -- The complete proposed state of the invoice and its line items
    proposed_changes JSONB NOT NULL, 
    
    status request_status DEFAULT 'PENDING',
    reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ==========================================
-- 1. UPDATE NOTIFICATIONS TABLE
-- ==========================================

-- WARNING: Before we can make user_id NOT NULL, we must handle existing rows where user_id is NULL.
-- This deletes old "broadcast" notifications. If you want to keep them, you'd need to assign them a specific user_id instead.
DELETE FROM public.app_notifications WHERE user_id IS NULL;

-- Now enforce the rule that every notification MUST belong to a specific user
ALTER TABLE public.app_notifications 
ALTER COLUMN user_id SET NOT NULL;


-- ==========================================
-- 2. UPDATE INVOICE EDIT REQUESTS TABLE
-- ==========================================

-- Create the new custom type for Request Types
CREATE TYPE request_type AS ENUM ('EDIT', 'VOID', 'REFUND'); 

-- Add the new columns to your existing table
ALTER TABLE public.invoice_edit_requests 
ADD COLUMN type request_type DEFAULT 'EDIT',
ADD COLUMN previous_state JSONB;

-- 1. Add tracking columns to the master invoice table
ALTER TABLE public.invoices
ADD COLUMN is_edited BOOLEAN DEFAULT FALSE,
ADD COLUMN last_edited_at TIMESTAMPTZ;

-- ====================================================================
-- 📊 TIER 6: MARKETING & CAMPAIGNS LAYER
-- ====================================================================

-- Track every campaign offer successfully dispatched to customers
CREATE TABLE IF NOT EXISTS campaign_delivery_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id) ON DELETE SET NULL,
    customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    campaign_type VARCHAR(50) NOT NULL,    -- 'BIRTHDAY', 'CALLBACK', 'CUSTOM'
    offer_details VARCHAR(255) NOT NULL,   -- e.g. '20% Off', 'Flat ₹150'
    sent_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    
    -- ✅ FIXED: Explicitly force UTC evaluation to make the expression IMMUTABLE
    sent_year INT GENERATED ALWAYS AS (EXTRACT(YEAR FROM (sent_at AT TIME ZONE 'UTC'))) STORED
);


DO $$ BEGIN
    CREATE TYPE billing_workflow_mode AS ENUM ('BILLING_FIRST', 'CUSTOMER_FIRST');
    CREATE TYPE customer_note_category AS ENUM ('GENERAL', 'HAIR_FORMULA', 'SKIN_SENSITIVITY', 'PREFERENCE');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

ALTER TABLE public.branches 
ADD COLUMN salon_type public.salon_type DEFAULT 'UNISEX',
ADD COLUMN workflow_mode billing_workflow_mode DEFAULT 'BILLING_FIRST',
ADD COLUMN enable_wallets BOOLEAN DEFAULT FALSE,
ADD COLUMN enable_whatsapp BOOLEAN DEFAULT FALSE;

ALTER TABLE public.customers
ADD COLUMN branch_id UUID REFERENCES public.branches(id) ON DELETE CASCADE,
ADD COLUMN next_callback_date DATE,
ADD COLUMN tags TEXT[] DEFAULT '{}';

CREATE TABLE IF NOT EXISTS public.customer_notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
    created_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL, -- Stylist ID
    
    category customer_note_category DEFAULT 'GENERAL',
    content TEXT NOT NULL, -- Holds formulas, text notes, etc.
    
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 1. Add branch_id column to catalog_items table
ALTER TABLE public.catalog_items 
ADD COLUMN branch_id UUID REFERENCES public.branches(id) ON DELETE CASCADE;

ALTER TYPE invoice_status ADD VALUE 'DRAFT';

-- ====================================================================
-- 🏷️ TIER 7: OFFERS & CAMPAIGNS LAYER
-- ====================================================================

-- 1. Create the new tables for the campaign system
CREATE TABLE IF NOT EXISTS public.active_campaigns (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    is_active BOOLEAN DEFAULT TRUE,
    applies_to_all_customers BOOLEAN DEFAULT TRUE,
    target_customer_ids UUID[] DEFAULT '{}',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

DO $$ BEGIN
    CREATE TYPE offer_discount_type AS ENUM ('PERCENTAGE', 'FLAT');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS public.campaign_offers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    campaign_id UUID NOT NULL REFERENCES public.active_campaigns(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    discount_type offer_discount_type NOT NULL,
    discount_value DECIMAL(10, 2) NOT NULL,
    applies_to_all_services BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.offer_services (
    offer_id UUID NOT NULL REFERENCES public.campaign_offers(id) ON DELETE CASCADE,
    catalog_item_id UUID NOT NULL REFERENCES public.catalog_items(id) ON DELETE CASCADE,
    PRIMARY KEY(offer_id, catalog_item_id)
);

-- 2. Add the tracking column to invoices
DO $$ BEGIN
    ALTER TABLE public.invoices 
    ADD COLUMN applied_campaign_offer_id UUID REFERENCES public.campaign_offers(id) ON DELETE SET NULL;
EXCEPTION
    WHEN duplicate_column THEN null;
END $$;

-- 3. If active_campaigns already exists but is missing the two new columns, run this:
DO $$ BEGIN
    ALTER TABLE public.active_campaigns
    ADD COLUMN branch_id UUID REFERENCES public.branches(id) ON DELETE CASCADE,
    ADD COLUMN applies_to_all_customers BOOLEAN DEFAULT TRUE,
    ADD COLUMN target_customer_ids UUID[] DEFAULT '{}';
EXCEPTION
    WHEN duplicate_column THEN null;
END $$;

-- 4. If campaign_offers already exists but is missing the new column, run this:
DO $$ BEGIN
    ALTER TABLE public.campaign_offers
    ADD COLUMN applies_to_all_services BOOLEAN DEFAULT TRUE;
EXCEPTION
    WHEN duplicate_column THEN null;
END $$;

ALTER TABLE public.organizations 
    ADD COLUMN IF NOT EXISTS razorpay_subscription_id TEXT,
    ADD COLUMN IF NOT EXISTS razorpay_customer_id TEXT,          
    ADD COLUMN IF NOT EXISTS subscription_status TEXT DEFAULT 'trialing';

-- ====================================================================
-- 📅 TIER 9: APPOINTMENTS & BOOKING
-- ====================================================================

DO $$ BEGIN
    CREATE TYPE appointment_status AS ENUM ('SCHEDULED', 'COMPLETED', 'CANCELLED', 'NO_SHOW');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS public.appointments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    customer_phone VARCHAR(20) NOT NULL,
    customer_name VARCHAR(255),
    appointment_date DATE NOT NULL,
    start_time TIME NOT NULL,
    status appointment_status DEFAULT 'SCHEDULED',
    services JSONB DEFAULT '[]'::jsonb, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Enable RLS and allow public access for booking (since customers are not logged in)
ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Allow public insert to appointments" 
ON public.appointments FOR INSERT 
WITH CHECK (true);

CREATE POLICY "Allow public read appointments for availability" 
ON public.appointments FOR SELECT 
USING (true);

-- ====================================================================
-- 🔔 APPOINTMENT NOTIFICATION TRIGGER
-- ====================================================================

-- Function to automatically notify staff when a new appointment is booked
CREATE OR REPLACE FUNCTION notify_new_appointment()
RETURNS TRIGGER AS $$
DECLARE
    staff_member RECORD;
    customer_label TEXT;
BEGIN
    -- Determine customer label
    IF NEW.customer_name IS NOT NULL AND NEW.customer_name != '' THEN
        customer_label := NEW.customer_name;
    ELSE
        customer_label := 'A customer (' || NEW.customer_phone || ')';
    END IF;

    -- Loop through all active users in the same organization
    FOR staff_member IN 
        SELECT user_id 
        FROM public.memberships 
        WHERE org_id = NEW.org_id
    LOOP
        -- Insert a notification for each staff member
        INSERT INTO public.app_notifications (
            org_id, 
            branch_id, 
            user_id, 
            category, 
            title, 
            message,
            action_data
        ) VALUES (
            NEW.org_id, 
            NEW.branch_id, 
            staff_member.user_id, 
            'SYSTEM', 
            'New Appointment Booked', 
            customer_label || ' has booked an appointment for ' || to_char(NEW.appointment_date, 'Mon DD') || ' at ' || to_char(NEW.start_time, 'HH12:MI AM') || '.',
            '{"route": "/dashboard", "tab": "bookings"}'::jsonb
        );
    END LOOP;
    
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Create the trigger on the appointments table
DROP TRIGGER IF EXISTS trigger_notify_new_appointment ON public.appointments;
CREATE TRIGGER trigger_notify_new_appointment
AFTER INSERT ON public.appointments
FOR EACH ROW
EXECUTE FUNCTION notify_new_appointment();


-- Customers need to read active branches to view the directory and book
CREATE POLICY "Allow public read for active branches" 
ON public.branches FOR SELECT 
USING (is_active IS NOT FALSE);

-- Customers need to read organizations to see the salon name
CREATE POLICY "Allow public read for organizations" 
ON public.organizations FOR SELECT 
USING (true);

-- Customers need to read active services to select what to book
CREATE POLICY "Allow public read for active catalog items" 
ON public.catalog_items FOR SELECT 
USING (is_active = true AND type = 'SERVICE');
