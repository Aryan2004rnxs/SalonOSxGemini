-- ====================================================================================
-- MIGRATION 042 — ADD 'RECEPTIONIST' TO public.user_role
-- ====================================================================================
-- One statement. That is the entire file, and the reason it is its own file is a
-- Postgres rule rather than a stylistic preference.
--
-- ====================================================================================
-- WHY THIS CANNOT BE PART OF 043
-- ====================================================================================
-- From the ALTER TYPE documentation: if ALTER TYPE ... ADD VALUE is executed inside a
-- transaction block, THE NEW VALUE CANNOT BE USED until that transaction has committed.
-- Postgres 12 lifted the older restriction (which refused the statement in a transaction
-- outright), but it did not lift this one, and this database is 17.6.
--
-- Every migration in this repo is applied as a whole file, which the SQL editor and psql
-- both wrap in a single transaction. So an `ALTER TYPE ... ADD VALUE 'RECEPTIONIST'`
-- followed in the same file by anything that WRITES the literal 'RECEPTIONIST' — a policy,
-- a CHECK, a function body cast, a default — fails with:
--
--     ERROR: unsafe use of new value "RECEPTIONIST" of enum type user_role
--
-- Splitting is not a workaround for that error; it is the supported way to do this.
--
-- ====================================================================================
-- WHY 041 GOES FIRST
-- ====================================================================================
-- Ordering here is a security property, not bookkeeping. Until 041 is applied,
-- set_user_context decides the branch-assignment check with
-- `IF v_role IN ('MANAGER','STAFF','APPRENTICE')`, so the instant a fifth value exists any
-- session holding it can stamp ANY branch of its org into its own JWT. Applying 042 before
-- 041 opens that window for however long the two applications are apart.
--
-- 041 → 042 → 043 → 044, and do not reorder them.
--
-- ====================================================================================
-- WHAT THIS IS NOT
-- ====================================================================================
-- Not a grant. After this file the value exists and nothing anywhere references it: no
-- membership carries it, no policy mentions it, no invite can be created with it (the UI
-- has no option for it until the frontend change ships). A session cannot acquire it.
--
-- Note also that this is a ONE-WAY DOOR. Postgres has no DROP VALUE, and removing an enum
-- value means recreating the type and rewriting every column, default, policy and function
-- that references it. If RECEPTIONIST is ever retired, it gets retired by having no
-- memberships, not by leaving the enum.
--
-- HOW TO RUN: whole file, one execution, ON ITS OWN. Idempotent via IF NOT EXISTS.
--            Then apply 043 as a separate execution.
-- ====================================================================================

ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'RECEPTIONIST';


-- ====================================================================================
-- VERIFY — safe here because reading pg_enum does not "use" the value
-- ====================================================================================

DO $$
DECLARE
    v_values TEXT;
BEGIN
    SELECT string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder)
      INTO v_values
      FROM pg_enum e
      JOIN pg_type t ON t.oid = e.enumtypid
      JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = 'public' AND t.typname = 'user_role';

    IF v_values NOT LIKE '%RECEPTIONIST%' THEN
        RAISE EXCEPTION 'Migration 042 FAILED: user_role is [%], RECEPTIONIST missing', v_values;
    END IF;

    -- 041 must already be in place, or the value that now exists is an escalation.
    IF pg_get_functiondef('public.set_user_context(uuid,uuid)'::regprocedure)
       LIKE '%IN (''MANAGER'', ''STAFF'', ''APPRENTICE'')%'
    THEN
        RAISE EXCEPTION
            'Migration 042 DANGER: RECEPTIONIST now exists but set_user_context still '
            'enumerates the non-owner roles positively, so it would SKIP the branch '
            'assignment check for the new role. Apply 041 immediately.';
    END IF;

    RAISE NOTICE 'Migration 042 OK — user_role is [%]. Nothing references the new value yet; '
                 'apply 043 next, as a SEPARATE execution.', v_values;
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECK
-- ====================================================================================
-- Confirm nobody has the new role and nothing is gated on it yet — this file is inert:
--
--   SELECT role, count(*) FROM public.memberships GROUP BY 1 ORDER BY 1;
--   -- expect: no RECEPTIONIST row
--
-- Then regenerate the snapshot so 05-types.md and 07-role-matrix.md pick the value up
-- before you write anything that depends on it:
--
--   python scripts/snapshot_db.py
-- ====================================================================================
