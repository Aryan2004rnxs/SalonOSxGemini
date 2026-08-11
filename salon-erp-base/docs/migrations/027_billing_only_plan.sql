-- ====================================================================================
-- MIGRATION 027 — THE "COUNTER" PLAN: A BILLING-ONLY ENTITLEMENT
-- ====================================================================================
-- WHY A NEW COLUMN INSTEAD OF A THIRD workflow_mode VALUE
-- ====================================================================================
-- The obvious way to add a billing-only mode is a third value on billing_workflow_mode.
-- That would be wrong, for one reason: workflow_mode is written by an owner-facing settings
-- screen (BillingStyleScreen.tsx does `UPDATE branches SET workflow_mode = ...`). Putting a
-- PRICED entitlement in a field the customer can write means any owner on the ₹199 Counter
-- plan can tap their way into the ₹800 product. The honour system is not an access model.
--
-- So entitlement gets its own column, with a different write rule:
--
--   workflow_mode  →  the owner chooses, any time, freely.        (unchanged by this file)
--   plan_code      →  set ONCE at signup, then only by us.
--
-- plan_code also OVERRIDES workflow_mode rather than coexisting with it: a BILLING_ONLY
-- branch that still has workflow_mode = 'CUSTOMER_FIRST' stored gets the Counter shell. The
-- stored workflow_mode is preserved untouched so that an upgrade back to FULL restores the
-- owner's original choice instead of silently resetting it.
--
-- ====================================================================================
-- HOW "SET ONCE AT SIGNUP, THEN LOCKED" IS ENFORCED
-- ====================================================================================
-- The write lock is a BEFORE **UPDATE** trigger. INSERT is deliberately left open.
--
-- That asymmetry is the whole mechanism, and it is worth stating plainly because it looks
-- like an oversight:
--
--   • Signup goes through create_new_salon_v2(), which INSERTs the branch rows. INSERT is
--     unguarded, so the plan chooser in onboarding can set plan_code. No special privilege,
--     no service-role round trip, no second step that could fail half-way.
--   • Every change AFTER that is an UPDATE, and the trigger raises unless the caller has no
--     JWT claims at all — which is true only of the service role. So upgrades and downgrades
--     go through scripts/set_plan.mjs (or, later, a payment webhook) and nowhere else.
--
-- The residual loophole is delete-the-org-and-sign-up-again. It is left open on purpose: it
-- costs the owner every bill, every customer and every staff record they have, which is a
-- far higher price than ₹601/month.
--
-- ====================================================================================
-- WHY current_plan_code() READS THE TABLE AND NOT THE JWT CLAIM
-- ====================================================================================
-- plan_code IS stamped into app_metadata (section 5) so the client can pick a shell without
-- an extra query. RLS deliberately does NOT trust that claim.
--
-- Supabase access tokens here are minted with a 48-hour lifetime (services/auth-bridge). A
-- claim-reading policy would therefore keep a downgraded salon on full access for up to two
-- days after we downgrade them — and the failure is invisible, because nothing errors. So
-- the helper reads branches.plan_code directly. STABLE means the planner evaluates it once
-- per statement, not once per row, and the lookup is a primary-key hit.
--
-- The claim is a rendering hint. The table is the authority.
--
-- ====================================================================================
-- WHY RESTRICTIVE POLICIES RATHER THAN EDITING THE EXISTING ONES
-- ====================================================================================
-- The plan gate is added as one AS RESTRICTIVE policy per gated table, which Postgres ANDs
-- with whatever permissive policies already exist.
--
-- The alternative — appending `AND current_plan_code() <> 'BILLING_ONLY'` to each existing
-- SELECT policy — would mean DROPping and re-CREATEing policies whose current live bodies
-- are spread across salonos_rls.sql (which has been appended to with repeated DROP/re-CREATE
-- revisions) and migrations 002d/011/024/025. Reproducing nine of those from memory to add
-- one conjunct is how a policy quietly loses a clause. A restrictive policy adds the conjunct
-- without naming, reading, or risking any of them.
--
-- Scoped `TO authenticated` on purpose. The booking portal reads some of these tables as
-- `anon`, which has no branch claim; the gate must not apply to it. (Even if it did,
-- current_plan_code() returns FULL with no claim — but relying on that would be an accident
-- rather than a rule, and section 2's comment explains why we don't do that here.)
--
-- ====================================================================================
-- KNOWN, ACCEPTED BYPASS
-- ====================================================================================
-- SECURITY DEFINER functions bypass RLS by design, so upsert_walkin_customer() (migration
-- 018) can still create a customers row for a BILLING_ONLY branch. This is not worth
-- plugging: the Counter POS never calls it, and a row the salon can never SELECT is a row of
-- no value to them. Noted so the next person doesn't mistake it for a hole in the gate.
--
-- ====================================================================================
-- BEFORE YOU RUN THIS
-- ====================================================================================
-- Every existing branch becomes plan_code = 'FULL' (the column default), so nothing changes
-- for anyone already using the product. The gate only bites once a branch is explicitly set
-- to BILLING_ONLY.
--
-- One behaviour change to expect on a FULL → BILLING_ONLY downgrade: invoices raised while
-- the salon was on FULL keep their customer_id, but the nested `customers(...)` embed in
-- FinancePage will come back empty because the customers gate denies the read. The bill and
-- its total are unaffected; only the name beside it disappears. That is the correct outcome
-- for a salon no longer paying for customer records, but it is a visible one.
--
-- HOW TO RUN: whole file, one execution. Idempotent.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — THE COLUMN
-- ====================================================================================

DO $$ BEGIN
    CREATE TYPE public.plan_code AS ENUM ('FULL', 'BILLING_ONLY');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

ALTER TABLE public.branches
    ADD COLUMN IF NOT EXISTS plan_code public.plan_code NOT NULL DEFAULT 'FULL';

COMMENT ON COLUMN public.branches.plan_code IS
    'Billing entitlement for this branch. FULL = the whole product. BILLING_ONLY = the '
    '₹199 "Counter" plan (billing + finance + staff + AI, no customers/bookings/marketing). '
    'Set at signup via create_new_salon_v2; afterwards writable only by the service role — '
    'see the guard_branch_plan_code trigger. Overrides workflow_mode. Migration 027.';


-- ====================================================================================
-- SECTION 2 — THE AUTHORITATIVE READ
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.current_plan_code()
RETURNS public.plan_code
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
    -- SECURITY DEFINER so this can read branches even where the caller's own branch policy
    -- would not, and so it cannot recurse into another table's plan gate. It returns one
    -- enum value and nothing else, so it leaks no branch data either way.
    --
    -- No branch claim (service role, the booking portal's anon reads, a session mid-resolve
    -- before set_user_context has run) ⇒ FULL. Fail OPEN, deliberately: those callers are
    -- either already trusted or are reading tables this gate does not cover, and failing
    -- closed there would break the booking portal and every backend job to protect a ₹601
    -- price difference.
    SELECT COALESCE(
        (SELECT b.plan_code FROM public.branches b WHERE b.id = public.current_branch_id()),
        'FULL'::public.plan_code
    )
$fn$;

COMMENT ON FUNCTION public.current_plan_code() IS
    'The current session''s branch entitlement, read from branches.plan_code — NOT from the '
    'JWT claim, because access tokens live 48h and a stale claim would keep a downgraded '
    'salon on full access with no error. STABLE: one evaluation per statement. Migration 027.';

REVOKE ALL ON FUNCTION public.current_plan_code() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_plan_code() TO authenticated;


-- ====================================================================================
-- SECTION 3 — THE WRITE LOCK
-- ====================================================================================
-- UPDATE only. See the header: INSERT stays open so the signup plan chooser works.

CREATE OR REPLACE FUNCTION public.guard_branch_plan_code()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN
    IF NEW.plan_code IS DISTINCT FROM OLD.plan_code
       -- The service role carries no app_metadata, so every claim helper returns NULL. That
       -- is how "is this a trusted backend caller?" is asked elsewhere in this schema
       -- (migrations 012, 016, 017 all use exactly this test).
       AND public.current_role_name() IS NOT NULL
    THEN
        RAISE EXCEPTION
            'ACCESS DENIED: plan_code cannot be changed from the app. It is a billing '
            'entitlement, not a setting. Use scripts/set_plan.mjs (service role).'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN NEW;
END;
$fn$;

COMMENT ON FUNCTION public.guard_branch_plan_code() IS
    'Blocks client-side changes to branches.plan_code. Fires on UPDATE only — INSERT is '
    'left open so create_new_salon_v2 can set the plan at signup. Migration 027.';

DROP TRIGGER IF EXISTS guard_plan_code ON public.branches;
CREATE TRIGGER guard_plan_code
    BEFORE UPDATE ON public.branches
    FOR EACH ROW
    EXECUTE FUNCTION public.guard_branch_plan_code();


-- ====================================================================================
-- SECTION 4 — THE GATE
-- ====================================================================================
-- One restrictive policy per table representing a feature Counter does not include.
-- ANDed with every existing permissive policy; none of them are touched.
--
-- Deliberately NOT gated, because Counter includes them:
--   invoices, invoice_line_items, invoice_payments   the bill
--   catalog_items                                    services & prices
--   memberships, staff_branch_assignments, users     staff
--   branches, organizations                          the workspace itself
--   invoice_edit_requests, app_notifications         corrections & alerts
--   attendance_logs, staff_salary_rules              staff & pay (028)

DO $$
DECLARE
    t TEXT;
    v_rls BOOLEAN;
    gated CONSTANT TEXT[] := ARRAY[
        -- customer records
        'customers',
        'customer_notes',
        -- bookings
        'appointments',
        -- marketing. offer_services and campaign_delivery_logs are children of the two
        -- campaign tables; gating the parents and leaving the children readable would be
        -- an inconsistency someone would eventually read data through.
        'active_campaigns',
        'campaign_offers',
        'offer_services',
        'campaign_delivery_logs',
        -- WhatsApp
        'whatsapp_conversations',
        'whatsapp_messages'
    ];
BEGIN
    FOREACH t IN ARRAY gated LOOP
        IF NOT EXISTS (
            SELECT 1 FROM information_schema.tables
             WHERE table_schema = 'public' AND table_name = t
        ) THEN
            -- whatsapp_* and the campaign tables arrive in separate schema files that may
            -- not have been applied on every environment. Skipping is correct; silently
            -- skipping is not, hence the notice.
            RAISE NOTICE 'Migration 027: skipping %.% — table not present', 'public', t;
            CONTINUE;
        END IF;

        -- Deliberately CHECKED, not enabled.
        --
        -- Turning RLS on for a table in a live database is a far bigger act than adding one
        -- policy to it: every existing policy on that table stops being decorative at the same
        -- instant, and any gap in them becomes an outage. That must never be a side effect of a
        -- billing-plan migration.
        --
        -- Refusing rather than skipping, because the failure is silent in the dangerous
        -- direction: a RESTRICTIVE policy on a table with RLS OFF is not enforced at all, so a
        -- skip here would leave the gate looking applied while a Counter salon reads customers.
        SELECT c.relrowsecurity INTO v_rls
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = t;

        IF NOT COALESCE(v_rls, FALSE) THEN
            RAISE EXCEPTION
                'REFUSING: row level security is OFF on public.%. A restrictive policy there '
                'would not be enforced, so the plan gate would silently leak. Enable RLS on that '
                'table in its own migration (after checking its policies actually cover every '
                'live code path), then re-run this one.', t;
        END IF;

        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'Plan_Gate_Billing_Only', t);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR ALL TO authenticated '
            'USING (public.current_plan_code() <> ''BILLING_ONLY'') '
            'WITH CHECK (public.current_plan_code() <> ''BILLING_ONLY'')',
            'Plan_Gate_Billing_Only', t
        );
        RAISE NOTICE 'Migration 027: plan gate applied to public.%', t;
    END LOOP;
END $$;


-- ====================================================================================
-- SECTION 5 — STAMP THE CLAIM
-- ====================================================================================
-- Both context-setting functions gain plan_code. This is the rendering hint the client uses
-- to pick a shell; it is NOT what RLS trusts (see section 2).

-- ── set_user_context: unchanged except v_plan / the branch SELECT / the claim object ──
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
    v_plan public.plan_code := 'FULL';          -- migration 027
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
        SELECT salon_type, workflow_mode, enable_wallets, enable_whatsapp, plan_code
        INTO v_salon_type, v_workflow, v_wallets, v_whatsapp, v_plan
        FROM public.branches
        WHERE id = target_branch_id;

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
    END IF;

    -- 4. Update the JWT App Metadata safely using the loaded configurations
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
            'enable_whatsapp', v_whatsapp,
            'plan_code', v_plan
        )
    WHERE id = auth.uid();

    RETURN true;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;


-- ── create_new_salon_v2: accepts plan_code per branch, stamps the first branch's ──────
-- Only the DECLARE block, the jsonb_to_recordset column list, the branches INSERT and the
-- claim object differ from migration 004. Reproduced whole because CREATE OR REPLACE
-- requires it.
CREATE OR REPLACE FUNCTION public.create_new_salon_v2(
    p_salon_name TEXT,
    p_branches JSONB -- e.g. [{"name": "Main Branch", "salon_type": "UNISEX", "workflow_mode": "BILLING_FIRST", "plan_code": "BILLING_ONLY", "enable_wallets": false, "services": [{"name": "Haircut", "price": 200, "duration": 30}]}]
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
  v_first_plan public.plan_code;              -- migration 027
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
    plan_code public.plan_code,
    enable_wallets BOOLEAN,
    services JSONB
  ) LOOP
    -- This INSERT is the ONLY place plan_code is client-settable. The guard_plan_code
    -- trigger fires on UPDATE only, so from here on it is service-role territory.
    INSERT INTO public.branches (org_id, name, salon_type, workflow_mode, plan_code, enable_wallets, enable_whatsapp)
    VALUES (
      new_org_id,
      branch_record.name,
      COALESCE(branch_record.salon_type, 'UNISEX'),
      COALESCE(branch_record.workflow_mode, 'BILLING_FIRST'),
      COALESCE(branch_record.plan_code, 'FULL'),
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
      v_first_plan := COALESCE(branch_record.plan_code, 'FULL');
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
          'enable_whatsapp', false,
          'plan_code', v_first_plan
      )
  WHERE id = auth.uid();

  RETURN jsonb_build_object(
      'success', true,
      'org_id', new_org_id,
      'branches', v_branches_out
  );
END;
$$;

-- create_new_salon() (v1, legacy single-branch) is deliberately NOT touched. It does not
-- accept a plan and its branch INSERT picks up the 'FULL' column default, which is the
-- correct outcome for a caller that predates plans.


-- ====================================================================================
-- SECTION 6 — NOT APPLIED: THE UNSCOPED PUBLIC CATALOG READ
-- ====================================================================================
-- salonos_rls.sql:761-769 creates this policy TWICE, with no org predicate:
--
--     CREATE POLICY "Allow public read for active catalog items"
--     ON public.catalog_items FOR SELECT
--     USING (is_active = true AND type = 'SERVICE');
--
-- If that is live, every salon's service names and prices are readable by any anon session —
-- a competitor can read your whole price list. It is a real finding and it should be fixed.
--
-- It is NOT fixed here, on purpose. Two things are unknown and both change the fix:
--
--   1. Whether the policy is even live. docs/structre.md's introspection dump lists only
--      "Strict Org Isolation via JWT" on catalog_items — but that dump predates migration
--      024, so its silence proves nothing either way.
--   2. Whether booking-portal reads catalog_items directly as anon, or only through
--      get_public_services() (009:131-151), which is SECURITY DEFINER and would not need
--      this policy at all.
--
-- The naive fix — adding `org_id = public.current_org_id()` — is definitely WRONG: anon has
-- no org claim, so it would evaluate NULL and silently return zero services to the public
-- booking portal. Bundling that into a plan-gate migration would take down bookings for
-- every salon to fix an unrelated leak.
--
-- RUN THIS FIRST to find out what you are actually dealing with:
--
--     SELECT policyname, cmd, roles, qual
--       FROM pg_policies
--      WHERE schemaname = 'public' AND tablename = 'catalog_items';
--
--     SELECT prosecdef AS is_security_definer
--       FROM pg_proc WHERE proname = 'get_public_services';
--
-- If the policy is live AND get_public_services is SECURITY DEFINER, the fix is to drop the
-- policy outright. If the portal does read the table directly, the policy needs scoping to
-- branches the salon has actually published, which is its own migration.
-- ====================================================================================


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1. The column exists and every existing branch is untouched:
--
--      SELECT plan_code, count(*) FROM public.branches GROUP BY 1;
--      -- expect: FULL = all of them, BILLING_ONLY = 0
--
-- 2. THE IMPORTANT ONE — the write lock. As a signed-in OWNER session:
--
--      UPDATE public.branches SET plan_code = 'FULL' WHERE id = '<your branch>';
--      -- expect: ACCESS DENIED: plan_code cannot be changed from the app.
--
--      UPDATE public.branches SET workflow_mode = 'CUSTOMER_FIRST' WHERE id = '<your branch>';
--      -- expect: SUCCESS. The trigger must not block unrelated branch edits — if this
--      -- fails, BillingStyleScreen is broken for every salon.
--
--    Then as service role (Supabase SQL editor is service role by default):
--
--      UPDATE public.branches SET plan_code = 'BILLING_ONLY' WHERE id = '<test branch>';
--      -- expect: SUCCESS
--
-- 3. INSERT is still open — signup depends on it. As service role:
--
--      INSERT INTO public.branches (org_id, name, plan_code)
--      VALUES ('<org>', 'zz-throwaway', 'BILLING_ONLY');
--      DELETE FROM public.branches WHERE name = 'zz-throwaway';
--      -- expect: both succeed
--
-- 4. The gate bites. Set a test branch to BILLING_ONLY, sign out, sign IN again (the claim
--    is only re-stamped by set_user_context), then as that authenticated session:
--
--      SELECT count(*) FROM public.customers;      -- expect 0
--      SELECT count(*) FROM public.appointments;   -- expect 0
--      SELECT count(*) FROM public.invoices;       -- expect the real count, NOT 0
--      SELECT count(*) FROM public.catalog_items;  -- expect the real count, NOT 0
--
--    Note it bites WITHOUT the re-login too, because RLS reads the table not the claim —
--    that is the point of section 2. The re-login is only needed for the client to render
--    the Counter shell.
--
-- 5. Nine policies were created (fewer if some tables are absent — check the NOTICEs):
--
--      SELECT tablename, permissive FROM pg_policies
--       WHERE policyname = 'Plan_Gate_Billing_Only' ORDER BY tablename;
--      -- every row must show permissive = 'RESTRICTIVE'. A PERMISSIVE row here would mean
--      -- the gate GRANTS access instead of removing it — the exact opposite of intent.
--
-- 6. The claim is stamped:
--
--      SELECT raw_app_meta_data -> 'plan_code' FROM auth.users WHERE id = auth.uid();
--
-- 7. A FULL branch is entirely unaffected — open the app as a normal salon and confirm
--    Customers, Bookings and WhatsApp all still load.
-- ====================================================================================
