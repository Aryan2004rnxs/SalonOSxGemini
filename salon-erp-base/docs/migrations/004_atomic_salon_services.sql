-- ====================================================================================
-- MIGRATION 004: ATOMIC SALON & SERVICE CREATION IN RPC
-- Enables create_new_salon_v2 to accept embedded services per branch and insert catalog_items
-- inside the SECURITY DEFINER transaction.
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.create_new_salon_v2(
    p_salon_name TEXT,
    p_branches JSONB -- e.g. [{"name": "Main Branch", "salon_type": "UNISEX", "workflow_mode": "BILLING_FIRST", "enable_wallets": false, "services": [{"name": "Haircut", "price": 200, "duration": 30}]}]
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
