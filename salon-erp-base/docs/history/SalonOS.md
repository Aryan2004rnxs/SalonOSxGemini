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

-- ====================================================================================
-- 🔒 TIER 5: SUPABASE ROW LEVEL SECURITY (JWT CUSTOM CLAIMS)
-- ====================================================================================

-- Enable RLS on all operational tables
ALTER TABLE branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_branch_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_line_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_logs ENABLE ROW LEVEL SECURITY;

-- Create the reusable JWT isolation policy for Tiers 2, 3, and 4
-- USING is for SELECT/UPDATE/DELETE. WITH CHECK is for INSERT.
CREATE POLICY "Strict Org Isolation via JWT" ON catalog_items FOR ALL 
USING (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid) WITH CHECK (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid);

CREATE POLICY "Strict Org Isolation via JWT" ON customers FOR ALL 
USING (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid) WITH CHECK (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid);

CREATE POLICY "Strict Org Isolation via JWT" ON invoices FOR ALL 
USING (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid) WITH CHECK (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid);

CREATE POLICY "Strict Org Isolation via JWT" ON attendance_logs FOR ALL 
USING (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid) WITH CHECK (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid);

-- For tables that link to Invoices (Line Items & Payments), we check the invoice's org_id
CREATE POLICY "Strict Org Isolation via JWT" ON invoice_line_items FOR ALL 
USING (invoice_id IN (SELECT id FROM invoices WHERE org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid));

CREATE POLICY "Strict Org Isolation via JWT" ON invoice_payments FOR ALL 
USING (invoice_id IN (SELECT id FROM invoices WHERE org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid));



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

  -- Allow users to read branches belonging to their organization
CREATE POLICY "Users can view branches in their org" ON branches FOR SELECT 
USING (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid);

-- 1. Allow users to view their own memberships
CREATE POLICY "Users can view their own memberships" ON memberships FOR SELECT 
USING (user_id = auth.uid());
-- 2. Allow users to view the organizations they belong to
CREATE POLICY "Users can view their organizations" ON organizations FOR SELECT 
USING (
  id IN (SELECT org_id FROM memberships WHERE user_id = auth.uid())
);
-- 1. Update memberships so users can see everyone in their organization
DROP POLICY IF EXISTS "Users can view their own memberships" ON memberships;
CREATE POLICY "Users can view org memberships" ON memberships FOR SELECT 
USING (
  user_id = auth.uid() OR 
  org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
);

-- 2. Allow users to see the names (profiles) of their coworkers
CREATE POLICY "Users can view org members profiles" ON users FOR SELECT 
USING (
  id IN (SELECT user_id FROM memberships WHERE org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid)
);

-- ====================================================================
-- 1. THE ULTIMATE INVOICES POLICY (Finances)
-- ====================================================================

-- Clean up ALL previous invoice policies to prevent conflicts
DROP POLICY IF EXISTS "Strict Org Isolation via JWT" ON invoices;
DROP POLICY IF EXISTS "Anyone can create invoices, but only Managers view them" ON invoices;
DROP POLICY IF EXISTS "Strict Org & Role Isolation" ON invoices;
DROP POLICY IF EXISTS "Ultimate Org, Branch & Role Isolation" ON invoices;

-- Apply the bulletproof, multi-layered invoice policy
CREATE POLICY "Ultimate Org, Branch & Role Isolation" ON invoices FOR ALL 
USING (
  -- 1. ALWAYS isolate the Organization first
  org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
  
  -- 2. Strictly enforce Branch Isolation
  AND (
    -- If they are logged into a specific branch, they can ONLY see that branch
    (
      (auth.jwt() -> 'app_metadata' ->> 'branch_id') IS NOT NULL
      AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    )
    OR
    -- If branch_id is NULL (Org-wide dashboard mode), ONLY Owners/Managers can view it
    (
      (auth.jwt() -> 'app_metadata' ->> 'branch_id') IS NULL
      AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('OWNER', 'MANAGER')
    )
  )
  
  -- 3. Enforce Role Privacy (Who gets to look at it?)
  AND (
    (auth.jwt() -> 'app_metadata' ->> 'role') IN ('OWNER', 'MANAGER') 
    OR 
    created_by_user_id = auth.uid() -- Staff can only see their own created receipts
  )
) 
WITH CHECK (
  -- PREVENT SPOOFING: You can only create an invoice for the exact Org and Branch you are standing in.
  org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
  AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
);


-- ====================================================================
-- 2. BRANCH ISOLATION FOR STAFF VISIBILITY (Memberships)
-- ====================================================================

-- Clean up the overly permissive membership policy
DROP POLICY IF EXISTS "Users can view org memberships" ON memberships;
DROP POLICY IF EXISTS "Role Based Membership Viewing" ON memberships;
DROP POLICY IF EXISTS "Users can view their own memberships" ON memberships;

-- Apply the branch-restricted membership visibility policy
CREATE POLICY "Role Based Membership Viewing" ON memberships FOR SELECT 
USING (
  user_id = auth.uid() -- Everyone can see themselves
  OR
  -- Owners & Managers can see everyone in the Org
  (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
    AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('OWNER', 'MANAGER')
  )
  OR
  -- Staff & Apprentices can only see people assigned to their specific active branch
  (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
    AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('STAFF', 'APPRENTICE')
    AND user_id IN (
        SELECT user_id FROM staff_branch_assignments 
        WHERE branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    )
  )
);

DROP POLICY IF EXISTS "Role Based Membership Viewing" ON memberships;

CREATE POLICY "Role Based Membership Viewing" ON memberships FOR SELECT 
USING (
  user_id = auth.uid() -- Everyone can see themselves
  OR
  -- ONLY Owners can see everyone in the Org
  (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
    AND (auth.jwt() -> 'app_metadata' ->> 'role') = 'OWNER'
  )
  OR
  -- Managers, Staff & Apprentices scope (Optimized with EXISTS)
  (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
    AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('MANAGER', 'STAFF', 'APPRENTICE')
    AND EXISTS (
        SELECT 1 FROM staff_branch_assignments sba
        WHERE sba.user_id = memberships.user_id -- Links the subquery to the row being checked
        AND sba.branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    )
  )
);

-- 0. Clean the slate
DROP POLICY IF EXISTS "Ultimate Org, Branch & Role Isolation" ON invoices;

-- 1. VIEWING (SELECT)
-- Owner sees all. Managers see their assigned branch. Staff see their own creations in their branch.
CREATE POLICY "Invoices_Select" ON invoices FOR SELECT 
USING (
  org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
  AND (
    -- Owner bypasses branch checks
    (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
    OR
    -- Everyone else is strictly locked to their active branch
    (
      branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
      AND (
        (auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER')
        OR 
        (created_by_user_id = auth.uid()) -- Staff & Apprentice
      )
    )
  )
);

-- 2. CREATING (INSERT)
-- Owner can assign an invoice to any branch. Staff/Managers can only create in their active branch.
CREATE POLICY "Invoices_Insert" ON invoices FOR INSERT 
WITH CHECK (
  org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
  AND created_by_user_id = auth.uid() -- Enforce audit trail accuracy
  AND (
    (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
    OR 
    (branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid)
  )
);

-- 3. EDITING (UPDATE)
-- Owner can edit any invoice. Managers can edit invoices in their active branch. Staff CANNOT edit.
CREATE POLICY "Invoices_Update" ON invoices FOR UPDATE 
USING (
  org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
  AND (
    (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
    OR
    (
      auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER'
      AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    )
  )
);

-- 4. DELETING (DELETE)
-- ONLY the Owner has the power to permanently delete financial records.
CREATE POLICY "Invoices_Delete" ON invoices FOR DELETE 
USING (
  org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
  AND auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
);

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

 DROP POLICY IF EXISTS "Role Based Membership Viewing" ON memberships;

  CREATE POLICY "Role Based Membership Viewing" ON memberships FOR SELECT
  USING (
    user_id = auth.uid()
    OR
    -- OWNER & MANAGER sees everyone in the org
    (
      org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
      AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('OWNER', 'MANAGER')
    )
    OR
    -- ✅ Everyone in the org can always see Owner rows
    (
      org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
      AND role = 'OWNER'
    )
    OR
    -- STAFF & APPRENTICE: branch-scoped view
    (
      org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
      AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('STAFF', 'APPRENTICE')
      AND EXISTS (
          SELECT 1 FROM staff_branch_assignments sba
          WHERE sba.user_id = memberships.user_id
          AND sba.branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
      )
    )
  );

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

-- 3. Secure it with Row Level Security (RLS)
ALTER TABLE app_notifications ENABLE ROW LEVEL SECURITY;

-- Users can view direct notifications, branch-wide blasts for their branch, or org-wide blasts
CREATE POLICY "Users can view their notifications" ON app_notifications FOR SELECT
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (
        user_id = auth.uid() 
        OR 
        (user_id IS NULL AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid) 
        OR 
        (user_id IS NULL AND branch_id IS NULL) 
    )
);

-- Users can mark their own notifications as read
CREATE POLICY "Users can update their notifications" ON app_notifications FOR UPDATE
USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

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

-- 3. Secure it with RLS
ALTER TABLE invoice_edit_requests ENABLE ROW LEVEL SECURITY;

-- Staff/Apprentices can only INSERT requests for the branch they are actively working in
CREATE POLICY "Staff can create edit requests" ON invoice_edit_requests FOR INSERT
WITH CHECK (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    AND requested_by = auth.uid()
);

-- Everyone can VIEW requests in their branch (Owners bypass branch check to see all)
CREATE POLICY "Users can view relevant edit requests" ON invoice_edit_requests FOR SELECT
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (
        (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
        OR 
        branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    )
);

-- ONLY Managers and Owners can UPDATE the status to Approve/Reject
CREATE POLICY "Managers and Owners can resolve requests" ON invoice_edit_requests FOR UPDATE
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (
        (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
        OR 
        (
            auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER'
            AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
        )
    )
);

-- Remove the old restricted policy
DROP POLICY IF EXISTS "Staff can create edit requests" ON invoice_edit_requests;

-- Allow anyone to create a request (Staff for their branch, Managers for their branch, Owners anywhere)
CREATE POLICY "Anyone can create edit requests" ON invoice_edit_requests FOR INSERT
WITH CHECK (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (
        (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
        OR
        branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    )
    AND requested_by = auth.uid()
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

-- Update the RLS Policy to match the new logic
DROP POLICY IF EXISTS "Users can view their notifications" ON public.app_notifications;

CREATE POLICY "Users can view their notifications" ON public.app_notifications FOR SELECT
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND user_id = auth.uid()
);


-- ==========================================
-- 2. UPDATE INVOICE EDIT REQUESTS TABLE
-- ==========================================

-- Create the new custom type for Request Types
CREATE TYPE request_type AS ENUM ('EDIT', 'VOID', 'REFUND'); 

-- Add the new columns to your existing table
ALTER TABLE public.invoice_edit_requests 
ADD COLUMN type request_type DEFAULT 'EDIT',
ADD COLUMN previous_state JSONB;

-- Note: The RLS policies for invoice_edit_requests in your updated script are identical 
-- to the ones you already created, so we don't need to update them!

-- 1. Add tracking columns to the master invoice table
ALTER TABLE public.invoices
ADD COLUMN is_edited BOOLEAN DEFAULT FALSE,
ADD COLUMN last_edited_at TIMESTAMPTZ;


DROP POLICY IF EXISTS "Users can view org members profiles" ON public.users;

CREATE POLICY "Users can view branch members profiles" ON public.users FOR SELECT 
USING (
  id IN (
      -- Cascading RLS: This SELECT respects the strict branch-isolation 
      -- policy already applied to the `memberships` table. 
      -- It will only return users the current user is allowed to "see".
      SELECT user_id FROM public.memberships WHERE org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
  )
);
-- 1. Drop the overly permissive policy
DROP POLICY IF EXISTS "Strict Org Isolation via JWT" ON public.customers;

-- 2. READ ACCESS: ONLY Owners and Managers can browse the customer list
CREATE POLICY "Owners and Managers can view all customers" ON public.customers FOR SELECT
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('OWNER', 'MANAGER')
);

-- 3. WRITE ACCESS: Everyone can ADD a new customer (for walk-ins)
CREATE POLICY "Anyone can create a customer" ON public.customers FOR INSERT
WITH CHECK (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
);

-- 4. UPDATE ACCESS: Only Owners and Managers can edit customer profiles
CREATE POLICY "Owners and Managers can edit customers" ON public.customers FOR UPDATE
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('OWNER', 'MANAGER')
);

-- 5. DELETE ACCESS: Only Owners can delete customers
CREATE POLICY "Only Owners can delete customers" ON public.customers FOR DELETE
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (auth.jwt() -> 'app_metadata' ->> 'role') = 'OWNER'
);

-- 1. Allow Owners to create branches in their Organization
CREATE POLICY "Owners can insert branches" ON public.branches FOR INSERT
WITH CHECK (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (auth.jwt() -> 'app_metadata' ->> 'role') = 'OWNER'
);

-- 2. Allow Owners to modify branch details
CREATE POLICY "Owners can update branches" ON public.branches FOR UPDATE
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (auth.jwt() -> 'app_metadata' ->> 'role') = 'OWNER'
);

-- 3. Allow Owners to delete branches
CREATE POLICY "Owners can delete branches" ON public.branches FOR DELETE
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (auth.jwt() -> 'app_metadata' ->> 'role') = 'OWNER'
);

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

-- ====================================================================
-- ⚡ PERFORMANCE & OPTIMIZATION INDEXES
-- ====================================================================

-- Index for rapid cooling-period lookups
CREATE INDEX IF NOT EXISTS idx_campaign_logs_lookup 
ON campaign_delivery_logs (customer_id, sent_at);

-- Index for supporting strict tenant isolation queries efficiently
CREATE INDEX IF NOT EXISTS idx_campaign_logs_tenant_isolation
ON campaign_delivery_logs (org_id, branch_id);

-- ====================================================================
-- 🔒 SUPABASE ROW LEVEL SECURITY (JWT CUSTOM CLAIMS)
-- ====================================================================

ALTER TABLE campaign_delivery_logs ENABLE ROW LEVEL SECURITY;

-- 1. READ ACCESS (SELECT)
-- Owners see all campaign logs in the org. Managers see logs scoped to their active branch.
CREATE POLICY "Campaign_Logs_Select" ON campaign_delivery_logs FOR SELECT 
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
    AND (
        (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
        OR
        (
            auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER'
            AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
        )
    )
);

-- 2. WRITE ACCESS (INSERT)
-- Owners can dispatch logs across any branch. Managers can only record logs for their active branch.
CREATE POLICY "Campaign_Logs_Insert" ON campaign_delivery_logs FOR INSERT 
WITH CHECK (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (
        (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
        OR 
        (
            auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER'
            AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
        )
    )
);

-- 3. EDIT ACCESS (UPDATE)
-- Only Owners can modify logs if absolutely necessary.
CREATE POLICY "Campaign_Logs_Update" ON campaign_delivery_logs FOR UPDATE 
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
);

-- 4. DELETE ACCESS (DELETE)
-- Only Owners can purge historical campaign records.
CREATE POLICY "Campaign_Logs_Delete" ON campaign_delivery_logs FOR DELETE 
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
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

CREATE INDEX IF NOT EXISTS idx_customer_notes_timeline 
ON public.customer_notes (customer_id, created_at DESC);

ALTER TABLE public.customer_notes ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Branch isolation for notes" ON public.customer_notes FOR ALL
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
);

-- 1. Add branch_id column to catalog_items table
ALTER TABLE public.catalog_items 
ADD COLUMN branch_id UUID REFERENCES public.branches(id) ON DELETE CASCADE;

ALTER TYPE invoice_status ADD VALUE 'DRAFT';

DROP POLICY IF EXISTS "Invoices_Update" ON invoices;
CREATE POLICY "Invoices_Update" ON invoices FOR UPDATE 
USING (
  org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
  AND (
    (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
    OR
    (
      auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER'
      AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    )
    OR
    (
      created_by_user_id = auth.uid()
      AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
      AND status = 'DRAFT'
    )
  )
);

