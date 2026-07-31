CREATE OR REPLACE FUNCTION public.sync_user_to_public()
RETURNS trigger AS $$
BEGIN
  INSERT INTO public.users (id, email, full_name, phone_number)
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(NEW.raw_user_meta_data->>'full_name', 'Unknown User'),
    NEW.raw_user_meta_data->>'phone_number'
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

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
    p_branches JSONB -- e.g. [{"name": "Branch A", "salon_type": "UNISEX", "workflow_mode": "BILLING_FIRST", "enable_wallets": true, "services": [{"name": "Haircut", "price": 200, "duration": 30}]}]
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  new_org_id UUID;
  first_branch_id UUID;
  branch_record RECORD;
  service_record RECORD;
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
  -- 5. Create Branches & Catalog Services loop
  FOR branch_record IN SELECT * FROM jsonb_to_recordset(p_branches) AS x(
    name TEXT, 
    salon_type public.salon_type, 
    workflow_mode public.billing_workflow_mode, 
    enable_wallets BOOLEAN,
    services JSONB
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

    -- 5b. Insert catalog items / services if provided for this branch
    IF branch_record.services IS NOT NULL AND jsonb_typeof(branch_record.services) = 'array' AND jsonb_array_length(branch_record.services) > 0 THEN
      FOR service_record IN SELECT * FROM jsonb_to_recordset(branch_record.services) AS s(
        name TEXT,
        price NUMERIC,
        duration INTEGER
      ) LOOP
        IF service_record.name IS NOT NULL AND trim(service_record.name) <> '' THEN
          INSERT INTO public.catalog_items (
            org_id,
            branch_id,
            name,
            type,
            default_price,
            duration_minutes,
            default_commission_percent,
            is_active
          ) VALUES (
            new_org_id,
            v_branch_id,
            trim(service_record.name),
            'SERVICE'::public.catalog_type,
            COALESCE(service_record.price, 0),
            COALESCE(service_record.duration, 30),
            0.00,
            TRUE
          );
        END IF;
      END LOOP;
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

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- NOTE: digest() is schema-qualified (extensions.digest) and search_path is pinned
-- to `public, extensions, pg_temp` on both functions below. See migrations/006_fix_invite_digest_search_path.sql
-- for why: pgcrypto lives in the `extensions` schema in Supabase, and 002d's blanket
-- search_path-pinning sweep dropped `extensions` from these functions' resolution path,
-- breaking invite code generation/verification.

CREATE OR REPLACE FUNCTION public.generate_invite_code(
    p_org_id UUID,
    p_branch_ids UUID[],
    p_phone_number TEXT,
    p_full_name TEXT,
    p_role public.user_role
)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_plaintext TEXT := '';
    v_chars TEXT := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    v_hashed TEXT;
    v_pepper TEXT := 'super-secret-salon-pepper-123!';
    i INTEGER;
BEGIN
    FOR i IN 1..6 LOOP
        v_plaintext := v_plaintext || substr(v_chars, floor(random() * length(v_chars) + 1)::integer, 1);
    END LOOP;

    v_hashed := encode(extensions.digest(v_plaintext || v_pepper, 'sha256'), 'hex');

    INSERT INTO public.pending_staff_invites (
        org_id, branch_ids, phone_number, full_name, role, invitation_code, created_by
    ) VALUES (
        p_org_id, p_branch_ids, p_phone_number, p_full_name, p_role, v_hashed, auth.uid()
    );

    RETURN v_plaintext;
END;
$$;


CREATE OR REPLACE FUNCTION public.verify_and_accept_invite(
    p_invite_code TEXT
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_hashed TEXT;
    v_pepper TEXT := 'super-secret-salon-pepper-123!';
    v_invite_record RECORD;
BEGIN
    v_hashed := encode(extensions.digest(p_invite_code || v_pepper, 'sha256'), 'hex');

    -- Lock the row to prevent double-click race conditions
    SELECT * INTO v_invite_record
    FROM public.pending_staff_invites
    WHERE invitation_code = v_hashed
      AND is_used = false
      AND expires_at > now()
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid or expired invite code.';
    END IF;

    UPDATE public.pending_staff_invites
    SET is_used = true
    WHERE id = v_invite_record.id;

    -- Upsert membership to handle re-hire cases
    INSERT INTO public.memberships (user_id, org_id, role, is_active)
    VALUES (auth.uid(), v_invite_record.org_id, v_invite_record.role, true)
    ON CONFLICT (user_id, org_id)
    DO UPDATE SET
        role = EXCLUDED.role,
        is_active = true;

    IF v_invite_record.role IN ('MANAGER', 'STAFF', 'APPRENTICE') THEN
        INSERT INTO public.staff_branch_assignments (user_id, branch_id)
        SELECT auth.uid(), unnest(v_invite_record.branch_ids)
        ON CONFLICT (user_id, branch_id) DO NOTHING;
    END IF;

    -- Inject org context into JWT; branch_id omitted as user may have multiple
    UPDATE auth.users
    SET raw_app_meta_data =
        COALESCE(raw_app_meta_data, '{}'::jsonb) ||
        jsonb_build_object(
            'org_id', v_invite_record.org_id,
            'role', v_invite_record.role
        )
    WHERE id = auth.uid();

    RETURN jsonb_build_object(
        'success', true,
        'org_id', v_invite_record.org_id,
        'role', v_invite_record.role
    );
END;
$$;


CREATE OR REPLACE FUNCTION public.auto_approve_admin_requests()
RETURNS trigger AS $$
DECLARE
    v_role TEXT := auth.jwt() -> 'app_metadata' ->> 'role';
    v_branch UUID := (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid;
BEGIN
    -- OWNER auto-approves anything; MANAGER auto-approves only EDIT requests for their own branch
    IF v_role = 'OWNER' OR (v_role = 'MANAGER' AND NEW.branch_id = v_branch AND NEW.type = 'EDIT') THEN
        NEW.status := 'APPROVED';
        NEW.reviewed_by := auth.uid();
        NEW.reviewed_at := NOW();
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS intercept_admin_invoice_requests ON public.invoice_edit_requests;
DROP TRIGGER IF EXISTS "01_intercept_admin_invoice_requests" ON public.invoice_edit_requests;
CREATE TRIGGER "01_intercept_admin_invoice_requests"
    BEFORE INSERT ON public.invoice_edit_requests
    FOR EACH ROW EXECUTE FUNCTION public.auto_approve_admin_requests();


CREATE OR REPLACE FUNCTION public.auto_apply_approved_invoice_edit()
RETURNS trigger AS $$
DECLARE
    v_snapshot JSONB;
    v_item JSONB;
    should_execute BOOLEAN := FALSE;
BEGIN
    IF NEW.id IS NULL THEN
        NEW.id := gen_random_uuid();
    END IF;

    -- Scenario A: Admin instant auto-approval on INSERT
    IF TG_OP = 'INSERT' AND NEW.status = 'APPROVED' THEN
        should_execute := TRUE;
    END IF;

    -- Scenario B: Manager manual approval on UPDATE
    IF TG_OP = 'UPDATE' AND NEW.status = 'APPROVED' AND OLD.status = 'PENDING' THEN
        should_execute := TRUE;
        NEW.reviewed_by := auth.uid();
        NEW.reviewed_at := NOW();
    END IF;

    -- Stamp reviewer on rejection
    IF TG_OP = 'UPDATE' AND NEW.status = 'REJECTED' AND OLD.status = 'PENDING' THEN
        NEW.reviewed_by := auth.uid();
        NEW.reviewed_at := NOW();
    END IF;

    IF should_execute THEN

        -- Capture snapshot of current state before applying changes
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

        NEW.previous_state := v_snapshot;

        IF NEW.type = 'EDIT' THEN

            UPDATE public.invoices
            SET
                subtotal_amount = (NEW.proposed_changes->'invoice_totals'->>'subtotal_amount')::DECIMAL,
                discount_amount = (NEW.proposed_changes->'invoice_totals'->>'discount_amount')::DECIMAL,
                tax_amount      = (NEW.proposed_changes->'invoice_totals'->>'tax_amount')::DECIMAL,
                total_amount    = (NEW.proposed_changes->'invoice_totals'->>'total_amount')::DECIMAL,
                is_edited       = TRUE,
                last_edited_at  = NOW()
            WHERE id = NEW.invoice_id;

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

        ELSIF NEW.type IN ('VOID', 'REFUND') THEN

            UPDATE public.invoices
            SET
                status         = (NEW.proposed_changes->>'proposed_status')::invoice_status,
                is_edited      = TRUE,
                last_edited_at = NOW()
            WHERE id = NEW.invoice_id;

        END IF;

    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS apply_approved_invoice_changes ON public.invoice_edit_requests;
DROP TRIGGER IF EXISTS "02_apply_approved_invoice_changes" ON public.invoice_edit_requests;
CREATE TRIGGER "02_apply_approved_invoice_changes"
    BEFORE INSERT OR UPDATE ON public.invoice_edit_requests
    FOR EACH ROW EXECUTE FUNCTION public.auto_apply_approved_invoice_edit();


CREATE OR REPLACE FUNCTION public.trigger_invoice_edit_notifications()
RETURNS trigger AS $$
DECLARE
    v_action_title TEXT;
BEGIN
    IF NEW.status = 'PENDING' THEN

        v_action_title := 'Invoice ' || NEW.type || ' Requested';

        -- Notify all Owners (all request types)
        INSERT INTO public.app_notifications (org_id, branch_id, user_id, category, title, message, action_data)
        SELECT NEW.org_id, NULL, m.user_id, 'APPROVAL_REQUEST', v_action_title,
               'A staff member requested a financial correction.',
               jsonb_build_object('route', '/approvals/invoices', 'request_id', NEW.id)
        FROM public.memberships m
        WHERE m.org_id = NEW.org_id AND m.role = 'OWNER';

        -- Notify branch Managers (EDIT requests only)
        IF NEW.type = 'EDIT' THEN
            INSERT INTO public.app_notifications (org_id, branch_id, user_id, category, title, message, action_data)
            SELECT NEW.org_id, NEW.branch_id, sba.user_id, 'APPROVAL_REQUEST', v_action_title,
                   'Review an edit correction in your branch.',
                   jsonb_build_object('route', '/approvals/invoices', 'request_id', NEW.id)
            FROM public.staff_branch_assignments sba
            JOIN public.memberships m ON sba.user_id = m.user_id AND m.org_id = NEW.org_id
            WHERE sba.branch_id = NEW.branch_id AND m.role = 'MANAGER';
        END IF;

    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS on_invoice_edit_request_created ON public.invoice_edit_requests;
CREATE TRIGGER on_invoice_edit_request_created
    AFTER INSERT ON public.invoice_edit_requests
    FOR EACH ROW EXECUTE FUNCTION public.trigger_invoice_edit_notifications();


CREATE OR REPLACE FUNCTION public.search_walkin_customer(
    p_search_term TEXT
)
RETURNS TABLE (
    customer_id UUID,
    full_name TEXT,
    phone_number TEXT,
    birth_month SMALLINT,
    birth_day SMALLINT
)
LANGUAGE plpgsql
SECURITY DEFINER AS $$
DECLARE
    v_org_id UUID := (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid;
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated to an organization.';
    END IF;

    IF length(trim(p_search_term)) < 3 THEN
        RAISE EXCEPTION 'Search term must be at least 3 characters long.';
    END IF;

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
    LIMIT 10;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_user_to_public()
  RETURNS trigger AS $$
  BEGIN
    INSERT INTO public.users (id, email, full_name, phone_number)
    VALUES (
      NEW.id,
      NEW.email,
      COALESCE(NEW.raw_user_meta_data->>'full_name', 'Unknown User'),
      COALESCE(NEW.phone, NEW.raw_user_meta_data->>'phone_number')
    );
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql SECURITY DEFINER;

  CREATE OR REPLACE FUNCTION public.sync_user_to_public()
  RETURNS trigger AS $$
  BEGIN
    INSERT INTO public.users (id, email, full_name, phone_number)
    VALUES (
      NEW.id,
      NEW.email,
      COALESCE(NEW.raw_user_meta_data->>'full_name', 'New User'),
      COALESCE(NEW.phone, NEW.raw_user_meta_data->>'phone_number')
    )
    ON CONFLICT (id) DO NOTHING;
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql SECURITY DEFINER;