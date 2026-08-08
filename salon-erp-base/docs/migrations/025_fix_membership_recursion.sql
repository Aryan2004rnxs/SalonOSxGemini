-- ====================================================================================
-- MIGRATION 025 — FIX: infinite recursion between memberships and staff_branch_assignments
-- ====================================================================================
-- THE BUG, EXACTLY
-- ====================================================================================
-- Two policies, each reading the table the other guards:
--
--   memberships ("Role Based Membership Viewing", docs/salonos_rls.sql:227), STAFF/APPRENTICE
--   branch:
--       EXISTS (SELECT 1 FROM staff_branch_assignments sba
--                WHERE sba.user_id = memberships.user_id ...)
--
--   staff_branch_assignments ("Users can view relevant branch assignments", migration 023),
--   OWNER/MANAGER branch:
--       EXISTS (SELECT 1 FROM public.memberships m
--                WHERE m.user_id = auth.uid() AND m.role IN ('OWNER','MANAGER'))
--
-- Postgres does not cache "already evaluating this table's RLS, skip it" — it substitutes each
-- EXISTS inline and re-runs the referenced table's policy. So: read memberships -> policy checks
-- staff_branch_assignments -> policy checks memberships -> forever. Error 42P17.
--
-- This is why `users` broke too, not just the two tables above: the SELECT policy on `users`
-- (docs/salonos_rls.sql:337) resolves visible ids via `SELECT user_id FROM memberships`, so ANY
-- read of `users` — including a user loading their own profile on login — walked straight into
-- the loop. That is the exact shape of the reported symptom: signed in, but sent to the
-- create-your-name/onboarding screen, because the profile read failed and the app read that as
-- "no profile yet" rather than as an error.
--
-- ====================================================================================
-- THE FIX
-- ====================================================================================
-- Break ONE side of the cycle, not both — breaking both would just be two functions calling each
-- other instead of two tables, the same recursion one layer up.
--
-- The OWNER/MANAGER branch on staff_branch_assignments is the side to remove, because its own
-- comment already says why: it exists only to give OWNER/MANAGER "the same org-wide visibility
-- they already have" — it is not load-bearing for anything that currently reads this table.
-- BranchesScreen.tsx's own query branches on `role === 'OWNER'` and skips
-- staff_branch_assignments entirely for that role (it reads `branches` directly instead), so an
-- OWNER never needed this policy branch to see their own screen correctly.
--
-- Replaced with current_role_name() — a STABLE SQL function that reads only auth.jwt(), touches
-- no table, and therefore cannot participate in a table-to-table RLS cycle. Same authorization
-- outcome (OWNER/MANAGER can still read every assignment row org-wide), zero recursion risk.
--
-- The user_id and branch_id branches on this table are UNCHANGED — they never referenced
-- memberships and were never part of the cycle.
--
-- The memberships side is deliberately left as-is: it is the older, more depended-upon policy
-- (docs/salonos_rls.sql, present since before staff_branch_assignments existed), and its
-- dependency on staff_branch_assignments is real product logic — branch-scoping which co-workers
-- a STAFF/APPRENTICE session can see. Rewriting a table-based rule as a JWT-only one is safe here
-- specifically because branch_id already lives in the JWT; do not use this as a template for
-- rewriting membership visibility itself.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Requires migration 023.
-- ====================================================================================

DROP POLICY IF EXISTS "Users can view relevant branch assignments" ON public.staff_branch_assignments;

CREATE POLICY "Users can view relevant branch assignments" ON public.staff_branch_assignments
FOR SELECT
USING (
    -- Unchanged: everyone can always see their own assignment rows.
    user_id = auth.uid()
    OR
    -- Unchanged: everyone can see who else is assigned to the branch they are currently
    -- working in — this is what memberships' STAFF/APPRENTICE EXISTS clause needs.
    branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    OR
    -- CHANGED: was `EXISTS (SELECT 1 FROM memberships ...)`. current_role_name() reads only the
    -- JWT claim, not a table, so this branch can no longer be one half of a table-to-table cycle.
    public.current_role_name() IN ('OWNER', 'MANAGER')
);


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1. The cycle is gone. As ANY authenticated user (the exact query that was 500ing):
--
--      SELECT full_name FROM users WHERE id = auth.uid();
--      -- expect the row back, not 42P17
--
-- 2. staff_branch_assignments still resolves for its own callers:
--
--      SELECT * FROM staff_branch_assignments WHERE user_id = auth.uid();
--      -- as STAFF/MANAGER/APPRENTICE: your own row(s)
--
-- 3. memberships' branch-scoped STAFF/APPRENTICE visibility still works (the thing 023 was
--    written to fix in the first place):
--
--      -- as STAFF, log in and open whatever screen lists branch co-workers
--      -- expect co-workers listed, not an empty result
--
-- 4. OWNER/MANAGER still see every assignment row org-wide:
--
--      -- as OWNER or MANAGER:
--      SELECT count(*) FROM staff_branch_assignments;
--      -- expect the full org count, not just your own row
--
-- 5. In the app: sign in with an EXISTING account. Confirm you land on the dashboard, not the
--    "enter your name" onboarding screen — that screen appearing for a returning user was the
--    profile read failing, not a new-account state.
-- ====================================================================================
