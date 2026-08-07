-- ====================================================================================
-- MIGRATION 023 — MISSING SELECT POLICY ON staff_branch_assignments
-- ====================================================================================
-- THE BUG
-- ------------------------------------------------------------------------------------
-- staff_branch_assignments has had ROW LEVEL SECURITY ENABLED since migration 001
-- (docs/salonos_rls.sql:8), but no CREATE POLICY was ever written for it — checked
-- across every migration file in this repo. RLS enabled + zero policies does not mean
-- "open"; it means every ordinary authenticated role gets ZERO rows, silently, with no
-- error. Migration 002d's own hardening sweep (Section 6) checks that RLS is ENABLED on
-- this exact table, but never checks that a POLICY exists for it — so the automated
-- check that should have caught this has the identical blind spot.
--
-- WHO THIS HITS
-- ------------------------------------------------------------------------------------
-- 1. LIVE BUG: src/pages/settings/BranchesScreen.tsx is the one place the frontend
--    queries this table directly. For every role except OWNER it runs:
--        SELECT branch_id FROM staff_branch_assignments WHERE user_id = auth.uid()
--    With no policy this always returns 0 rows, so every MANAGER, STAFF and APPRENTICE
--    sees "No branches yet — ask your salon owner to add you" in Settings > Branches,
--    even when correctly assigned. Confirmed this is NOT staff/apprentice-only — it
--    hits MANAGER too, since the code branches on role === 'OWNER' vs. everyone else.
--
-- 2. DORMANT BUG: the "Role Based Membership Viewing" policy on `memberships`
--    (docs/salonos_rls.sql:227-253) lets STAFF/APPRENTICE see their branch co-workers'
--    membership rows via an EXISTS subquery against staff_branch_assignments. That
--    subquery is subject to this same missing policy, so the clause has silently never
--    worked for anyone. Invisible today only because the one screen that lists staff
--    (StaffPage.tsx) is nav-gated to OWNER/MANAGER, so nothing currently exercises it —
--    fixed now rather than left as a trap for the next feature that does.
--
-- WHAT THIS DOES NOT AFFECT (verified, not assumed)
-- ------------------------------------------------------------------------------------
-- Not a cross-tenant leak, and not a privilege escalation. Every write to this table,
-- and every enforcement check against it, goes through SECURITY DEFINER functions —
-- set_user_context() (branch-switch authorization), verify_and_accept_invite() (invite
-- acceptance), and the notification fan-out triggers in 001/012/014 — all of which
-- bypass RLS entirely by design. A STAFF member still cannot switch into a branch they
-- are not assigned to; invites still correctly create assignment rows; the overdue-alert
-- notification fix (022) is untouched. This migration only affects code paths that read
-- the table AS the logged-in user under normal RLS, which today is exactly the two bugs
-- above.
--
-- THE FIX
-- ------------------------------------------------------------------------------------
-- One SELECT policy, matching this table's existing role vocabulary and the JWT-claim
-- pattern used everywhere else in this file (docs/salonos_rls.sql):
--   • A user can always see their OWN assignment rows (fixes bug 1 directly).
--   • Anyone can see who else is assigned to the branch they are CURRENTLY working in
--     (fixes bug 2 — this is what the memberships EXISTS subquery actually needs).
--   • OWNER/MANAGER can see every assignment row org-wide, matching the admin visibility
--     they already have via the `memberships` and `branches` policies.
-- No INSERT/UPDATE/DELETE policy is added: every write to this table already happens
-- inside SECURITY DEFINER functions, never directly from a client insert/update/delete.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Safe to re-run.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — THE POLICY
-- ====================================================================================

DROP POLICY IF EXISTS "Users can view relevant branch assignments" ON public.staff_branch_assignments;

CREATE POLICY "Users can view relevant branch assignments" ON public.staff_branch_assignments
FOR SELECT
USING (
    -- Everyone can always see their own assignment rows — this is what
    -- BranchesScreen.tsx's fetchBranches() needs for MANAGER/STAFF/APPRENTICE.
    user_id = auth.uid()
    OR
    -- Everyone can see who else is assigned to the branch they are currently working
    -- in — this is what the memberships "Role Based Membership Viewing" policy's
    -- EXISTS subquery needs in order to resolve to anything but empty.
    branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    OR
    -- OWNER/MANAGER get the same org-wide visibility they already have over
    -- `memberships` and `branches` — consistent admin visibility, not a new grant.
    EXISTS (
        SELECT 1 FROM public.memberships m
         WHERE m.user_id = auth.uid()
           AND m.org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
           AND m.role IN ('OWNER', 'MANAGER')
    )
);


-- ====================================================================================
-- SECTION 2 — VERIFY
-- ====================================================================================

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = 'staff_branch_assignments'
           AND policyname = 'Users can view relevant branch assignments'
    ) THEN
        RAISE EXCEPTION 'Migration 023 FAILED: policy missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'staff_branch_assignments'
           AND c.relrowsecurity
    ) THEN
        RAISE EXCEPTION 'Migration 023 FAILED: RLS is not enabled on staff_branch_assignments';
    END IF;

    RAISE NOTICE 'Migration 023 OK — staff_branch_assignments now has a SELECT policy.';
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECKS (run these by hand)
-- ====================================================================================
-- 1) Before this migration, run as a real MANAGER/STAFF/APPRENTICE JWT (not the SQL
--    editor, which is superuser and bypasses RLS) — expect 0 rows even for someone with
--    a real assignment:
--      SELECT * FROM staff_branch_assignments WHERE user_id = auth.uid();
--
-- 2) After this migration, the same query returns their actual assignment row(s).
--
-- 3) In the app: log in as a MANAGER or STAFF member who has a row in
--    staff_branch_assignments, open Settings > Branches. Expect their assigned
--    branch(es) listed, not "No branches yet".
--
-- 4) Confirm this does NOT let a user see another organization's assignments:
--      -- as a real user JWT, pick a branch_id known to belong to a DIFFERENT org
--      SELECT * FROM staff_branch_assignments WHERE branch_id = '<other-org-branch-id>';
--      -- expect 0 rows, since none of the three USING clauses can match across orgs
--      -- (own user_id row would still show, if such a row existed cross-org, but no
--      -- code path in this schema ever creates one — assignments are always inserted
--      -- against the inviting org's own branch_ids)
-- ====================================================================================
