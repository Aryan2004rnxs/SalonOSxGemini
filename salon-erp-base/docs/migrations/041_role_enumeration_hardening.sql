-- ====================================================================================
-- MIGRATION 041 — ROLE ENUMERATION HARDENING (and one search_path pin)
-- ====================================================================================
-- WHAT THIS IS
-- ====================================================================================
-- Two one-line changes that convert a POSITIVE role enumeration into an ELSE-shaped one,
-- plus a search_path pin that has been missing since set_user_context was written.
--
-- It names no new role and grants nothing. Applied on its own it changes no behaviour
-- whatsoever for OWNER, MANAGER, STAFF or APPRENTICE — every one of those four is still
-- treated exactly as before. What it changes is what happens to the FIFTH role, and it
-- must land BEFORE that role exists.
--
-- ====================================================================================
-- THE BUG CLASS, AND WHY THE SPELLING IS THE WHOLE PROBLEM
-- ====================================================================================
-- `public.user_role` currently has four values. Two places in this schema decide branch
-- authorization by listing three of them:
--
--     IF v_role IN ('MANAGER', 'STAFF', 'APPRENTICE') THEN
--         <check staff_branch_assignments>
--     END IF;
--
-- Read that as a security control and it says "everyone except an owner must be assigned
-- to the branch they stand at". Read it as CODE and it says "if the role is one of these
-- three literals, check; otherwise, don't". Those are the same sentence today and
-- different sentences the moment a value is added to the enum.
--
-- So `ALTER TYPE user_role ADD VALUE 'X'` — a statement that touches no function, no
-- policy and no table — silently grants X the ability to stamp ANY branch of the org into
-- its own JWT via set_user_context, because the check that would have stopped it is
-- wrapped in an IF that does not mention it. Adding an enum value becomes a privilege
-- escalation, in the exact function that exists to be the branch authorization boundary.
--
-- verify_and_accept_invite has the same shape and compounds it: it creates the
-- staff_branch_assignments row only for those three literals, so a fifth role would get a
-- membership and NO assignment — leaving nothing for the check to find even after the
-- check is fixed. The two have to be repaired together or neither is repaired.
--
-- ====================================================================================
-- THE FIX
-- ====================================================================================
--     IF v_role <> 'OWNER' THEN   ...instead of...   IF v_role IN (<three literals>) THEN
--
-- Identical for the four roles that exist. For every role that will ever be added, it
-- fails CLOSED: a new role must be assigned to a branch to stand at it, and gets its
-- assignment row on invite, without anybody remembering to come back here.
--
-- This is the same shape switch_org_context (migration 037) already uses:
--
--     IF v_role = 'OWNER' THEN <any active branch> ELSE <assigned branches only> END IF;
--
-- One rule, two spellings, opposite failure modes. 037's version was already correct;
-- these two were not. After this file, all three agree.
--
-- ====================================================================================
-- ⚠️  A NOTE ON THESE TWO COMMENTS — DO NOT "RESTORE" THE OLD SPELLING
-- ====================================================================================
-- Both in-place comments below say what the test *used to be* in prose, and neither quotes
-- it. That reads like sloppiness and is not: `pg_get_functiondef()` returns a function's
-- COMMENTS along with its code, and Section 3 proves the old spelling is gone by searching
-- that text for it. A comment reproducing the literal is indistinguishable from the literal
-- to that search.
--
-- The first version of this file did quote it, and this migration failed its own
-- verification with "set_user_context still enumerates the non-owner roles positively" on a
-- database where the fix had in fact just been applied correctly. Migration 042's DANGER
-- check reads the same body the same way, so it would have refused to add the enum value
-- too — the two files would have deadlocked each other.
--
-- The assertion is the safety property and is worth more than the convenience of a verbatim
-- comment. If you want to see the exact code that was replaced, it is in
-- db-snapshot/03b-function-bodies.sql at the revision named below, and in this file's own
-- git history.
--
-- ====================================================================================
-- WHY set_user_context ALSO GETS A search_path
-- ====================================================================================
-- It is SECURITY DEFINER and pins no search_path, which migration 002d Section 4 swept the
-- schema for and fixed everywhere it then existed. This function was evidently replaced
-- afterwards (027 Section 5 rewrote it) and lost the pin. An unpinned SECURITY DEFINER
-- function can be hijacked by shadowing a referenced object in an earlier schema, and this
-- one writes auth.users.raw_app_meta_data — the JWT claims every policy in the database
-- trusts. It is the last function in the schema that should be missing it.
--
-- Since this migration replaces the body anyway, the pin costs nothing to add here.
-- (create_new_salon_v2, handle_new_branch_whatsapp_setup and
-- request_private_whatsapp_number are also unpinned. They are NOT touched here — each
-- needs its own read, and bundling three unrelated rewrites into an authorization fix is
-- how a migration becomes hard to review. Tracked separately.)
--
-- ====================================================================================
-- BEFORE YOU RUN THIS — THE ONE RISK
-- ====================================================================================
-- Both functions are reproduced WHOLE, because CREATE OR REPLACE requires it. The bodies
-- below were taken verbatim from live Postgres via db-snapshot/03b-function-bodies.sql
-- (generated 2026-08-21, git d36be03c) and differ from what is running by exactly:
--
--   set_user_context          the IF on the assignment check, + SET search_path
--   verify_and_accept_invite  the IF on the assignment insert
--
-- Nothing else — not a default, not a claim key, not an error message. If you are applying
-- this against a database whose snapshot is older than that, run
-- `python scripts/snapshot_db.py --check` first: if these bodies have drifted, this file
-- would silently revert whatever changed them.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Safe to re-run.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — set_user_context: the branch check applies to everyone but the owner
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.set_user_context(target_org_id uuid, target_branch_id uuid DEFAULT NULL::uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp          -- migration 041: was missing entirely
AS $function$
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

        -- Migration 041: this was a POSITIVE list naming MANAGER, STAFF and APPRENTICE.
        -- Its original spelling is deliberately NOT quoted here — see "A NOTE ON THESE TWO
        -- COMMENTS" in the header.
        --
        -- Everyone who is not an owner must be assigned to the branch they stand at. Stated
        -- as an exclusion rather than a list, so a role added to the enum later inherits the
        -- check instead of escaping it. See this file's header for what the list did.
        IF v_role <> 'OWNER' THEN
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
$function$;

COMMENT ON FUNCTION public.set_user_context(uuid, uuid) IS
    'Stamp org/branch/role and the branch''s feature flags into the caller''s JWT claims, '
    'refusing any branch they are not entitled to stand at. The assignment check is stated '
    'as `role <> OWNER` rather than a list of the non-owner roles, so a value added to '
    'user_role inherits it — the list form made ALTER TYPE ADD VALUE a privilege '
    'escalation. search_path pinned here; it had been missing since 027. '
    'Migrations 027, 041.';


-- ====================================================================================
-- SECTION 2 — verify_and_accept_invite: everyone but an owner gets an assignment row
-- ====================================================================================
-- Reproduced verbatim from live apart from the one IF. Note this function keeps its
-- 'public, extensions, pg_temp' search_path: it calls extensions.digest() and migration
-- 006 exists precisely because 002d's blanket pin broke that resolution. Do not
-- "normalise" it to public, pg_temp.

CREATE OR REPLACE FUNCTION public.verify_and_accept_invite(p_invite_code text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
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

    -- Migration 041: this was a POSITIVE list naming MANAGER, STAFF and APPRENTICE, and is
    -- not quoted verbatim for the reason given in Section 1 and in the header.
    --
    -- An owner needs no assignment because they may stand anywhere in their own org.
    -- Everyone else needs one, or set_user_context has nothing to check and they cannot
    -- reach any branch at all. Stated as an exclusion for the same reason as Section 1.
    IF v_invite_record.role <> 'OWNER' THEN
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
$function$;

COMMENT ON FUNCTION public.verify_and_accept_invite(text) IS
    'Redeem a staff invite code: mark it used, upsert the membership, and create the '
    'branch assignment rows for any role that is not OWNER. The role test is an exclusion '
    'rather than a list so a value added to user_role still gets its assignments — without '
    'them set_user_context can never place the user at a branch. Migrations 006, 041.';


-- ====================================================================================
-- SECTION 3 — VERIFY
-- ====================================================================================

DO $$
DECLARE
    v_src TEXT;
BEGIN
    -- The escapes must be gone, not merely supplemented.
    v_src := pg_get_functiondef('public.set_user_context(uuid,uuid)'::regprocedure);

    IF v_src LIKE '%IN (''MANAGER'', ''STAFF'', ''APPRENTICE'')%' THEN
        RAISE EXCEPTION
            'Migration 041 FAILED: set_user_context still enumerates the non-owner roles '
            'positively. A fifth role would skip the branch assignment check.';
    END IF;
    IF v_src NOT LIKE '%v_role <> ''OWNER''%' THEN
        RAISE EXCEPTION 'Migration 041 FAILED: set_user_context has no `v_role <> OWNER` check.';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p
         WHERE p.oid = 'public.set_user_context(uuid,uuid)'::regprocedure
           AND p.proconfig IS NOT NULL
           AND EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%')
    ) THEN
        RAISE EXCEPTION 'Migration 041 FAILED: set_user_context still pins no search_path.';
    END IF;

    v_src := pg_get_functiondef('public.verify_and_accept_invite(text)'::regprocedure);

    IF v_src LIKE '%IN (''MANAGER'', ''STAFF'', ''APPRENTICE'')%' THEN
        RAISE EXCEPTION
            'Migration 041 FAILED: verify_and_accept_invite still enumerates the non-owner '
            'roles positively. A fifth role would receive no branch assignment.';
    END IF;
    IF v_src NOT LIKE '%role <> ''OWNER''%' THEN
        RAISE EXCEPTION 'Migration 041 FAILED: verify_and_accept_invite has no `role <> OWNER` check.';
    END IF;
    -- 006's search_path must survive: without `extensions`, digest() stops resolving and
    -- every invite redemption fails.
    IF v_src NOT LIKE '%extensions%' THEN
        RAISE EXCEPTION
            'Migration 041 FAILED: verify_and_accept_invite lost `extensions` from its '
            'search_path. extensions.digest() will not resolve — see migration 006.';
    END IF;

    RAISE NOTICE 'Migration 041 OK — the non-owner branch check is else-shaped in both '
                 'functions, and set_user_context pins search_path.';
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECKS (run as REAL SESSIONS — the SQL editor is superuser and
-- bypasses RLS, so it proves the shape of the schema and nothing about authorization)
-- ====================================================================================
-- 1) THE IMPORTANT ONE — nothing changed for the four existing roles. As a STAFF session
--    assigned to shop A of a two-shop salon:
--
--      SELECT public.set_user_context('<org>', '<shop A>');   -- expect: true
--      SELECT public.set_user_context('<org>', '<shop B>');   -- expect: ACCESS DENIED
--
--    Identical before and after this migration. If the first one now fails, the
--    assignment row is missing and the fault is in the data, not this file.
--
-- 2) An OWNER still reaches every shop:
--
--      SELECT public.set_user_context('<org>', '<any active branch>');  -- expect: true
--
--    Owners hold no staff_branch_assignments rows, which is exactly why the check has to
--    exclude them rather than list everybody else.
--
-- 3) MANAGER and APPRENTICE behave as before at both an assigned and an unassigned branch.
--
-- 4) Invite redemption still works end to end, which is what proves the `extensions`
--    search_path survived: as an OWNER, invite someone; as that person, redeem the code;
--    then confirm they landed with an assignment:
--
--      SELECT count(*) FROM public.staff_branch_assignments WHERE user_id = '<them>';
--      -- expect: one row per branch the invite named, NOT zero
--
-- 5) Re-run this whole file. It must succeed and change nothing.
-- ====================================================================================
