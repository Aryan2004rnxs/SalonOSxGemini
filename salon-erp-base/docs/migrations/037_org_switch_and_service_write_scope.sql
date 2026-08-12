-- ====================================================================================
-- MIGRATION 037 — SWITCHING SALON, AND WHO MAY EDIT THE PRICE LIST
-- ====================================================================================
-- Two unrelated bugs, one file, because they are the two halves of the same report and
-- both are one-way doors that want applying together with the frontend that expects them.
--
--   SECTION 1  switch_org_context()  — moving to another salon leaves you with no branch
--   SECTION 2  catalog_items policies — every role can rewrite every price, org-wide
--
-- HOW TO RUN: whole file, one execution. Idempotent. Safe to re-run.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — WHY "SWITCH TO ANOTHER SALON" SILENTLY DID NOTHING
-- ====================================================================================
-- THE BUG
-- ------------------------------------------------------------------------------------
-- AuthContext.selectWorkspace(orgId) resolves which branch to land on BEFORE it switches
-- org, from the client:
--
--     SELECT id FROM branches WHERE org_id = <target org> AND is_active ORDER BY created_at
--
-- After migration 001 Section 10a dropped "Allow public read for active branches", the only
-- SELECT policy left on that table is:
--
--     org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
--
-- i.e. the org the caller is standing in RIGHT NOW. A cross-org lookup therefore returns
-- zero rows — not an error, zero rows — so targetBranchId stays NULL and the client calls
-- set_user_context(target_org, NULL). That call SUCCEEDS: its Step 3 branch validation is
-- wrapped in `IF target_branch_id IS NOT NULL`, so a NULL skips every check and gets
-- stamped into the JWT as-is, along with the DEFAULT salon_type/workflow_mode/wallets/
-- whatsapp values the function initialises its locals to.
--
-- The user lands in the new org with branch_id = NULL. Nothing branch-scoped resolves,
-- branches.plan_code cannot be read so the shell falls back to FULL (AuthContext seeds
-- planCode from the JWT claim, which set_user_context does not write), and the workspace
-- bar shows a salon with no shop. Then AuthContext's own resolveWorkspace() — which fires
-- on the SIGNED_IN that setSession emits — races the tail of selectWorkspace trying to
-- repair it via findActiveBranch(), each repair costing another token mint. The auth-bridge
-- rate-limits refreshes to 5/minute per phone, so a user who taps twice gets a silent 429
-- and the switch does nothing at all. That is the reported symptom.
--
-- WHY THE FIX BELONGS HERE AND NOT IN THE CLIENT
-- ------------------------------------------------------------------------------------
-- The client cannot see the target org's branches, and it should not be able to: widening
-- the branches SELECT policy to fix a switcher would re-open the cross-tenant read that
-- 001 closed on purpose. The pick has to happen where the authorization already lives —
-- inside a SECURITY DEFINER function, next to the assignment check that decides whether
-- the answer is legal in the first place.
--
-- This also means ONE token mint per switch instead of two-to-four, which is what takes
-- the 429 out of the picture.
--
-- WHAT IT IS NOT
-- ------------------------------------------------------------------------------------
-- Not a new grant. It refuses exactly what set_user_context refuses, in the same order and
-- with the same messages, and then delegates to it rather than re-implementing the JWT
-- write. A STAFF member still cannot reach a branch they are not assigned to; the only
-- thing that changes is that they now land on one they ARE assigned to instead of on NULL.
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.switch_org_context(target_org_id UUID)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_role      public.user_role;
    v_mem_active BOOLEAN;
    v_branch_id UUID;
BEGIN
    -- Membership first, so someone switching into a salon they were removed from gets told
    -- that, rather than the branch error they would get from failing the assignment check.
    SELECT role, is_active INTO v_role, v_mem_active
      FROM public.memberships
     WHERE org_id = target_org_id
       AND user_id = auth.uid();

    IF v_role IS NULL THEN
        RAISE EXCEPTION 'ACCESS DENIED: You are not a member of this organization.';
    END IF;
    IF NOT v_mem_active THEN
        RAISE EXCEPTION 'ACCESS DENIED: Your account for this salon is inactive.';
    END IF;

    IF v_role = 'OWNER' THEN
        -- An owner may stand at any active branch of their own org. Oldest first, which is
        -- the same order every branch list in the app uses, so "the salon's first shop" is
        -- a predictable place to land rather than an arbitrary one.
        SELECT b.id INTO v_branch_id
          FROM public.branches b
         WHERE b.org_id = target_org_id
           AND b.is_active
         ORDER BY b.created_at
         LIMIT 1;
    ELSE
        -- MANAGER / STAFF / APPRENTICE: only where they are actually assigned. This is the
        -- same predicate as set_user_context Step 3, applied as a FILTER instead of as a
        -- check on a branch somebody else chose — which is the whole bug. Picking
        -- branches[0] client-side and then validating it means a stylist assigned to shop
        -- two of three is refused, with no fallback to the shop they can actually reach.
        SELECT b.id INTO v_branch_id
          FROM public.branches b
          JOIN public.staff_branch_assignments a
            ON a.branch_id = b.id
           AND a.user_id = auth.uid()
         WHERE b.org_id = target_org_id
           AND b.is_active
         ORDER BY b.created_at
         LIMIT 1;

        IF v_branch_id IS NULL THEN
            RAISE EXCEPTION 'ACCESS DENIED: You are not assigned to work at any active branch of this salon.';
        END IF;
    END IF;

    -- An OWNER of an org with no active branch falls through with NULL. That is the honest
    -- answer for that org, not a failure to be raised: create_new_salon_v2 always makes a
    -- branch, so this is only reachable by an owner who deactivated every one of them, and
    -- they need to be able to get in to turn one back on.
    PERFORM public.set_user_context(target_org_id, v_branch_id);

    RETURN v_branch_id;
END;
$fn$;

COMMENT ON FUNCTION public.switch_org_context(UUID) IS
    'Move this session to another org the caller belongs to, choosing a branch they are '
    'entitled to stand at, and return it. Exists because branches'' only SELECT policy is '
    'org_id = the CURRENT JWT org, so the client cannot see the target org''s branches and '
    'was switching with branch_id = NULL. Migration 037.';

REVOKE ALL ON FUNCTION public.switch_org_context(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.switch_org_context(UUID) TO authenticated;


-- ====================================================================================
-- SECTION 2 — THE PRICE LIST IS OWNER-WRITABLE, ORG-WIDE-READABLE
-- ====================================================================================
-- THE HOLE
-- ------------------------------------------------------------------------------------
-- catalog_items has carried exactly one policy since the original RLS file:
--
--     CREATE POLICY "Strict Org Isolation via JWT" ON catalog_items FOR ALL
--     USING  (org_id = <jwt org>)
--     WITH CHECK (org_id = <jwt org>);
--
-- There is no role predicate anywhere in it, and FOR ALL covers DELETE. So any APPRENTICE
-- with a session could add services, rewrite every price and duration, flip is_active, and
-- DELETE rows outright — and because catalog_items is scoped by org_id with a nullable
-- branch_id, a change made at one counter lands on every counter in the salon. Three
-- comments in the frontend (capabilities.ts, SettingsPage.tsx, PureMoreScreen.tsx) cite
-- this absent predicate as the JUSTIFICATION for showing every role the editor, so the UI
-- faithfully exposed it: the Counter shell even gives a stylist a bottom-nav tab straight
-- into the rate card.
--
-- THE RULE THAT REPLACES IT
-- ------------------------------------------------------------------------------------
--   SELECT   every active member of the org. A stylist has to read the price to bill it,
--            and the billing screens (PureBillPage, NewWalkInPage, bookingService) all
--            query this table directly as the user.
--   INSERT   OWNER only.
--   UPDATE   OWNER only — this covers is_active. Hiding a service withdraws it from every
--            till in the salon and from the public booking page, which is the same decision
--            as changing its price, not a lesser one.
--   DELETE   nobody. No policy is created for it, so it is refused for every authenticated
--            session including the owner's.
--
-- MANAGER is deliberately NOT included in the write set. This table is the commission
-- basis — invoice line economics and get_staff_earnings() price off it (migrations 028,
-- 032) — and every other money-shaped write in this schema is already OWNER-only:
-- staff_salary_rules INSERT (028), the three payroll RPCs (033), tax and discount settings
-- (032). A rate card that a manager can rewrite but a payroll run they cannot touch is an
-- inconsistency, not a convenience.
--
-- WHY DELETE IS REFUSED OUTRIGHT
-- ------------------------------------------------------------------------------------
-- Because is_active already does the only thing anyone actually wants, without the damage.
-- invoice_line_items keeps catalog_item_id as a reference; deleting a service either breaks
-- historical bills or, worse, quietly succeeds and takes the commission basis for months of
-- past line items with it. "Turn it off" is reversible, keeps the history intact, and is
-- what the screen has always offered. There is no DELETE call anywhere in the client, so
-- refusing it costs nothing and closes the API path the UI never used.
--
-- BEFORE YOU RUN THIS — THE ONE RISK
-- ------------------------------------------------------------------------------------
-- These policies are STRICTER than what they replace. Any path that writes catalog_items as
-- a non-owner stops working. Audited, and there is none: the only client writes are
-- ServicesScreen.tsx (now owner-gated in the UI to match) and onboarding, which goes
-- through create_new_salon_v2 — SECURITY DEFINER, so RLS does not apply. The orchestrator
-- only ever reads this table (app/tools/catalog.py, semantic/compiler.py), and the booking
-- portal is server-rendered on the service role, which bypasses RLS entirely.
-- ====================================================================================

-- ── The authorization predicate ───────────────────────────────────────────────────────
-- Reads memberships rather than the JWT `role` claim, unlike 024's helper. Access tokens
-- live 48 hours (auth-bridge mintSupabaseJwt), so a demoted owner would keep write access
-- to the price list for up to two days on a claim alone. Same reasoning as 027's
-- current_plan_code() reading branches instead of the plan claim.
--
-- SECURITY DEFINER so a policy on catalog_items cannot recurse into memberships' own
-- policies (025 exists because that recursion is a real failure mode here). It returns one
-- boolean about the caller themselves and leaks nothing else.
CREATE OR REPLACE FUNCTION public.is_current_org_owner()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
    SELECT EXISTS (
        SELECT 1
          FROM public.memberships m
         WHERE m.user_id  = auth.uid()
           AND m.org_id   = public.current_org_id()
           AND m.is_active
           AND m.role     = 'OWNER'
    );
$fn$;

COMMENT ON FUNCTION public.is_current_org_owner() IS
    'True when the caller is an active OWNER of the org in their JWT. Reads memberships, '
    'not the role claim, so a demotion takes effect immediately rather than at token '
    'expiry (48h). Migration 037.';

REVOKE ALL ON FUNCTION public.is_current_org_owner() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_current_org_owner() TO authenticated;


-- ── Out with the FOR ALL ──────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "Strict Org Isolation via JWT" ON public.catalog_items;

-- Already dropped by migration 001 Section 10a; re-asserted because 027 Section 6 flagged
-- it as live-or-not-unknown and it is an unscoped, org-less read of every salon's prices.
-- Safe to drop: the booking portal is server-rendered on the service role and reads menus
-- through get_public_services() (009), which is SECURITY DEFINER.
DROP POLICY IF EXISTS "Allow public read for active catalog items" ON public.catalog_items;


-- ── In with four explicit commands ────────────────────────────────────────────────────
-- Split per command rather than left as FOR ALL with a role term, for the reason 024 gives:
-- a FOR ALL policy that omits WITH CHECK has its INSERT checked by a USING fallback, and
-- the next person to touch it removes that check without noticing.

DROP POLICY IF EXISTS "Org members read the price list" ON public.catalog_items;
CREATE POLICY "Org members read the price list" ON public.catalog_items
FOR SELECT
USING (org_id = public.current_org_id());

DROP POLICY IF EXISTS "Owner adds catalog items" ON public.catalog_items;
CREATE POLICY "Owner adds catalog items" ON public.catalog_items
FOR INSERT
WITH CHECK (
    org_id = public.current_org_id()
    AND public.is_current_org_owner()
);

DROP POLICY IF EXISTS "Owner edits catalog items" ON public.catalog_items;
CREATE POLICY "Owner edits catalog items" ON public.catalog_items
FOR UPDATE
USING (
    org_id = public.current_org_id()
    AND public.is_current_org_owner()
)
WITH CHECK (
    -- Repeated in WITH CHECK so an owner cannot move an item into another org on the way
    -- out. USING gates the row they may touch; WITH CHECK gates what it may become.
    org_id = public.current_org_id()
    AND public.is_current_org_owner()
);

-- DELETE: intentionally no policy. See "WHY DELETE IS REFUSED OUTRIGHT" above. If a hard
-- delete is ever genuinely needed, it belongs in a SECURITY DEFINER RPC that first proves
-- no invoice_line_items reference the row — not in a policy here.


-- ====================================================================================
-- SECTION 3 — VERIFY
-- ====================================================================================

DO $$
DECLARE
    v_cmds TEXT;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'switch_org_context'
    ) THEN
        RAISE EXCEPTION 'Migration 037 FAILED: switch_org_context() missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'is_current_org_owner'
    ) THEN
        RAISE EXCEPTION 'Migration 037 FAILED: is_current_org_owner() missing';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_policies
         WHERE schemaname = 'public' AND tablename = 'catalog_items'
           AND policyname = 'Strict Org Isolation via JWT'
    ) THEN
        RAISE EXCEPTION 'Migration 037 FAILED: the FOR ALL policy is still on catalog_items';
    END IF;

    SELECT string_agg(DISTINCT cmd, ',' ORDER BY cmd) INTO v_cmds
      FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'catalog_items';

    -- Exactly these three. A DELETE row appearing here means someone re-added a policy for
    -- it, and the no-delete rule is gone.
    IF v_cmds IS DISTINCT FROM 'INSERT,SELECT,UPDATE' THEN
        RAISE EXCEPTION 'Migration 037 FAILED: catalog_items policies cover [%], expected [INSERT,SELECT,UPDATE]', v_cmds;
    END IF;

    RAISE NOTICE 'Migration 037 OK — org switching picks a branch server-side; catalog_items is owner-write, no-delete.';
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECKS (run these by hand, as real sessions — the SQL editor is
-- superuser and bypasses RLS, so it proves nothing about any of this)
-- ====================================================================================
-- 1) THE IMPORTANT ONE — billing still works. As a STAFF session on a Counter branch, ring
--    up a walk-in end to end. The service picker reads catalog_items directly; if it comes
--    up empty, the SELECT policy is wrong and you should revert this file.
--
-- 2) A stylist cannot write the rate card:
--      UPDATE catalog_items SET default_price = 1 WHERE id = '<a service in their org>';
--      -- expect: 0 rows (UPDATE finds nothing it may touch)
--      INSERT INTO catalog_items (org_id, name, default_price, duration_minutes, type)
--      VALUES (<their org>, 'test', 1, 10, 'SERVICE');
--      -- expect: new row violates row-level security policy
--      -- BEFORE this migration, both SUCCEEDED, for every role.
--
-- 3) Nobody deletes, owner included. As an OWNER session:
--      DELETE FROM catalog_items WHERE id = '<one of their own services>';
--      -- expect: 0 rows. Toggling is_active is the supported way to retire a service.
--
-- 4) An owner still can add and edit, from the app: Settings → Services & prices → add a
--    service, edit its price, toggle it off and on again.
--
-- 5) Switching salon. With a user who is a member of two orgs:
--      SELECT public.switch_org_context('<other org id>');
--      -- expect: a branch UUID, NOT NULL
--      SELECT raw_app_meta_data ->> 'org_id', raw_app_meta_data ->> 'branch_id'
--        FROM auth.users WHERE id = auth.uid();   -- (run as superuser to inspect)
--      -- expect: both set, branch_id belonging to the new org
--    In the app: Counter shell → tap the workspace bar → tap the other salon. Expect the
--    bar to redraw as "<other salon> [<branch>]" with the correct role pill and the correct
--    shell for THAT branch's plan_code.
--
-- 6) A stylist cannot ride it into a branch they are not assigned to. As a STAFF session
--    with a membership in a second org but no assignment row there:
--      SELECT public.switch_org_context('<that org id>');
--      -- expect: ACCESS DENIED: You are not assigned to work at any active branch...
--      -- and their JWT must be unchanged afterwards.
-- ====================================================================================
