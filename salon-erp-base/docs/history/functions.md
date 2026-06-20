-- 1. Create the Sync Function
CREATE OR REPLACE FUNCTION public.sync_user_to_public()
RETURNS trigger AS $$
BEGIN
  -- Insert into our public.users table based on your schema
  INSERT INTO public.users (id, email, full_name, phone_number)
  VALUES (
    NEW.id, 
    NEW.email, 
    -- We extract full_name and phone_number from the metadata sent by the frontend
    -- COALESCE ensures we don't insert NULL if full_name is accidentally missing
    COALESCE(NEW.raw_user_meta_data->>'full_name', 'Unknown User'), 
    NEW.raw_user_meta_data->>'phone_number' 
  );
  
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 2. Bind the Trigger to auth.users
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.sync_user_to_public();

CREATE OR REPLACE FUNCTION public.set_user_context(target_org_id UUID, target_branch_id UUID DEFAULT NULL)
RETURNS boolean AS $$
DECLARE
    v_org_active BOOLEAN;
    v_role public.user_role;
    v_mem_active BOOLEAN;
    v_is_assigned BOOLEAN;
BEGIN
    -- 1. Check if Organization exists and is ACTIVE
    SELECT is_active INTO v_org_active FROM public.organizations WHERE id = target_org_id;
    IF v_org_active IS NULL THEN 
        RAISE EXCEPTION 'Organization not found.'; 
    END IF;
    IF NOT v_org_active THEN 
        RAISE EXCEPTION 'ACCESS DENIED: This organization has been deactivated.'; 
    END IF;

    -- 2. Check if the User has an ACTIVE Membership in this Org
    SELECT role, is_active INTO v_role, v_mem_active 
    FROM public.memberships 
    WHERE org_id = target_org_id AND user_id = auth.uid();
    
    IF v_role IS NULL THEN 
        RAISE EXCEPTION 'ACCESS DENIED: You are not a member of this organization.'; 
    END IF;
    IF NOT v_mem_active THEN 
        RAISE EXCEPTION 'ACCESS DENIED: Your account for this salon is inactive.'; 
    END IF;

    -- 3. Branch Validation (If a branch is selected)
    IF target_branch_id IS NOT NULL THEN
        -- Verify the branch actually belongs to the target organization
        IF NOT EXISTS (SELECT 1 FROM public.branches WHERE id = target_branch_id AND org_id = target_org_id) THEN
            RAISE EXCEPTION 'INVALID REQUEST: Branch does not belong to this organization.';
        END IF;

        -- If they are MANAGER, STAFF, or APPRENTICE, strictly check staff_branch_assignments
        IF v_role IN ('MANAGER', 'STAFF', 'APPRENTICE') THEN
            SELECT EXISTS (
                SELECT 1 FROM public.staff_branch_assignments 
                WHERE user_id = auth.uid() AND branch_id = target_branch_id
            ) INTO v_is_assigned;
            
            IF NOT v_is_assigned THEN 
                RAISE EXCEPTION 'ACCESS DENIED: You are not assigned to work at this branch.'; 
            END IF;
        END IF;
        -- Note: ONLY OWNER bypasses the branch assignment check and can implicitly view any branch.
    END IF;

    -- 4. Success! Update the JWT App Metadata
    UPDATE auth.users 
    SET raw_app_meta_data = 
        COALESCE(raw_app_meta_data, '{}'::jsonb) || 
        jsonb_build_object(
            'org_id', target_org_id, 
            'branch_id', target_branch_id, 
            'role', v_role
        )
    WHERE id = auth.uid();

    RETURN true;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;


CREATE OR REPLACE FUNCTION public.create_new_salon(salon_name TEXT, branch_name TEXT)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  new_org_id UUID;
  new_branch_id UUID;
BEGIN

  -- 1. Create Org with 21-Day Free Trial
  INSERT INTO public.organizations (name, subscription_tier, current_period_end) 
  VALUES (salon_name, 'FREE_TRIAL', now() + interval '21 days') 
  RETURNING id INTO new_org_id;
  
  -- 2. Create Branch
  INSERT INTO public.branches (org_id, name) 
  VALUES (new_org_id, branch_name) 
  RETURNING id INTO new_branch_id;
  
  -- 3. Create Membership (Owner)
  INSERT INTO public.memberships (user_id, org_id, role) 
  VALUES (auth.uid(), new_org_id, 'OWNER');
  
  -- 4. Inject the new context directly into their JWT metadata!
  UPDATE auth.users 
  SET raw_app_meta_data = 
      COALESCE(raw_app_meta_data, '{}'::jsonb) || 
      jsonb_build_object('org_id', new_org_id, 'branch_id', new_branch_id, 'role', 'OWNER')
  WHERE id = auth.uid();
END;
$$;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE OR REPLACE FUNCTION public.generate_invite_code(
    p_org_id UUID,
    p_branch_id UUID,
    p_phone_number TEXT,
    p_full_name TEXT,
    p_role public.user_role
)
RETURNS TEXT -- This tells the function to return the PLAINTEXT string back to your Vite app
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_plaintext TEXT := '';
    v_chars TEXT := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    v_hashed TEXT;
    v_pepper TEXT := 'super-secret-salon-pepper-123!'; -- Change this to a random secret phrase!
    i INTEGER;
BEGIN
    -- 1. Generate a 6-character random alphanumeric string
    FOR i IN 1..6 LOOP
        v_plaintext := v_plaintext || substr(v_chars, floor(random() * length(v_chars) + 1)::integer, 1);
    END LOOP;

    -- 2. Hash it deterministically using SHA-256
    v_hashed := encode(digest(v_plaintext || v_pepper, 'sha256'), 'hex');

    -- 3. Insert the invite with the HASHED code into your table
    INSERT INTO public.pending_staff_invites (
        org_id, branch_id, phone_number, full_name, role, invitation_code, created_by
    ) VALUES (
        p_org_id, p_branch_id, p_phone_number, p_full_name, p_role, v_hashed, auth.uid()
    );

    -- 4. Return the PLAINTEXT code so the salon owner can see it
    RETURN v_plaintext;
END;
$$;

CREATE OR REPLACE FUNCTION public.verify_and_accept_invite(
    p_invite_code TEXT
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_hashed TEXT;
    v_pepper TEXT := 'super-secret-salon-pepper-123!'; -- MUST MATCH THE PEPPER ABOVE
    v_invite_record RECORD;
BEGIN
    -- 1. Hash the incoming code attempt
    v_hashed := encode(digest(p_invite_code || v_pepper, 'sha256'), 'hex');

    -- 2. Look for a matching, valid, unused invite
    SELECT * INTO v_invite_record
    FROM public.pending_staff_invites
    WHERE invitation_code = v_hashed
      AND is_used = false
      AND expires_at > now();

    -- 3. If no match is found, reject it
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid or expired invite code.';
    END IF;

    -- 4. Mark the invite as used
    UPDATE public.pending_staff_invites
    SET is_used = true
    WHERE id = v_invite_record.id;

    -- 5. Create the Organization Membership
    INSERT INTO public.memberships (user_id, org_id, role)
    VALUES (auth.uid(), v_invite_record.org_id, v_invite_record.role);

    -- 6. Create the Branch Assignment (if applicable)
    IF v_invite_record.role IN ('STAFF', 'APPRENTICE') THEN
        INSERT INTO public.staff_branch_assignments (user_id, branch_id)
        VALUES (auth.uid(), v_invite_record.branch_id);
    END IF;

    -- 7. Return success and the org_id so your frontend knows where to route them
    RETURN jsonb_build_object(
        'success', true,
        'org_id', v_invite_record.org_id,
        'role', v_invite_record.role
    );
END;
$$;
CREATE OR REPLACE FUNCTION public.generate_invite_code(
    p_org_id UUID,
    p_branch_ids UUID[], -- THIS IS NOW AN ARRAY
    p_phone_number TEXT,
    p_full_name TEXT,
    p_role public.user_role
)
RETURNS TEXT 
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_plaintext TEXT := '';
    v_chars TEXT := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    v_hashed TEXT;
    v_pepper TEXT := 'super-secret-salon-pepper-123!'; 
    i INTEGER;
BEGIN
    -- 1. Generate a 6-character random alphanumeric string
    FOR i IN 1..6 LOOP
        v_plaintext := v_plaintext || substr(v_chars, floor(random() * length(v_chars) + 1)::integer, 1);
    END LOOP;

    -- 2. Hash it deterministically
    v_hashed := encode(digest(v_plaintext || v_pepper, 'sha256'), 'hex');

    -- 3. Insert the invite with the ARRAY of branches
    INSERT INTO public.pending_staff_invites (
        org_id, branch_ids, phone_number, full_name, role, invitation_code, created_by
    ) VALUES (
        p_org_id, p_branch_ids, p_phone_number, p_full_name, p_role, v_hashed, auth.uid()
    );

    -- 4. Return the PLAINTEXT code
    RETURN v_plaintext;
END;
$$;
CREATE OR REPLACE FUNCTION public.verify_and_accept_invite(
    p_invite_code TEXT
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_hashed TEXT;
    v_pepper TEXT := 'super-secret-salon-pepper-123!'; 
    v_invite_record RECORD;
BEGIN
    -- 1. Hash the incoming code attempt
    v_hashed := encode(digest(p_invite_code || v_pepper, 'sha256'), 'hex');

    -- 2. Look for a matching, valid, unused invite
    SELECT * INTO v_invite_record
    FROM public.pending_staff_invites
    WHERE invitation_code = v_hashed
      AND is_used = false
      AND expires_at > now();

    -- 3. If no match is found, reject it
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid or expired invite code.';
    END IF;

    -- 4. Mark the invite as used
    UPDATE public.pending_staff_invites
    SET is_used = true
    WHERE id = v_invite_record.id;

    -- 5. Create the Organization Membership
    INSERT INTO public.memberships (user_id, org_id, role)
    VALUES (auth.uid(), v_invite_record.org_id, v_invite_record.role);

    -- 6. The Magic Trick: Create Multiple Branch Assignments!
    IF v_invite_record.role IN ('MANAGER', 'STAFF', 'APPRENTICE') THEN
        INSERT INTO public.staff_branch_assignments (user_id, branch_id)
        SELECT auth.uid(), unnest(v_invite_record.branch_ids);
    END IF;

    -- 7. Return success
    RETURN jsonb_build_object(
        'success', true,
        'org_id', v_invite_record.org_id,
        'role', v_invite_record.role
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.set_user_context(target_org_id UUID, target_branch_id UUID DEFAULT NULL)
RETURNS boolean AS $$
DECLARE
    v_org_active BOOLEAN;
    v_salon_type public.salon_type; -- 1. ADD THIS VARIABLE
    v_role public.user_role;
    v_mem_active BOOLEAN;
    v_is_assigned BOOLEAN;
BEGIN
    -- 2. FETCH THE SALON TYPE ALONGSIDE is_active
    SELECT is_active, salon_type INTO v_org_active, v_salon_type 
    FROM public.organizations 
    WHERE id = target_org_id;
    
    IF v_org_active IS NULL THEN 
        RAISE EXCEPTION 'Organization not found.'; 
    END IF;
    IF NOT v_org_active THEN 
        RAISE EXCEPTION 'ACCESS DENIED: This organization has been deactivated.'; 
    END IF;

    -- [ ... Keep your existing Membership and Branch checks exactly the same ... ]
    SELECT role, is_active INTO v_role, v_mem_active FROM public.memberships WHERE org_id = target_org_id AND user_id = auth.uid();
    IF v_role IS NULL THEN RAISE EXCEPTION 'ACCESS DENIED.'; END IF;
    IF NOT v_mem_active THEN RAISE EXCEPTION 'ACCESS DENIED.'; END IF;

    -- 3. INJECT SALON TYPE INTO THE JWT METADATA
    UPDATE auth.users 
    SET raw_app_meta_data = 
        COALESCE(raw_app_meta_data, '{}'::jsonb) || 
        jsonb_build_object(
            'org_id', target_org_id, 
            'branch_id', target_branch_id, 
            'role', v_role,
            'salon_type', v_salon_type -- Added here!
        )
    WHERE id = auth.uid();

    RETURN true;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

CREATE OR REPLACE FUNCTION public.create_new_salon(
    salon_name TEXT, 
    branch_name TEXT,
    p_salon_type public.salon_type DEFAULT 'UNISEX' -- 1. Added new parameter with a safe default
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  new_org_id UUID;
  new_branch_id UUID;
BEGIN

  -- 2. Create Org with 21-Day Free Trial AND the specific Salon Type
  INSERT INTO public.organizations (name, subscription_tier, current_period_end, salon_type) 
  VALUES (salon_name, 'FREE_TRIAL', now() + interval '21 days', p_salon_type) 
  RETURNING id INTO new_org_id;
  
  -- 3. Create the initial Branch
  INSERT INTO public.branches (org_id, name) 
  VALUES (new_org_id, branch_name) 
  RETURNING id INTO new_branch_id;
  
  -- 4. Create Membership (Owner)
  INSERT INTO public.memberships (user_id, org_id, role) 
  VALUES (auth.uid(), new_org_id, 'OWNER');
  
  -- 5. Inject the new context (including salon_type) directly into their JWT metadata!
  UPDATE auth.users 
  SET raw_app_meta_data = 
      COALESCE(raw_app_meta_data, '{}'::jsonb) || 
      jsonb_build_object(
          'org_id', new_org_id, 
          'branch_id', new_branch_id, 
          'role', 'OWNER',
          'salon_type', p_salon_type -- 6. The crucial JWT update!
      )
  WHERE id = auth.uid();
END;
$$;

CREATE OR REPLACE FUNCTION public.auto_approve_admin_requests()
RETURNS trigger AS $$
DECLARE
    v_role TEXT := auth.jwt() -> 'app_metadata' ->> 'role';
    v_branch UUID := (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid;
BEGIN
    -- If an Owner makes the request, OR a Manager makes it for their own branch, auto-approve it!
    IF v_role = 'OWNER' OR (v_role = 'MANAGER' AND NEW.branch_id = v_branch) THEN
        NEW.status := 'APPROVED';
        NEW.reviewed_by := auth.uid(); -- They effectively reviewed their own request
        NEW.reviewed_at := NOW();
    END IF;
    
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Bind the interceptor BEFORE the row is actually saved
DROP TRIGGER IF EXISTS intercept_admin_invoice_requests ON public.invoice_edit_requests;
CREATE TRIGGER intercept_admin_invoice_requests
    BEFORE INSERT ON public.invoice_edit_requests
    FOR EACH ROW EXECUTE FUNCTION public.auto_approve_admin_requests();

CREATE OR REPLACE FUNCTION public.auto_apply_approved_invoice_edit()
RETURNS trigger AS $$
DECLARE
    line_item JSONB;
    should_execute BOOLEAN := FALSE;
BEGIN
    -- Scenario A: It was an Admin request that was instantly auto-approved on INSERT
    IF TG_OP = 'INSERT' AND NEW.status = 'APPROVED' THEN
        should_execute := TRUE;
    END IF;

    -- Scenario B: It was a Staff request that a Manager just manually updated to APPROVED
    IF TG_OP = 'UPDATE' AND NEW.status = 'APPROVED' AND OLD.status = 'PENDING' THEN
        should_execute := TRUE;
        
        -- Since this is an UPDATE, we stamp the reviewer details here
        NEW.reviewed_by := auth.uid();
        NEW.reviewed_at := NOW();
    END IF;

    -- If either scenario is true, apply the JSON payload!
    IF should_execute THEN
        
        -- 1. Overwrite Master Invoice Totals
        UPDATE public.invoices
        SET 
            subtotal_amount = (NEW.proposed_changes->>'subtotal_amount')::DECIMAL,
            discount_amount = (NEW.proposed_changes->>'discount_amount')::DECIMAL,
            tax_amount = (NEW.proposed_changes->>'tax_amount')::DECIMAL,
            total_amount = (NEW.proposed_changes->>'total_amount')::DECIMAL
        WHERE id = NEW.invoice_id;

        -- 2. Delete old line items
        DELETE FROM public.invoice_line_items WHERE invoice_id = NEW.invoice_id;

        -- 3. Insert corrected line items from the JSON payload
        FOR line_item IN SELECT * FROM jsonb_array_elements(NEW.proposed_changes->'line_items')
        LOOP
            INSERT INTO public.invoice_line_items (
                invoice_id, catalog_item_id, item_name, staff_user_id, 
                quantity, unit_price, line_discount_amount, commission_earned
            ) VALUES (
                NEW.invoice_id,
                (line_item->>'catalog_item_id')::UUID,
                line_item->>'item_name',
                (line_item->>'staff_user_id')::UUID,
                (line_item->>'quantity')::INTEGER,
                (line_item->>'unit_price')::DECIMAL,
                COALESCE((line_item->>'line_discount_amount')::DECIMAL, 0.00),
                COALESCE((line_item->>'commission_earned')::DECIMAL, 0.00)
            );
        END LOOP;
        
    END IF;

    -- Handle Rejection stamping for standard updates
    IF TG_OP = 'UPDATE' AND NEW.status = 'REJECTED' AND OLD.status = 'PENDING' THEN
        NEW.reviewed_by := auth.uid();
        NEW.reviewed_at := NOW();
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- IMPORTANT: This trigger must fire AFTER so it has access to the master tables securely
DROP TRIGGER IF EXISTS on_invoice_edit_approved ON public.invoice_edit_requests;
CREATE TRIGGER apply_approved_invoice_changes
    AFTER INSERT OR UPDATE ON public.invoice_edit_requests
    FOR EACH ROW EXECUTE FUNCTION public.auto_apply_approved_invoice_edit();

CREATE OR REPLACE FUNCTION public.trigger_invoice_edit_notifications()
RETURNS trigger AS $$
BEGIN
    -- ONLY send notifications if the request is actually waiting for someone!
    IF NEW.status = 'PENDING' THEN
        -- Notify Owners
        INSERT INTO public.app_notifications (org_id, branch_id, user_id, category, title, message, action_data)
        SELECT NEW.org_id, NULL, m.user_id, 'APPROVAL_REQUEST', 'Invoice Edit Requested', 'A staff member requested a financial correction.', 
               jsonb_build_object('route', '/approvals/invoices', 'request_id', NEW.id)
        FROM public.memberships m
        WHERE m.org_id = NEW.org_id AND m.role = 'OWNER';

        -- Notify Managers
        INSERT INTO public.app_notifications (org_id, branch_id, user_id, category, title, message, action_data)
        SELECT NEW.org_id, NEW.branch_id, sba.user_id, 'APPROVAL_REQUEST', 'Invoice Edit Requested', 'Review a correction in your branch.', 
               jsonb_build_object('route', '/approvals/invoices', 'request_id', NEW.id)
        FROM public.staff_branch_assignments sba
        JOIN public.memberships m ON sba.user_id = m.user_id AND m.org_id = NEW.org_id
        WHERE sba.branch_id = NEW.branch_id AND m.role = 'MANAGER';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Bind the notification function to the edit requests table
DROP TRIGGER IF EXISTS on_invoice_edit_request_created ON public.invoice_edit_requests;

CREATE TRIGGER on_invoice_edit_request_created
    AFTER INSERT ON public.invoice_edit_requests
    FOR EACH ROW EXECUTE FUNCTION public.trigger_invoice_edit_notifications();

    -- 1. Create/Update the Function
CREATE OR REPLACE FUNCTION public.auto_approve_admin_requests()
RETURNS trigger AS $$
DECLARE
    v_role TEXT := auth.jwt() -> 'app_metadata' ->> 'role';
    v_branch UUID := (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid;
BEGIN
    -- OWNER auto-approves ANYTHING they submit.
    -- MANAGER auto-approves ONLY 'EDIT' requests for their own branch.
    IF v_role = 'OWNER' OR (v_role = 'MANAGER' AND NEW.branch_id = v_branch AND NEW.type = 'EDIT') THEN
        NEW.status := 'APPROVED';
        NEW.reviewed_by := auth.uid(); 
        NEW.reviewed_at := NOW();
    END IF;
    
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 2. Clean up any old triggers
DROP TRIGGER IF EXISTS intercept_admin_invoice_requests ON public.invoice_edit_requests;
DROP TRIGGER IF EXISTS "01_intercept_admin_invoice_requests" ON public.invoice_edit_requests;

-- 3. Create the new BEFORE trigger (Alphabetically first)
CREATE TRIGGER "01_intercept_admin_invoice_requests"
    BEFORE INSERT ON public.invoice_edit_requests
    FOR EACH ROW EXECUTE FUNCTION public.auto_approve_admin_requests();

-- ==========================================
-- STEP 2: THE EXECUTION ENGINE (UPDATED)
-- ==========================================

-- 1. Create/Update the Function
CREATE OR REPLACE FUNCTION public.auto_apply_approved_invoice_edit()
RETURNS trigger AS $$
DECLARE
    v_snapshot JSONB;
    v_item JSONB;
    should_execute BOOLEAN := FALSE;
BEGIN
    -- Defensive check: Ensure we have an ID to link to the master invoice
    IF NEW.id IS NULL THEN 
        NEW.id := gen_random_uuid(); 
    END IF;

    -- Scenario A: Admin instant auto-approval on creation
    IF TG_OP = 'INSERT' AND NEW.status = 'APPROVED' THEN
        should_execute := TRUE;
    END IF;

    -- Scenario B: Manager manual approval
    IF TG_OP = 'UPDATE' AND NEW.status = 'APPROVED' AND OLD.status = 'PENDING' THEN
        should_execute := TRUE;
        NEW.reviewed_by := auth.uid();
        NEW.reviewed_at := NOW();
    END IF;

    -- Handle Rejection stamping
    IF TG_OP = 'UPDATE' AND NEW.status = 'REJECTED' AND OLD.status = 'PENDING' THEN
        NEW.reviewed_by := auth.uid();
        NEW.reviewed_at := NOW();
    END IF;

    -- ==========================================
    -- THE EXECUTION ENGINE
    -- ==========================================
    IF should_execute THEN
        
        -- 1. CAPTURE THE TIME MACHINE SNAPSHOT
        SELECT jsonb_build_object(
            'status', i.status,
            'invoice_totals', jsonb_build_object(
                'subtotal_amount', i.subtotal_amount,
                'discount_amount', i.discount_amount,
                'tax_amount', i.tax_amount,
                'total_amount', i.total_amount
            ),
            'line_items', COALESCE((
                SELECT jsonb_agg(row_to_json(li)) 
                FROM public.invoice_line_items li WHERE li.invoice_id = NEW.invoice_id
            ), '[]'::jsonb),
            'payments', COALESCE((
                SELECT jsonb_agg(row_to_json(p)) 
                FROM public.invoice_payments p WHERE p.invoice_id = NEW.invoice_id
            ), '[]'::jsonb)
        ) INTO v_snapshot
        FROM public.invoices i WHERE i.id = NEW.invoice_id;

        -- Attach the snapshot to the request row automatically
        NEW.previous_state := v_snapshot;

        -- 2. BRANCH LOGIC: Are we editing line items, or just voiding/refunding?
        IF NEW.type = 'EDIT' THEN
            
            -- Overwrite Master Invoice Totals
            UPDATE public.invoices
            SET 
                subtotal_amount = (NEW.proposed_changes->'invoice_totals'->>'subtotal_amount')::DECIMAL,
                discount_amount = (NEW.proposed_changes->'invoice_totals'->>'discount_amount')::DECIMAL,
                tax_amount = (NEW.proposed_changes->'invoice_totals'->>'tax_amount')::DECIMAL,
                total_amount = (NEW.proposed_changes->'invoice_totals'->>'total_amount')::DECIMAL,
                is_edited = TRUE,
                last_edited_at = NOW()
                -- Removed last_edit_request_id here!
            WHERE id = NEW.invoice_id;

            -- Wipe and replace line items
            DELETE FROM public.invoice_line_items WHERE invoice_id = NEW.invoice_id;
            FOR v_item IN SELECT * FROM jsonb_array_elements(NEW.proposed_changes->'line_items')
            LOOP
                INSERT INTO public.invoice_line_items (
                    invoice_id, catalog_item_id, item_name, staff_user_id, 
                    quantity, unit_price, line_discount_amount, commission_earned
                ) VALUES (
                    NEW.invoice_id,
                    (v_item->>'catalog_item_id')::UUID,
                    v_item->>'item_name',
                    (v_item->>'staff_user_id')::UUID,
                    (v_item->>'quantity')::INTEGER,
                    (v_item->>'unit_price')::DECIMAL,
                    COALESCE((v_item->>'line_discount_amount')::DECIMAL, 0.00),
                    COALESCE((v_item->>'commission_earned')::DECIMAL, 0.00)
                );
            END LOOP;

            -- Wipe and replace payments
            DELETE FROM public.invoice_payments WHERE invoice_id = NEW.invoice_id;
            FOR v_item IN SELECT * FROM jsonb_array_elements(NEW.proposed_changes->'payments')
            LOOP
                INSERT INTO public.invoice_payments (
                    invoice_id, payment_method, amount
                ) VALUES (
                    NEW.invoice_id,
                    (v_item->>'payment_method')::payment_method,
                    (v_item->>'amount')::DECIMAL
                );
            END LOOP;

        -- Removed 'CANCEL' from this list!
        ELSIF NEW.type IN ('VOID', 'REFUND') THEN
            
            -- If it's a void/refund, DO NOT wipe line items. Just update the master status.
            UPDATE public.invoices
            SET 
                status = (NEW.proposed_changes->>'proposed_status')::invoice_status,
                is_edited = TRUE,
                last_edited_at = NOW()
                -- Removed last_edit_request_id here!
            WHERE id = NEW.invoice_id;
            
        END IF;

    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 2. Clean up old triggers
DROP TRIGGER IF EXISTS apply_approved_invoice_changes ON public.invoice_edit_requests;
DROP TRIGGER IF EXISTS "02_apply_approved_invoice_changes" ON public.invoice_edit_requests;

-- 3. Create new BEFORE trigger (Alphabetically second)
CREATE TRIGGER "02_apply_approved_invoice_changes"
    BEFORE INSERT OR UPDATE ON public.invoice_edit_requests
    FOR EACH ROW EXECUTE FUNCTION public.auto_apply_approved_invoice_edit();

-- 1. Create/Update the Function
CREATE OR REPLACE FUNCTION public.trigger_invoice_edit_notifications()
RETURNS trigger AS $$
DECLARE
    v_action_title TEXT;
BEGIN
    -- ONLY send notifications if the request is actually waiting for someone!
    IF NEW.status = 'PENDING' THEN
        
        v_action_title := 'Invoice ' || NEW.type || ' Requested';

        -- 1. NOTIFY OWNERS (They get EVERYTHING: EDIT, VOID, CANCEL, REFUND)
        INSERT INTO public.app_notifications (org_id, branch_id, user_id, category, title, message, action_data)
        SELECT NEW.org_id, NULL, m.user_id, 'APPROVAL_REQUEST', v_action_title, 'A staff member requested a financial correction.', 
               jsonb_build_object('route', '/approvals/invoices', 'request_id', NEW.id)
        FROM public.memberships m
        WHERE m.org_id = NEW.org_id AND m.role = 'OWNER';

        -- 2. NOTIFY MANAGERS (They get ONLY 'EDIT' requests)
        IF NEW.type = 'EDIT' THEN
            INSERT INTO public.app_notifications (org_id, branch_id, user_id, category, title, message, action_data)
            SELECT NEW.org_id, NEW.branch_id, sba.user_id, 'APPROVAL_REQUEST', v_action_title, 'Review an edit correction in your branch.', 
                   jsonb_build_object('route', '/approvals/invoices', 'request_id', NEW.id)
            FROM public.staff_branch_assignments sba
            JOIN public.memberships m ON sba.user_id = m.user_id AND m.org_id = NEW.org_id
            WHERE sba.branch_id = NEW.branch_id AND m.role = 'MANAGER';
        END IF;

    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 2. Clean up old trigger
DROP TRIGGER IF EXISTS on_invoice_edit_request_created ON public.invoice_edit_requests;

-- 3. Re-create the AFTER trigger
CREATE TRIGGER on_invoice_edit_request_created
    AFTER INSERT ON public.invoice_edit_requests
    FOR EACH ROW EXECUTE FUNCTION public.trigger_invoice_edit_notifications();

CREATE OR REPLACE FUNCTION public.verify_and_accept_invite(
    p_invite_code TEXT
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_hashed TEXT;
    v_pepper TEXT := 'super-secret-salon-pepper-123!'; 
    v_invite_record RECORD;
BEGIN
    -- 1. Hash the incoming code
    v_hashed := encode(digest(p_invite_code || v_pepper, 'sha256'), 'hex');

    -- 2. Validate invite and LOCK the row to prevent double-click race conditions
    SELECT * INTO v_invite_record
    FROM public.pending_staff_invites
    WHERE invitation_code = v_hashed
      AND is_used = false
      AND expires_at > now()
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid or expired invite code.';
    END IF;

    -- 3. Mark as used
    UPDATE public.pending_staff_invites
    SET is_used = true
    WHERE id = v_invite_record.id;

    -- 4. Upsert Organization Membership (Fixes the re-hire bug)
    INSERT INTO public.memberships (user_id, org_id, role, is_active)
    VALUES (auth.uid(), v_invite_record.org_id, v_invite_record.role, true)
    ON CONFLICT (user_id, org_id) 
    DO UPDATE SET 
        role = EXCLUDED.role,
        is_active = true;

    -- 5. Assign to Multiple Branches
    IF v_invite_record.role IN ('MANAGER', 'STAFF', 'APPRENTICE') THEN
        INSERT INTO public.staff_branch_assignments (user_id, branch_id)
        SELECT auth.uid(), unnest(v_invite_record.branch_ids)
        ON CONFLICT (user_id, branch_id) DO NOTHING;
    END IF;

    -- 6. Crucial: Inject context into the JWT so they don't get RLS errors immediately
    UPDATE auth.users 
    SET raw_app_meta_data = 
        COALESCE(raw_app_meta_data, '{}'::jsonb) || 
        jsonb_build_object(
            'org_id', v_invite_record.org_id, 
            'role', v_invite_record.role
            -- Note: We don't set branch_id here because they might have multiple. 
            -- Your frontend should ask them which branch they are clocking into.
        )
    WHERE id = auth.uid();

    RETURN jsonb_build_object(
        'success', true,
        'org_id', v_invite_record.org_id,
        'role', v_invite_record.role
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.search_walkin_customer(
    p_search_term TEXT
)
-- 1. We strictly define the "piece of paper" the teller hands back.
RETURNS TABLE (
    customer_id UUID,
    full_name TEXT,
    phone_number TEXT,
    birth_month SMALLINT,
    birth_day SMALLINT
)
LANGUAGE plpgsql 
-- 2. SECURITY DEFINER makes the function act as the Database Admin temporarily
SECURITY DEFINER 
AS $$
DECLARE
    v_org_id UUID := (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid;
BEGIN
    -- 3. Verify they actually belong to a salon
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated to an organization.';
    END IF;

    -- 4. THE SHIELD: Force them to provide at least 3 characters.
    -- This makes it mathematically impossible to scrape the whole database.
    IF length(trim(p_search_term)) < 3 THEN
        RAISE EXCEPTION 'Search term must be at least 3 characters long.';
    END IF;

    -- 5. Fetch and return the specific data
    RETURN QUERY 
    SELECT 
        c.id, 
        c.full_name, 
        c.phone_number,
        c.birth_month,
        c.birth_day
    FROM public.customers c
    WHERE c.org_id = v_org_id
      AND (
          c.phone_number ILIKE '%' || p_search_term || '%'
          OR c.full_name ILIKE '%' || p_search_term || '%'
      )
    -- 6. THE CAP: Even if they search "John", only return the first 10.
    LIMIT 10;
END;
$$;

CREATE OR REPLACE FUNCTION public.set_user_context(target_org_id UUID, target_branch_id UUID DEFAULT NULL)
RETURNS boolean AS $$
DECLARE
    v_org_active BOOLEAN;
    v_role public.user_role;
    v_mem_active BOOLEAN;
    v_is_assigned BOOLEAN;
    
    -- Configuration variables with default fallbacks
    v_salon_type public.salon_type := 'UNISEX';
    v_workflow public.billing_workflow_mode := 'BILLING_FIRST';
    v_wallets BOOLEAN := FALSE;
    v_whatsapp BOOLEAN := FALSE;
BEGIN
    -- 1. Check if Organization exists and is ACTIVE
    SELECT is_active INTO v_org_active 
    FROM public.organizations 
    WHERE id = target_org_id;
    
    IF v_org_active IS NULL THEN 
        RAISE EXCEPTION 'Organization not found.'; 
    END IF;
    IF NOT v_org_active THEN 
        RAISE EXCEPTION 'ACCESS DENIED: This organization has been deactivated.'; 
    END IF;

    -- 2. Check if the User has an ACTIVE Membership in this Org
    SELECT role, is_active INTO v_role, v_mem_active 
    FROM public.memberships 
    WHERE org_id = target_org_id AND user_id = auth.uid();
    
    IF v_role IS NULL THEN 
        RAISE EXCEPTION 'ACCESS DENIED: You are not a member of this organization.'; 
    END IF;
    IF NOT v_mem_active THEN 
        RAISE EXCEPTION 'ACCESS DENIED: Your account for this salon is inactive.'; 
    END IF;

    -- 3. Branch Validation & Feature Configuration Lookup
    IF target_branch_id IS NOT NULL THEN
        -- Verify branch matches organization and check its active state
        IF NOT EXISTS (SELECT 1 FROM public.branches WHERE id = target_branch_id AND org_id = target_org_id AND is_active = TRUE) THEN
            RAISE EXCEPTION 'INVALID REQUEST: Branch does not belong to this organization or is inactive.';
        END IF;

        -- Extract specific operational configurations from the targeted branch row
        SELECT salon_type, workflow_mode, enable_wallets, enable_whatsapp 
        INTO v_salon_type, v_workflow, v_wallets, v_whatsapp
        FROM public.branches 
        WHERE id = target_branch_id;

        -- If they are MANAGER, STAFF, or APPRENTICE, strictly check staff_branch_assignments[cite: 2]
        IF v_role IN ('MANAGER', 'STAFF', 'APPRENTICE') THEN
            SELECT EXISTS (
                SELECT 1 FROM public.staff_branch_assignments 
                WHERE user_id = auth.uid() AND branch_id = target_branch_id
            ) INTO v_is_assigned;
            
            IF NOT v_is_assigned THEN 
                RAISE EXCEPTION 'ACCESS DENIED: You are not assigned to work at this branch.'; 
            END IF;
        END IF;
    END IF;

    -- 4. Update the JWT App Metadata safely using the loaded configurations[cite: 2]
    UPDATE auth.users 
    SET raw_app_meta_data = 
        COALESCE(raw_app_meta_data, '{}'::jsonb) || 
        jsonb_build_object(
            'org_id', target_org_id, 
            'branch_id', target_branch_id, 
            'role', v_role,
            'salon_type', v_salon_type,
            'workflow_mode', v_workflow,
            'enable_wallets', v_wallets,
            'enable_whatsapp', v_whatsapp
        )
    WHERE id = auth.uid();

    RETURN true;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

CREATE OR REPLACE FUNCTION public.create_new_salon(
    salon_name TEXT,
    branch_name TEXT,
    p_salon_type public.salon_type DEFAULT 'UNISEX'
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  new_org_id UUID;
  new_branch_id UUID;
  v_workflow public.billing_workflow_mode;
  v_wallets BOOLEAN;
BEGIN
    -- Evaluate operational workflow presets based on the salon type
    IF p_salon_type = 'MENS' THEN
        v_workflow := 'BILLING_FIRST';
        v_wallets := FALSE;
    ELSE
        v_workflow := 'CUSTOMER_FIRST';
        v_wallets := TRUE;
    END IF;

  -- 1. Create Org with 21-Day Free Trial[cite: 2]
  INSERT INTO public.organizations (name, subscription_tier, current_period_end, salon_type)
  VALUES (salon_name, 'FREE_TRIAL', now() + interval '21 days', p_salon_type)
  RETURNING id INTO new_org_id;

  -- 2. Create Initial Branch with embedded modular configuration presets
  INSERT INTO public.branches (org_id, name, salon_type, workflow_mode, enable_wallets, enable_whatsapp)
  VALUES (new_org_id, branch_name, p_salon_type, v_workflow, v_wallets, FALSE)
  RETURNING id INTO new_branch_id;

  -- 3. Create Membership (Owner)[cite: 2]
  INSERT INTO public.memberships (user_id, org_id, role)
  VALUES (auth.uid(), new_org_id, 'OWNER');

  -- 4. Inject structural properties directly into context claims[cite: 2]
  UPDATE auth.users
  SET raw_app_meta_data =
      COALESCE(raw_app_meta_data, '{}'::jsonb) ||
      jsonb_build_object(
          'org_id', new_org_id,
          'branch_id', new_branch_id,
          'role', 'OWNER',
          'salon_type', p_salon_type,
          'workflow_mode', v_workflow,
          'enable_wallets', v_wallets,
          'enable_whatsapp', false
      )
  WHERE id = auth.uid();
END;
$$;

CREATE OR REPLACE FUNCTION public.create_new_salon_v2(
    p_salon_name TEXT,
    p_branches JSONB -- e.g. [{"name": "Branch A", "salon_type": "UNISEX", "workflow_mode": "BILLING_FIRST", "enable_wallets": true}]
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  new_org_id UUID;
  first_branch_id UUID;
  branch_record RECORD;
  v_branch_id UUID;
  is_first BOOLEAN := TRUE;
  v_first_salon_type public.salon_type;
  v_first_workflow public.billing_workflow_mode;
  v_first_wallets BOOLEAN;
  v_org_count INTEGER;
  v_branches_out JSONB := '[]'::jsonb;
BEGIN
  -- 1. Tamper-Proof Ownership Check (Max 2 Organizations per user)
  SELECT count(*) INTO v_org_count
  FROM public.memberships
  WHERE user_id = auth.uid() AND role = 'OWNER';
  
  IF v_org_count >= 2 THEN
    RAISE EXCEPTION 'LIMIT EXCEEDED: You cannot create more than 2 organizations.';
  END IF;
  -- 2. Validate input branches
  IF p_branches IS NULL OR jsonb_array_length(p_branches) = 0 THEN
    RAISE EXCEPTION 'INVALID REQUEST: At least one branch must be provided.';
  END IF;
  -- 3. Create Org with 21-Day Free Trial
  v_first_salon_type := COALESCE((p_branches->0->>'salon_type')::public.salon_type, 'UNISEX');
  
  INSERT INTO public.organizations (name, subscription_tier, current_period_end, salon_type) 
  VALUES (p_salon_name, 'FREE_TRIAL', now() + interval '21 days', v_first_salon_type) 
  RETURNING id INTO new_org_id;
  
  -- 4. Create Membership (Owner)
  INSERT INTO public.memberships (user_id, org_id, role) 
  VALUES (auth.uid(), new_org_id, 'OWNER');
  -- 5. Create Branches loop
  FOR branch_record IN SELECT * FROM jsonb_to_recordset(p_branches) AS x(
    name TEXT, 
    salon_type public.salon_type, 
    workflow_mode public.billing_workflow_mode, 
    enable_wallets BOOLEAN
  ) LOOP
    INSERT INTO public.branches (org_id, name, salon_type, workflow_mode, enable_wallets, enable_whatsapp)
    VALUES (
      new_org_id, 
      branch_record.name, 
      COALESCE(branch_record.salon_type, 'UNISEX'), 
      COALESCE(branch_record.workflow_mode, 'BILLING_FIRST'), 
      COALESCE(branch_record.enable_wallets, FALSE), 
      FALSE
    )
    RETURNING id INTO v_branch_id;
    
    -- Accumulate branch mapping info to return
    v_branches_out := v_branches_out || jsonb_build_object(
        'name', branch_record.name,
        'id', v_branch_id
    );
    IF is_first THEN
      first_branch_id := v_branch_id;
      v_first_workflow := COALESCE(branch_record.workflow_mode, 'BILLING_FIRST');
      v_first_wallets := COALESCE(branch_record.enable_wallets, FALSE);
      is_first := FALSE;
    END IF;
  END LOOP;
  
  -- 6. Inject structural properties directly into context claims of the user
  UPDATE auth.users
  SET raw_app_meta_data =
      COALESCE(raw_app_meta_data, '{}'::jsonb) ||
      jsonb_build_object(
          'org_id', new_org_id,
          'branch_id', first_branch_id,
          'role', 'OWNER',
          'salon_type', v_first_salon_type,
          'workflow_mode', v_first_workflow,
          'enable_wallets', v_first_wallets,
          'enable_whatsapp', false
      )
  WHERE id = auth.uid();
  RETURN jsonb_build_object(
      'success', true,
      'org_id', new_org_id,
      'branches', v_branches_out
  );
END;
$$;