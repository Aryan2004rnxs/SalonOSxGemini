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

-- Secure it with Row Level Security (RLS)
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

-- Secure it with RLS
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

-- Update the RLS Policy to match the new logic
DROP POLICY IF EXISTS "Users can view their notifications" ON public.app_notifications;

CREATE POLICY "Users can view their notifications" ON public.app_notifications FOR SELECT
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND user_id = auth.uid()
);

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


ALTER TABLE public.customer_notes ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Branch isolation for notes" ON public.customer_notes FOR ALL
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
);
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

-- ====================================================================
-- 🏷️ CAMPAIGNS & OFFERS RLS
-- ====================================================================

ALTER TABLE active_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE offer_services ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Campaigns_Select" ON active_campaigns;
DROP POLICY IF EXISTS "Campaigns_Write" ON active_campaigns;
DROP POLICY IF EXISTS "Offers_Select" ON campaign_offers;
DROP POLICY IF EXISTS "Offers_Write" ON campaign_offers;
DROP POLICY IF EXISTS "Offer_Services_Select" ON offer_services;
DROP POLICY IF EXISTS "Offer_Services_Write" ON offer_services;

-- 1. ACTIVE CAMPAIGNS
-- SELECT: Everyone in their active branch can view active campaigns
CREATE POLICY "Campaigns_Select" ON active_campaigns FOR SELECT
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
    AND (
        (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
        OR
        branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    )
);

-- WRITE: Only Owners and Managers can create/edit/delete campaigns in their branch
CREATE POLICY "Campaigns_Write" ON active_campaigns FOR ALL
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (
        (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
        OR 
        (
            (auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER')
            AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
        )
    )
)
WITH CHECK (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (
        (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
        OR 
        (
            (auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER')
            AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
        )
    )
);

-- 2. CAMPAIGN OFFERS
-- SELECT: Everyone in their active branch can view offers
CREATE POLICY "Offers_Select" ON campaign_offers FOR SELECT
USING (
    campaign_id IN (
        SELECT id FROM active_campaigns 
        WHERE org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
        AND (
            (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
            OR
            branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
        )
    )
);

-- WRITE: Only Owners and Managers can manage offers in their branch
CREATE POLICY "Offers_Write" ON campaign_offers FOR ALL
USING (
    campaign_id IN (
        SELECT id FROM active_campaigns 
        WHERE org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
        AND (
            (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
            OR 
            (
                (auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER')
                AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
            )
        )
    )
)
WITH CHECK (
    campaign_id IN (
        SELECT id FROM active_campaigns 
        WHERE org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
        AND (
            (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
            OR 
            (
                (auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER')
                AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
            )
        )
    )
);

-- 3. OFFER SERVICES
-- SELECT: Everyone in their active branch can view
CREATE POLICY "Offer_Services_Select" ON offer_services FOR SELECT
USING (
    offer_id IN (
        SELECT id FROM campaign_offers WHERE campaign_id IN (
            SELECT id FROM active_campaigns 
            WHERE org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
            AND (
                (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
                OR
                branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
            )
        )
    )
);

-- WRITE: Only Owners and Managers can modify in their branch
CREATE POLICY "Offer_Services_Write" ON offer_services FOR ALL
USING (
    offer_id IN (
        SELECT id FROM campaign_offers WHERE campaign_id IN (
            SELECT id FROM active_campaigns 
            WHERE org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
            AND (
                (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
                OR 
                (
                    (auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER')
                    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
                )
            )
        )
    )
)
WITH CHECK (
    offer_id IN (
        SELECT id FROM campaign_offers WHERE campaign_id IN (
            SELECT id FROM active_campaigns 
            WHERE org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
            AND (
                (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER')
                OR 
                (
                    (auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER')
                    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
                )
            )
        )
    )
);


CREATE POLICY "Users can read own profile" ON public.users FOR SELECT USING (id = auth.uid());
CREATE POLICY "Users can update own profile" ON public.users FOR UPDATE USING (id = auth.uid()) WITH CHECK (id = auth.uid());
-- ====================================================================
-- 💬 TIER 8: WHATSAPP INTEGRATION LAYER
-- ====================================================================

-- 1. Updates to existing tables
-- We add a message_wallet_balance to branches to manage WhatsApp messaging credits.
-- ALTER TABLE public.branches ADD COLUMN message_wallet_balance INTEGER DEFAULT 300;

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

-- ====================================================================
-- 🌐 PUBLIC BOOKING PORTAL RLS POLICIES
-- ====================================================================

-- Customers need to read active branches to view the directory and book
CREATE POLICY "Allow public read for active branches" 
ON public.branches FOR SELECT 
USING (is_active = true);

-- Customers need to read organizations to see the salon name
CREATE POLICY "Allow public read for organizations" 
ON public.organizations FOR SELECT 
USING (true);

-- Customers need to read active services to select what to book
CREATE POLICY "Allow public read for active catalog items" 
ON public.catalog_items FOR SELECT 
USING (is_active = true AND type = 'SERVICE');


-- Customers need to read active services to select what to book
CREATE POLICY "Allow public read for active catalog items" 
ON public.catalog_items FOR SELECT 
USING (is_active = true AND type = 'SERVICE');

-- ====================================================================
-- 📅 INTERNAL APPOINTMENTS RLS POLICIES
-- ====================================================================

-- 1. Staff/Managers/Owners can read appointments in their branch
CREATE POLICY "Staff can view branch appointments" 
ON public.appointments FOR SELECT 
USING (
    branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    OR
    (auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER' AND org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid)
);

-- 2. Managers/Owners can update appointments (e.g. Cancel)
CREATE POLICY "Managers and Owners can update appointments" 
ON public.appointments FOR UPDATE 
USING (
    (
        branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid 
        AND 
        auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER'
    )
    OR
    (
        org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid 
        AND 
        auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
    )
);



ALTER TABLE public.branches ADD COLUMN IF NOT EXISTS message_wallet_balance INTEGER DEFAULT 300;
