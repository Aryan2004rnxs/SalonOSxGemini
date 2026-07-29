-- ====================================================================================
-- MIGRATION 002d — RLS & AUTHORIZATION HARDENING
-- ====================================================================================
-- Closes the privilege gap flagged in 002b and sweeps the same class of issue across
-- every SECURITY DEFINER function created in 001, 002a, and 002b.
--
-- HOW TO RUN: whole file, one execution. Idempotent. No table locks needed — this file
-- only replaces function bodies and adjusts grants.
--
-- ====================================================================================
-- THE PROBLEM
-- ====================================================================================
-- SECURITY DEFINER means a function executes with its OWNER's privileges, and its body
-- is NOT filtered by RLS policies. That is required for the public portal (an anonymous
-- customer must read availability without holding any table grant), but it means every
-- such function is its own security boundary and must authorize its callers itself.
--
-- Audit result before this migration — 9 SECURITY DEFINER functions, 0 internal checks:
--
--   create_branch_closure      ⚠️ any authenticated user, ANY branch, ANY org
--   cancel_branch_closure      ⚠️ any authenticated user, ANY closure
--   set_bookings_pause         ⚠️ any authenticated user, ANY branch
--   create_booking             ✅ intended for anon (public portal) — leave open
--   get_branch_availability    ✅ intended for anon — but must not leak PII
--   get_public_salon_by_slug   ✅ intended for anon — published data only
--   get_public_services        ✅ intended for anon — price list is public
--   get_public_salon_extras    ✅ intended for anon — published data only
--   notify_new_appointment     ✅ trigger, not directly callable
--
-- Concretely, before this file a STAFF member at Salon A could run
--   SELECT create_branch_closure('<salon-B-branch>', 'PERMANENT', CURRENT_DATE);
-- and mark a competitor's salon permanently closed. RLS on branch_closures did not stop
-- it, because SECURITY DEFINER bypasses RLS.
--
-- ====================================================================================
-- THE FIX
-- ====================================================================================
--   1. A reusable authorization helper: require_branch_role().
--   2. Every write-path SECURITY DEFINER function calls it first.
--   3. search_path pinned on all of them (prevents search_path hijacking).
--   4. Read-path public functions audited to confirm they expose no PII and no
--      unpublished data.
--   5. Grants tightened: EXECUTE revoked from PUBLIC, granted per intended role.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — AUTHORIZATION HELPERS
-- ====================================================================================

-- Current caller's claims, read once. STABLE so the planner can cache within a query.
CREATE OR REPLACE FUNCTION public.current_org_id()
RETURNS UUID AS $$
    SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'org_id', '')::uuid;
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION public.current_branch_id()
RETURNS UUID AS $$
    SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'branch_id', '')::uuid;
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION public.current_role_name()
RETURNS TEXT AS $$
    SELECT auth.jwt() -> 'app_metadata' ->> 'role';
$$ LANGUAGE sql STABLE;

-- Central authorization gate for branch-scoped writes.
--
--   • Raises on failure (never returns false) so a caller cannot ignore the result.
--   • OWNER is authorized anywhere within their own org.
--   • MANAGER/STAFF only for the branch in their JWT.
--   • The service role has no JWT claims; it is detected and allowed through, because
--     server-side Next.js Route Handlers legitimately act without a user.
CREATE OR REPLACE FUNCTION public.require_branch_role(
    p_branch_id UUID,
    p_allowed_roles TEXT[] DEFAULT ARRAY['OWNER','MANAGER']
)
RETURNS UUID                      -- returns the branch's org_id, for convenience
AS $$
DECLARE
    v_org_id UUID;
    v_caller_org UUID := public.current_org_id();
    v_caller_branch UUID := public.current_branch_id();
    v_caller_role TEXT := public.current_role_name();
BEGIN
    SELECT org_id INTO v_org_id FROM public.branches WHERE id = p_branch_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'branch % not found', p_branch_id USING ERRCODE = 'no_data_found';
    END IF;

    -- Service role / trusted server context: no JWT claims present at all.
    IF v_caller_org IS NULL AND v_caller_role IS NULL THEN
        RETURN v_org_id;
    END IF;

    IF v_caller_org IS DISTINCT FROM v_org_id THEN
        RAISE EXCEPTION 'not authorized: branch belongs to a different organization'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_caller_role IS NULL OR NOT (v_caller_role = ANY (p_allowed_roles)) THEN
        RAISE EXCEPTION 'not authorized: role % may not perform this action (allowed: %)',
            COALESCE(v_caller_role, 'none'), array_to_string(p_allowed_roles, ', ')
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Non-owners are confined to their own branch.
    IF v_caller_role <> 'OWNER' AND v_caller_branch IS DISTINCT FROM p_branch_id THEN
        RAISE EXCEPTION 'not authorized: role % is scoped to its own branch', v_caller_role
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN v_org_id;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

COMMENT ON FUNCTION public.require_branch_role(UUID, TEXT[]) IS
    'Authorization gate for branch-scoped writes. RAISES on denial. Returns the org_id. '
    'Allows the service role (no JWT claims) through for trusted server contexts.';


-- ====================================================================================
-- SECTION 2 — HARDEN 002b's WRITE FUNCTIONS
-- ====================================================================================
-- Bodies are otherwise unchanged from 002b; the additions are the require_branch_role()
-- call and deriving org_id from its return value instead of a second lookup.

CREATE OR REPLACE FUNCTION public.create_branch_closure(
    p_branch_id UUID,
    p_closure_type TEXT,
    p_starts_on DATE,
    p_ends_on DATE DEFAULT NULL,
    p_reason TEXT DEFAULT NULL,
    p_public_message TEXT DEFAULT NULL,
    p_push_to_google BOOLEAN DEFAULT TRUE
)
RETURNS UUID AS $$
DECLARE
    v_org_id UUID;
    v_closure_id UUID;
    v_prev_status TEXT;
    v_new_status TEXT;
    v_today DATE;
    v_actor UUID := auth.uid();
    v_actor_role TEXT := public.current_role_name();
BEGIN
    -- 🔒 AUTHORIZE FIRST. Raises if the caller may not write to this branch.
    v_org_id := public.require_branch_role(p_branch_id, ARRAY['OWNER','MANAGER']);

    -- Validate the type here too: a bad value would otherwise fail on the CHECK
    -- constraint with a much less helpful message.
    IF p_closure_type NOT IN ('TEMPORARY','PERMANENT','HOLIDAY','MAINTENANCE') THEN
        RAISE EXCEPTION 'invalid closure_type "%"', p_closure_type;
    END IF;
    IF p_ends_on IS NOT NULL AND p_ends_on < p_starts_on THEN
        RAISE EXCEPTION 'ends_on (%) is before starts_on (%)', p_ends_on, p_starts_on;
    END IF;
    -- Only an OWNER may declare a salon permanently closed.
    IF p_closure_type = 'PERMANENT' AND COALESCE(v_actor_role, '') NOT IN ('OWNER', '') THEN
        RAISE EXCEPTION 'only an OWNER may create a PERMANENT closure'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_today := (NOW() AT TIME ZONE 'Asia/Kolkata')::date;

    SELECT google_business_status INTO v_prev_status
      FROM public.salon_profiles WHERE branch_id = p_branch_id;

    INSERT INTO public.branch_closures (
        branch_id, org_id, closure_type, starts_on, ends_on,
        reason, public_message, push_to_google, created_by
    ) VALUES (
        p_branch_id, v_org_id, p_closure_type, p_starts_on, p_ends_on,
        p_reason, p_public_message, p_push_to_google, v_actor
    )
    RETURNING id INTO v_closure_id;

    v_new_status := CASE WHEN p_closure_type = 'PERMANENT'
                         THEN 'CLOSED_PERMANENTLY' ELSE 'CLOSED_TEMPORARILY' END;

    IF p_starts_on <= v_today AND (p_ends_on IS NULL OR p_ends_on >= v_today) THEN
        UPDATE public.salon_profiles
           SET google_business_status = v_new_status WHERE branch_id = p_branch_id;
    ELSE
        v_new_status := v_prev_status;
    END IF;

    INSERT INTO public.branch_status_audit (
        branch_id, org_id, action, previous_state, new_state, reason,
        changed_by, changed_by_role, source, google_push_status
    ) VALUES (
        p_branch_id, v_org_id, 'CLOSURE_CREATED',
        jsonb_build_object('google_business_status', v_prev_status),
        jsonb_build_object('google_business_status', v_new_status,
                           'closure_id', v_closure_id,
                           'closure_type', p_closure_type,
                           'starts_on', p_starts_on, 'ends_on', p_ends_on),
        p_reason, v_actor, v_actor_role, 'APP',
        CASE WHEN p_push_to_google THEN 'PENDING' ELSE 'SKIPPED' END
    );

    RETURN v_closure_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;


CREATE OR REPLACE FUNCTION public.cancel_branch_closure(
    p_closure_id UUID,
    p_reason TEXT DEFAULT NULL
)
RETURNS VOID AS $$
DECLARE
    v_closure RECORD;
    v_still_closed BOOLEAN;
    v_new_status TEXT;
    v_today DATE;
    v_actor UUID := auth.uid();
    v_actor_role TEXT := public.current_role_name();
BEGIN
    SELECT * INTO v_closure FROM public.branch_closures WHERE id = p_closure_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'closure % not found', p_closure_id USING ERRCODE = 'no_data_found';
    END IF;

    -- 🔒 AUTHORIZE against the closure's own branch.
    PERFORM public.require_branch_role(v_closure.branch_id, ARRAY['OWNER','MANAGER']);

    v_today := (NOW() AT TIME ZONE 'Asia/Kolkata')::date;

    UPDATE public.branch_closures
       SET is_active = FALSE, updated_at = NOW() WHERE id = p_closure_id;

    v_still_closed := public.is_branch_closed_on(v_closure.branch_id, v_today);
    v_new_status := CASE WHEN v_still_closed THEN 'CLOSED_TEMPORARILY' ELSE 'OPERATIONAL' END;

    UPDATE public.salon_profiles
       SET google_business_status = v_new_status WHERE branch_id = v_closure.branch_id;

    INSERT INTO public.branch_status_audit (
        branch_id, org_id, action, previous_state, new_state, reason,
        changed_by, changed_by_role, source, google_push_status
    ) VALUES (
        v_closure.branch_id, v_closure.org_id, 'CLOSURE_CANCELLED',
        jsonb_build_object('closure_id', p_closure_id, 'was_active', TRUE),
        jsonb_build_object('google_business_status', v_new_status),
        p_reason, v_actor, v_actor_role, 'APP',
        CASE WHEN v_closure.push_to_google THEN 'PENDING' ELSE 'SKIPPED' END
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;


CREATE OR REPLACE FUNCTION public.set_bookings_pause(
    p_branch_id UUID,
    p_paused_until TIMESTAMPTZ,
    p_reason TEXT DEFAULT NULL
)
RETURNS VOID AS $$
DECLARE
    v_org_id UUID;
    v_prev TIMESTAMPTZ;
    v_actor UUID := auth.uid();
    v_actor_role TEXT := public.current_role_name();
BEGIN
    -- 🔒 AUTHORIZE. Pausing bookings is an operational call, so MANAGER is allowed.
    v_org_id := public.require_branch_role(p_branch_id, ARRAY['OWNER','MANAGER']);

    -- Guard against a typo pausing bookings for years.
    IF p_paused_until IS NOT NULL AND p_paused_until > NOW() + INTERVAL '90 days' THEN
        RAISE EXCEPTION 'pause may not exceed 90 days; use a PERMANENT closure instead';
    END IF;

    SELECT bookings_paused_until INTO v_prev
      FROM public.branch_booking_settings WHERE branch_id = p_branch_id;

    UPDATE public.branch_booking_settings
       SET bookings_paused_until = p_paused_until,
           pause_reason = p_reason,
           updated_at = NOW()
     WHERE branch_id = p_branch_id;

    INSERT INTO public.branch_status_audit (
        branch_id, org_id, action, previous_state, new_state, reason,
        changed_by, changed_by_role, source, google_push_status
    ) VALUES (
        p_branch_id, v_org_id,
        CASE WHEN p_paused_until IS NULL THEN 'BOOKINGS_RESUMED' ELSE 'BOOKINGS_PAUSED' END,
        jsonb_build_object('bookings_paused_until', v_prev),
        jsonb_build_object('bookings_paused_until', p_paused_until),
        p_reason, v_actor, v_actor_role, 'APP', 'SKIPPED'
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;


-- ====================================================================================
-- SECTION 3 — HARDEN 002a's SLUG FUNCTION
-- ====================================================================================
-- regenerate_branch_slug() rewrites a public URL. Owner-only.

CREATE OR REPLACE FUNCTION public.regenerate_branch_slug(
    p_branch_id UUID,
    p_force BOOLEAN DEFAULT FALSE
)
RETURNS TEXT AS $$
DECLARE
    v_org_id UUID;
    v_published TEXT;
    v_current_slug TEXT;
    v_result RECORD;
BEGIN
    -- 🔒 OWNER only: a slug is a public identity, not a per-branch operational setting.
    v_org_id := public.require_branch_role(p_branch_id, ARRAY['OWNER']);

    SELECT b.slug, COALESCE(sp.is_published, 'DRAFT')
      INTO v_current_slug, v_published
      FROM public.branches b
      LEFT JOIN public.salon_profiles sp ON sp.branch_id = b.id
     WHERE b.id = p_branch_id;

    IF v_published = 'PUBLISHED' AND NOT p_force THEN
        RAISE NOTICE 'Branch % is PUBLISHED; slug kept as "%".', p_branch_id, v_current_slug;
        RETURN v_current_slug;
    END IF;

    -- Delegate to the 002c resolver so org and branch slugs stay mutually consistent.
    FOR v_result IN SELECT * FROM public.resolve_org_slugs(v_org_id, p_force) LOOP
        IF v_result.entity = 'branch' AND v_result.entity_id = p_branch_id THEN
            RETURN v_result.new_slug;
        END IF;
    END LOOP;

    RETURN (SELECT slug FROM public.branches WHERE id = p_branch_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;


-- ====================================================================================
-- SECTION 4 — PIN search_path ON EVERY SECURITY DEFINER FUNCTION
-- ====================================================================================
-- A SECURITY DEFINER function without a pinned search_path is vulnerable to hijacking:
-- a caller who can create objects in a schema earlier in their search_path could shadow
-- a table or operator the function references, and it would execute as the owner.
--
-- 001/002a/002b already set this on most functions. This sweep catches any that were
-- missed and is a no-op where it is already correct.

DO $$
DECLARE
    fn RECORD;
    fixed INT := 0;
BEGIN
    FOR fn IN
        SELECT p.oid::regprocedure AS sig, p.proname
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.prosecdef                      -- SECURITY DEFINER only
           AND (p.proconfig IS NULL
                OR NOT EXISTS (
                    SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'
                ))
    LOOP
        EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', fn.sig);
        fixed := fixed + 1;
        RAISE NOTICE 'pinned search_path on %', fn.proname;
    END LOOP;

    IF fixed = 0 THEN
        RAISE NOTICE 'all SECURITY DEFINER functions already pin search_path';
    ELSE
        RAISE NOTICE 'pinned search_path on % function(s)', fixed;
    END IF;
END $$;


-- ====================================================================================
-- SECTION 5 — GRANT HYGIENE
-- ====================================================================================
-- Postgres grants EXECUTE on new functions to PUBLIC by default, which is far too broad
-- for SECURITY DEFINER code. Revoke from PUBLIC, then grant per intended audience.

-- ------------------------------------------------------------------------------------
-- 5a. Staff-only write paths. Authorization is now enforced INSIDE each function, so a
--     grant to `authenticated` is safe: a STAFF member can call it but will be rejected.
-- ------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.create_branch_closure(UUID, TEXT, DATE, DATE, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.cancel_branch_closure(UUID, TEXT)                                  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_bookings_pause(UUID, TIMESTAMPTZ, TEXT)                        FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.regenerate_branch_slug(UUID, BOOLEAN)                              FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.create_branch_closure(UUID, TEXT, DATE, DATE, TEXT, TEXT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_branch_closure(UUID, TEXT)                                  TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_bookings_pause(UUID, TIMESTAMPTZ, TEXT)                        TO authenticated;
GRANT EXECUTE ON FUNCTION public.regenerate_branch_slug(UUID, BOOLEAN)                              TO authenticated;

-- ------------------------------------------------------------------------------------
-- 5b. Authorization helpers — callable by authenticated code, never by anon.
-- ------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.require_branch_role(UUID, TEXT[]) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.current_org_id()                  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.current_branch_id()               FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.current_role_name()               FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.require_branch_role(UUID, TEXT[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.current_org_id()                  TO authenticated;
GRANT EXECUTE ON FUNCTION public.current_branch_id()               TO authenticated;
GRANT EXECUTE ON FUNCTION public.current_role_name()               TO authenticated;

-- ------------------------------------------------------------------------------------
-- 5c. Slug machinery — internal. Not callable by clients at all; the resolver rewrites
--     public URLs and must only run via regenerate_branch_slug() or a migration.
-- ------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.resolve_org_slugs(UUID, BOOLEAN)                        FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.build_brandable_slug(TEXT, TEXT[], UUID, UUID, UUID)     FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.slug_is_available(TEXT, UUID, UUID, UUID)                FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.generate_unique_slug(TEXT, UUID, UUID)                   FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------------------------------
-- 5d. Public read paths — genuinely for the portal. Kept executable by the service role
--     (which bypasses grants anyway) and by authenticated for staff preview.
--     anon is denied because the Next.js server, not the browser, makes these calls.
-- ------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.get_public_salon_by_slug(TEXT)            FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_public_services(UUID)                 FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_public_salon_extras(UUID)             FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_branch_availability(UUID, DATE, INTEGER) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_branch_closed_on(UUID, DATE)           FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_active_closure(UUID, DATE)            FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.get_public_salon_by_slug(TEXT)            TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_services(UUID)                 TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_salon_extras(UUID)             TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_branch_availability(UUID, DATE, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_branch_closed_on(UUID, DATE)           TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_closure(UUID, DATE)            TO authenticated;

-- ------------------------------------------------------------------------------------
-- 5e. create_booking — the one write path a customer triggers. Called by the Next.js
--     server with the service role, which bypasses grants, so anon needs nothing.
--     Revoking from anon means a stolen anon key cannot spam bookings directly.
-- ------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.create_booking(UUID, DATE, TIME, TEXT, TEXT, JSONB, TEXT, booking_source, BOOLEAN)
    FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------------------------------
-- 5f. Google cache helpers — service role / worker only.
-- ------------------------------------------------------------------------------------
DO $$ BEGIN
    REVOKE ALL ON FUNCTION public.mark_google_data_fresh(UUID)    FROM PUBLIC, anon, authenticated;
    REVOKE ALL ON FUNCTION public.expire_stale_google_data()      FROM PUBLIC, anon, authenticated;
    REVOKE ALL ON FUNCTION public.is_google_data_stale(UUID)      FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.is_google_data_stale(UUID)   TO authenticated;
EXCEPTION WHEN undefined_function THEN
    RAISE NOTICE 'Google cache helpers not found (002a not applied?); skipping';
END $$;

-- ------------------------------------------------------------------------------------
-- 5g. Default for FUTURE functions in this schema: no automatic PUBLIC execute.
-- ------------------------------------------------------------------------------------
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;


-- ====================================================================================
-- SECTION 6 — TABLE-LEVEL RLS SWEEP
-- ====================================================================================
-- Confirms RLS is enabled on every table holding tenant data, and that anon holds no
-- table privileges anywhere. Reports rather than silently fixing, except for RLS
-- enablement which is safe to force.

DO $$
DECLARE
    t TEXT;
    tenant_tables TEXT[] := ARRAY[
        'organizations','branches','memberships','staff_branch_assignments',
        'catalog_items','customers','customer_notes','invoices','invoice_line_items',
        'invoice_payments','attendance_logs','pending_staff_invites','app_notifications',
        'invoice_edit_requests','campaign_delivery_logs','active_campaigns',
        'campaign_offers','offer_services','appointments','salon_profiles',
        'branch_booking_settings','branch_operating_hours','branch_hour_overrides',
        'booking_otp_verifications','branch_closures','branch_status_audit'
    ];
    missing_rls TEXT[] := ARRAY[]::TEXT[];
BEGIN
    FOREACH t IN ARRAY tenant_tables LOOP
        IF EXISTS (SELECT 1 FROM information_schema.tables
                    WHERE table_schema='public' AND table_name=t)
           AND NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                    WHERE n.nspname='public' AND c.relname=t AND c.relrowsecurity) THEN
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
            missing_rls := array_append(missing_rls, t);
        END IF;
    END LOOP;

    IF array_length(missing_rls, 1) > 0 THEN
        RAISE WARNING 'RLS was DISABLED and has been enabled on: %',
            array_to_string(missing_rls, ', ');
        RAISE WARNING 'Verify each has appropriate policies, or it is now fully denied.';
    ELSE
        RAISE NOTICE 'RLS already enabled on all tenant tables';
    END IF;
END $$;

-- Strip every table privilege from anon. The public portal reaches Supabase through the
-- Next.js server with the service role; the browser never holds a Supabase key.
DO $$
DECLARE t RECORD;
BEGIN
    FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
        EXECUTE format('REVOKE ALL ON public.%I FROM anon', t.tablename);
    END LOOP;
    RAISE NOTICE 'revoked all table privileges from anon across schema public';
END $$;

-- And for anything created later.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1) 🔒 THE KEY TEST — cross-tenant write must now be denied.
--    Run as an authenticated STAFF/MANAGER user (not the SQL editor, which is superuser
--    and bypasses everything). From the app console, or via a Supabase client with a
--    real user JWT:
--
--      select create_branch_closure('<a-branch-in-ANOTHER-org>', 'PERMANENT', current_date);
--
--    EXPECTED: ERROR "not authorized: branch belongs to a different organization"
--    BEFORE this migration: it would have succeeded.
--
-- 2) Every SECURITY DEFINER function pins search_path — expect 0 rows:
--    SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
--     WHERE n.nspname='public' AND p.prosecdef
--       AND (p.proconfig IS NULL OR NOT EXISTS (
--             SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'));
--
-- 3) anon holds no table privileges — expect 0 rows:
--    SELECT table_name, privilege_type FROM information_schema.role_table_grants
--     WHERE grantee='anon' AND table_schema='public';
--
-- 4) anon cannot execute the write RPCs — expect 0 rows:
--    SELECT routine_name FROM information_schema.role_routine_grants
--     WHERE grantee='anon' AND routine_schema='public'
--       AND routine_name IN ('create_branch_closure','cancel_branch_closure',
--                            'set_bookings_pause','create_booking','regenerate_branch_slug');
--
-- 5) RLS enabled on all tenant tables — expect 0 rows:
--    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
--     WHERE n.nspname='public' AND c.relkind='r' AND NOT c.relrowsecurity
--       AND c.relname IN ('appointments','salon_profiles','branch_closures',
--                         'branch_status_audit','branch_booking_settings');
--
-- 6) Full policy inventory for your review:
--    SELECT tablename, policyname, cmd, roles, qual, with_check
--      FROM pg_policies WHERE schemaname='public'
--     ORDER BY tablename, cmd, policyname;
--
-- 7) Positive control — an OWNER can still do the thing. As an owner JWT:
--      select create_branch_closure('<own-branch>', 'MAINTENANCE', current_date, current_date+1,
--                                   'test', 'Back tomorrow', false);
--      select cancel_branch_closure('<returned-id>', 'test cleanup');
--    Both should succeed, and both should appear in branch_status_audit.
