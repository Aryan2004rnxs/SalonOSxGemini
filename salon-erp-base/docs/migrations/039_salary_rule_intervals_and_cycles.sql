-- ====================================================================================
-- MIGRATION 039 — SALARY RULES BECOME REAL INTERVALS, WITH LOCKING AND PAY CYCLES
-- ====================================================================================
-- WHAT THIS IS FOR
-- ====================================================================================
-- Migration 028 made salary rules insert-only and open-ended: a row has only an
-- effective_from, "which rule applies on date D" is "the newest row at or before D", and
-- editing means delete-then-reinsert. That was the right call with one row per person — but
-- it cannot express "this rule ran from 1 Jan to 31 Mar and a different one after that" as a
-- single fact, it has no floor on how far back a rule can be backdated, and flat_base pays
-- the same amount no matter how long a payroll run's date range is.
--
-- This migration makes a rule an explicit [effective_from, effective_to] interval, adds a real
-- UPDATE path that only works until a rule is "locked" (below), bounds effective_from at the
-- branch's own creation date, and gives flat_base an optional pay cycle (a calendar month, or a
-- fixed number of days) so a partial-period payroll run prorates the base correctly.
--
-- ====================================================================================
-- WHAT "LOCKED" MEANS, AND WHY IT IS BINARY
-- ====================================================================================
-- The moment ANY date inside a rule's range has a FINALISED or PAID payroll_runs row for that
-- same person, the rule row becomes permanently immutable — both its dates and its content,
-- forever, not just the overlapping part. That is a deliberate simplification. A payslip is
-- already a frozen snapshot (033) and does not move when a rule changes later — so this is not
-- about protecting a number that already published. It is about the RULE HISTORY staying
-- honest: a "Rules" screen that shows one thing while a published payslip was computed under
-- something else is a screen nobody can trust. Partial/cascading edits around a lock boundary
-- were considered and rejected — binary editable-or-locked is the simplest rule an owner can
-- hold in their head, and it maps directly to "can I still touch this," which is the question
-- being asked.
--
-- ====================================================================================
-- WHY pay_cycle_type HAS THREE VALUES, NOT TWO
-- ====================================================================================
-- Every existing rule today has NO cycle concept: flat_base is paid in full regardless of how
-- long the requested period is. If every existing row were silently treated as CALENDAR_MONTH,
-- the very next payroll run drafted for a non-month-aligned range — which 033's own header
-- says is the norm for this product, not the exception — would start paying a smaller base
-- with no owner decision behind that change. NONE is the third value precisely so that never
-- happens: it means "no cycle proration, pay the stored amount in full," which is byte-identical
-- to today's behaviour, and it is what every existing row backfills to. A cycle is something an
-- owner opts a rule into going forward, the same way base_proration (032) is off by default and
-- attendance proration (034) refuses to run on incomplete data — this codebase's rule is that a
-- number never gets smaller because of a migration, only because somebody decided it should.
--
-- ====================================================================================
-- WHY EFFECTIVE_TO MAKES get_salary_rule_segments SIMPLER, NOT JUST MORE CAPABLE
-- ====================================================================================
-- 033's get_salary_rule_segments had to INFER each segment's end from the next row's start
-- (`lead(effective_from) OVER (...) - 1`), because no end date existed. With effective_to real
-- and enforced non-overlapping (section 4), every row already knows its own end. The rewrite in
-- section 11 is a plain filtered scan — simpler than what it replaces, which is reason enough to
-- add the column even before locking or cycles are considered.
--
-- ====================================================================================
-- WHY THE FLOOR IS branches.created_at, WITH NO NEW SETTING
-- ====================================================================================
-- There is no "went live" date anywhere in this schema, and adding one is not worth it: a
-- branch's created_at IS the date it started existing inside Hivance, which for the payroll
-- feature is exactly the fact needed — nobody can have been paid through this app before their
-- branch record existed in it.
--
-- ====================================================================================
-- ALSO FIXED HERE: STALE-ROLE WRITES ON THIS TABLE
-- ====================================================================================
-- Migration 037 replaced current_role_name() = 'OWNER' with is_current_org_owner() (which reads
-- memberships live, not the 48-hour JWT claim) for catalog_items, because a demoted owner could
-- otherwise keep write access to the rate card for up to two days. staff_salary_rules has the
-- exact same shape of gap on its INSERT/DELETE policies today and was never fixed. Since this
-- migration already rewrites every policy on this table to add locking, it also swaps the OWNER
-- checks to is_current_org_owner() at the same time — the same fix 037 made, one table later.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Requires 028, 033, 034.
-- ====================================================================================


-- ====================================================================================
-- SECTION 0 — PRE-FLIGHT (manual, operator runs this BEFORE the file, not executed by it)
-- ====================================================================================
-- The old UNIQUE (branch_id, user_id, effective_from) permitted two rows for the same person on
-- the same day filed under DIFFERENT branches — get_effective_salary_rules already resolves
-- that ambiguously today (ORDER BY effective_from DESC, id LIMIT 1). The new non-overlap
-- constraint in section 4 is scoped by user_id alone (matching how the rule is actually
-- resolved) and will refuse to install if such a collision exists. Check first:
--
--     SELECT user_id, effective_from, count(*), array_agg(id) AS ids
--       FROM staff_salary_rules
--      GROUP BY user_id, effective_from
--     HAVING count(*) > 1;
--
-- If this returns rows, reconcile them by hand (keep one, delete or re-date the other) before
-- running this file.


-- ====================================================================================
-- SECTION 1 — NEW COLUMNS
-- ====================================================================================

ALTER TABLE public.staff_salary_rules
    ADD COLUMN IF NOT EXISTS effective_to   DATE,
    ADD COLUMN IF NOT EXISTS pay_cycle_type  TEXT,
    ADD COLUMN IF NOT EXISTS pay_cycle_days  INT;

COMMENT ON COLUMN public.staff_salary_rules.effective_to IS
    'NULL means still current (no successor rule yet). Together with effective_from this is a '
    'closed, inclusive interval — enforced non-overlapping per person by section 4. Migration 039.';
COMMENT ON COLUMN public.staff_salary_rules.pay_cycle_type IS
    'NONE (pay flat_base in full regardless of period length — legacy behaviour, the default for '
    'every pre-existing row), CALENDAR_MONTH, or FIXED_DAYS. Affects flat_base only. Migration 039.';
COMMENT ON COLUMN public.staff_salary_rules.pay_cycle_days IS
    'Cycle length in days. Required and positive when pay_cycle_type is FIXED_DAYS, NULL '
    'otherwise. Migration 039.';


-- ====================================================================================
-- SECTION 2 — BACKFILL (must run before any NOT NULL / CHECK / EXCLUDE below)
-- ====================================================================================
-- effective_to per person = the day before whatever rule came next — the exact boundary math
-- get_salary_rule_segments (033) already trusted in production, just materialised once instead
-- of computed per query. The newest rule per person has no successor, so it keeps effective_to
-- NULL — correctly, since that is exactly the one presently in force.

UPDATE public.staff_salary_rules r
   SET effective_to = sub.next_from - 1
  FROM (
      SELECT id,
             LEAD(effective_from) OVER (PARTITION BY user_id ORDER BY effective_from) AS next_from
        FROM public.staff_salary_rules
  ) sub
 WHERE r.id = sub.id
   AND sub.next_from IS NOT NULL
   AND r.effective_to IS NULL;

UPDATE public.staff_salary_rules SET pay_cycle_type = 'NONE' WHERE pay_cycle_type IS NULL;


-- ====================================================================================
-- SECTION 3 — CONSTRAINTS (after backfill only)
-- ====================================================================================

ALTER TABLE public.staff_salary_rules ALTER COLUMN pay_cycle_type SET NOT NULL;

DO $$ BEGIN
    ALTER TABLE public.staff_salary_rules
        ADD CONSTRAINT staff_salary_rules_range_valid
        CHECK (effective_to IS NULL OR effective_to >= effective_from);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE public.staff_salary_rules
        ADD CONSTRAINT staff_salary_rules_pay_cycle_valid CHECK (
            (pay_cycle_type = 'NONE'           AND pay_cycle_days IS NULL) OR
            (pay_cycle_type = 'CALENDAR_MONTH' AND pay_cycle_days IS NULL) OR
            (pay_cycle_type = 'FIXED_DAYS'      AND pay_cycle_days IS NOT NULL AND pay_cycle_days > 0)
        );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;


-- ====================================================================================
-- SECTION 4 — NON-OVERLAP: AT MOST ONE RULE COVERS ANY GIVEN DATE, PER PERSON
-- ====================================================================================
-- Mirrors payroll_runs_no_overlap (033) exactly: a GIST EXCLUDE constraint where available, a
-- BEFORE INSERT/UPDATE trigger where btree_gist could not be installed (033 section 0 already
-- attempted CREATE EXTENSION; nothing further to do here). Scoped by user_id ALONE, not
-- (branch_id, user_id) — required, because get_effective_salary_rules/get_salary_rule_segments
-- have always resolved "which rule wins" by user_id alone. Scoping this constraint any wider
-- would under-protect against exactly the collision section 0's pre-flight check looks for.
--
-- Unlike payroll_runs, there is no status to filter on — every staff_salary_rules row is subject
-- to this, always.

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gist') THEN
        BEGIN
            ALTER TABLE public.staff_salary_rules
                ADD CONSTRAINT staff_salary_rules_no_overlap
                EXCLUDE USING gist (
                    user_id WITH =,
                    daterange(effective_from, effective_to, '[]') WITH &&
                );
        EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL;
        END;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.tg_salary_rules_no_overlap()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $fn$
BEGIN
    IF EXISTS (
        SELECT 1 FROM public.staff_salary_rules r
         WHERE r.user_id = NEW.user_id
           AND r.id <> NEW.id
           AND daterange(r.effective_from, r.effective_to, '[]')
               && daterange(NEW.effective_from, NEW.effective_to, '[]')
    ) THEN
        RAISE EXCEPTION
            'OVERLAPPING RULE: % to % already has a rule on file for this person.',
            NEW.effective_from, COALESCE(NEW.effective_to::text, 'present');
    END IF;
    RETURN NEW;
END;
$fn$;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'staff_salary_rules_no_overlap') THEN
        DROP TRIGGER IF EXISTS trg_salary_rules_no_overlap ON public.staff_salary_rules;
        CREATE TRIGGER trg_salary_rules_no_overlap
            BEFORE INSERT OR UPDATE OF user_id, effective_from, effective_to
            ON public.staff_salary_rules FOR EACH ROW
            EXECUTE FUNCTION public.tg_salary_rules_no_overlap();
    END IF;
END $$;


-- ====================================================================================
-- SECTION 5 — IDENTITY NEVER CHANGES ON UPDATE
-- ====================================================================================
-- RLS WITH CHECK can only see the NEW row, not OLD, so it cannot express "user_id must not
-- change on UPDATE" by itself. A real UPDATE path exists as of section 7/8 below, so this needs
-- a trigger, not just a policy — reassigning a rule to a different person, branch, org, or
-- silently rewriting who authored it is not an "edit", it is a different fact wearing an old id.

CREATE OR REPLACE FUNCTION public.tg_salary_rules_immutable_identity()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $fn$
BEGIN
    IF NEW.user_id <> OLD.user_id OR NEW.branch_id <> OLD.branch_id
       OR NEW.org_id <> OLD.org_id OR NEW.created_by_user_id <> OLD.created_by_user_id THEN
        RAISE EXCEPTION
            'CANNOT REASSIGN: a salary rule''s person, branch, org and author never change — '
            'delete and recreate it instead.';
    END IF;
    RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_salary_rules_immutable_identity ON public.staff_salary_rules;
CREATE TRIGGER trg_salary_rules_immutable_identity
    BEFORE UPDATE ON public.staff_salary_rules FOR EACH ROW
    EXECUTE FUNCTION public.tg_salary_rules_immutable_identity();


-- ====================================================================================
-- SECTION 6 — THE LOCK PREDICATE
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.salary_rule_range_is_locked(
    p_user_id UUID,
    p_from    DATE,
    p_to      DATE   -- NULL = unbounded above (an open rule)
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $fn$
    SELECT EXISTS (
        SELECT 1 FROM public.payroll_runs r
         WHERE r.user_id = p_user_id
           AND r.status IN ('FINALISED', 'PAID')
           AND daterange(r.period_from, r.period_to, '[]') && daterange(p_from, p_to, '[]')
    )
$fn$;

COMMENT ON FUNCTION public.salary_rule_range_is_locked(UUID, DATE, DATE) IS
    'True when a published payroll run for this person already covers part of this date range. '
    'A salary rule row overlapping a locked range can never be edited or deleted again. Not '
    'SECURITY DEFINER — every caller already has OWNER-level read access to payroll_runs. '
    'Migration 039.';

REVOKE ALL ON FUNCTION public.salary_rule_range_is_locked(UUID, DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.salary_rule_range_is_locked(UUID, DATE, DATE) TO authenticated;

CREATE OR REPLACE FUNCTION public.salary_rule_is_locked(p_rule_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_r public.staff_salary_rules;
BEGIN
    SELECT * INTO v_r FROM public.staff_salary_rules
     WHERE id = p_rule_id AND org_id = public.current_org_id();
    IF v_r.id IS NULL THEN
        RAISE EXCEPTION 'NOT FOUND: no such salary rule.';
    END IF;
    RETURN public.salary_rule_range_is_locked(v_r.user_id, v_r.effective_from, v_r.effective_to);
END;
$fn$;

COMMENT ON FUNCTION public.salary_rule_is_locked(UUID) IS
    'Convenience wrapper the UI calls to decide editable-vs-locked rendering before attempting a '
    'save, without duplicating the caller''s own row lookup. Migration 039.';

REVOKE ALL ON FUNCTION public.salary_rule_is_locked(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.salary_rule_is_locked(UUID) TO authenticated;


-- ====================================================================================
-- SECTION 7 — WRITE RPCs (replacing raw INSERT as the only path)
-- ====================================================================================
-- Direct INSERT (via the app's Supabase client) still works for the simple "brand new person,
-- no existing rule, no auto-close needed" case, gated by the Insert policy in section 8. These
-- RPCs exist for the cases that need real logic: the floor, the auto-close of a predecessor
-- rule, and — for update_salary_rule — the lock check. The table's own constraints (CHECK,
-- EXCLUDE) remain the last-line backstop for both paths, exactly as 028 already relies on its
-- CHECK constraint today.

CREATE OR REPLACE FUNCTION public.create_salary_rule(
    p_user_id        UUID,
    p_branch_id      UUID,
    p_rules          JSONB,
    p_effective_from DATE,
    p_effective_to   DATE DEFAULT NULL,
    p_pay_cycle_type TEXT DEFAULT 'NONE',
    p_pay_cycle_days INT  DEFAULT NULL,
    p_note           TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_org_id         UUID := public.current_org_id();
    v_floor          DATE;
    v_overlap_count  INT;
    v_open_pred_count INT;
    v_open_pred      public.staff_salary_rules;
    v_id             UUID;
BEGIN
    IF NOT public.is_current_org_owner() THEN
        RAISE EXCEPTION 'ACCESS DENIED: only the salon owner can set someone''s pay.';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.memberships m
         WHERE m.user_id = p_user_id AND m.org_id = v_org_id AND m.is_active
    ) THEN
        RAISE EXCEPTION 'ACCESS DENIED: that person is not in your salon.';
    END IF;

    SELECT b.created_at::date INTO v_floor
      FROM public.branches b WHERE b.id = p_branch_id AND b.org_id = v_org_id;
    IF v_floor IS NULL THEN
        RAISE EXCEPTION 'NOT FOUND: no such branch.';
    END IF;

    IF p_effective_from < v_floor THEN
        RAISE EXCEPTION
            'TOO EARLY: this branch started using Hivance on %. A rule can''t start before that.',
            v_floor;
    END IF;

    IF p_effective_to IS NOT NULL AND p_effective_to < p_effective_from THEN
        RAISE EXCEPTION 'INVALID RANGE: the end date can''t be before the start date.';
    END IF;

    IF p_pay_cycle_type NOT IN ('NONE', 'CALENDAR_MONTH', 'FIXED_DAYS') THEN
        RAISE EXCEPTION 'INVALID PAY CYCLE: % is not a recognised cycle type.', p_pay_cycle_type;
    END IF;
    IF p_pay_cycle_type = 'FIXED_DAYS' AND (p_pay_cycle_days IS NULL OR p_pay_cycle_days <= 0) THEN
        RAISE EXCEPTION 'INVALID PAY CYCLE: a fixed-day cycle needs a positive number of days.';
    END IF;
    IF p_pay_cycle_type <> 'FIXED_DAYS' AND p_pay_cycle_days IS NOT NULL THEN
        RAISE EXCEPTION 'INVALID PAY CYCLE: cycle days only apply to a fixed-day cycle.';
    END IF;

    -- How many existing rows for this person overlap the requested range, and — the one shape
    -- this auto-closes rather than refuses — is it exactly one, open-ended, starting earlier?
    SELECT count(*),
           count(*) FILTER (WHERE effective_to IS NULL AND effective_from < p_effective_from)
      INTO v_overlap_count, v_open_pred_count
      FROM public.staff_salary_rules
     WHERE user_id = p_user_id
       AND daterange(effective_from, effective_to, '[]')
           && daterange(p_effective_from, p_effective_to, '[]');

    IF v_overlap_count > 1 OR (v_overlap_count = 1 AND v_open_pred_count = 0) THEN
        RAISE EXCEPTION
            'OVERLAPPING RULE: this range overlaps % existing rule(s) on file for this person. '
            'Edit or delete the conflicting rule(s) first, or pick a different date range.',
            v_overlap_count;
    END IF;

    IF v_overlap_count = 1 THEN
        -- The one auto-close shape: a single open-ended predecessor that starts before this new
        -- rule. Close it at the new rule's doorstep — unless that would silently move what a
        -- published payslip already says for a date on or after the new start.
        SELECT * INTO v_open_pred FROM public.staff_salary_rules
         WHERE user_id = p_user_id AND effective_to IS NULL AND effective_from < p_effective_from
         ORDER BY effective_from DESC LIMIT 1;

        IF public.salary_rule_range_is_locked(p_user_id, p_effective_from, NULL) THEN
            RAISE EXCEPTION
                'ALREADY PAID FOR: this person has a published payslip covering % onward. Pick a '
                'later start date, or put the difference on the next period as a CORRECTION.',
                p_effective_from;
        END IF;

        UPDATE public.staff_salary_rules SET effective_to = p_effective_from - 1
         WHERE id = v_open_pred.id;
    END IF;

    IF public.salary_rule_range_is_locked(p_user_id, p_effective_from, p_effective_to) THEN
        RAISE EXCEPTION
            'ALREADY PAID FOR: part of % to % already has a published payslip for this person.',
            p_effective_from, COALESCE(p_effective_to::text, 'present');
    END IF;

    INSERT INTO public.staff_salary_rules (
        org_id, branch_id, user_id, rules, effective_from, effective_to,
        pay_cycle_type, pay_cycle_days, note, created_by_user_id
    ) VALUES (
        v_org_id, p_branch_id, p_user_id, p_rules, p_effective_from, p_effective_to,
        p_pay_cycle_type, p_pay_cycle_days, p_note, auth.uid()
    )
    RETURNING id INTO v_id;

    RETURN v_id;
END;
$fn$;

COMMENT ON FUNCTION public.create_salary_rule(UUID, UUID, JSONB, DATE, DATE, TEXT, INT, TEXT) IS
    'Creates a salary rule for one person over one date range. Refuses before the branch''s own '
    'created_at, before an unacknowledged published payslip, and against an ambiguous overlap; '
    'auto-closes a single open-ended predecessor rule that starts earlier. Migration 039.';

REVOKE ALL ON FUNCTION public.create_salary_rule(UUID, UUID, JSONB, DATE, DATE, TEXT, INT, TEXT)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_salary_rule(UUID, UUID, JSONB, DATE, DATE, TEXT, INT, TEXT)
    TO authenticated;


CREATE OR REPLACE FUNCTION public.update_salary_rule(
    p_rule_id        UUID,
    p_rules          JSONB,
    p_effective_from DATE,
    p_effective_to   DATE DEFAULT NULL,
    p_pay_cycle_type TEXT DEFAULT 'NONE',
    p_pay_cycle_days INT  DEFAULT NULL,
    p_note           TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_org_id        UUID := public.current_org_id();
    v_row           public.staff_salary_rules;
    v_floor         DATE;
    v_overlap_count INT;
BEGIN
    IF NOT public.is_current_org_owner() THEN
        RAISE EXCEPTION 'ACCESS DENIED: only the salon owner can change someone''s pay.';
    END IF;

    SELECT * INTO v_row FROM public.staff_salary_rules
     WHERE id = p_rule_id AND org_id = v_org_id;
    IF v_row.id IS NULL THEN
        RAISE EXCEPTION 'NOT FOUND: no such salary rule.';
    END IF;

    IF public.salary_rule_range_is_locked(v_row.user_id, v_row.effective_from, v_row.effective_to) THEN
        RAISE EXCEPTION
            'LOCKED: payroll has already been published for part of this period, so this rule '
            'can''t be changed.';
    END IF;

    SELECT b.created_at::date INTO v_floor FROM public.branches b WHERE b.id = v_row.branch_id;
    IF p_effective_from < v_floor THEN
        RAISE EXCEPTION
            'TOO EARLY: this branch started using Hivance on %. A rule can''t start before that.',
            v_floor;
    END IF;

    IF p_effective_to IS NOT NULL AND p_effective_to < p_effective_from THEN
        RAISE EXCEPTION 'INVALID RANGE: the end date can''t be before the start date.';
    END IF;

    IF p_pay_cycle_type NOT IN ('NONE', 'CALENDAR_MONTH', 'FIXED_DAYS') THEN
        RAISE EXCEPTION 'INVALID PAY CYCLE: % is not a recognised cycle type.', p_pay_cycle_type;
    END IF;
    IF p_pay_cycle_type = 'FIXED_DAYS' AND (p_pay_cycle_days IS NULL OR p_pay_cycle_days <= 0) THEN
        RAISE EXCEPTION 'INVALID PAY CYCLE: a fixed-day cycle needs a positive number of days.';
    END IF;
    IF p_pay_cycle_type <> 'FIXED_DAYS' AND p_pay_cycle_days IS NOT NULL THEN
        RAISE EXCEPTION 'INVALID PAY CYCLE: cycle days only apply to a fixed-day cycle.';
    END IF;

    -- The PROPOSED range must not land on a published payslip either — an owner stretching an
    -- edit forward into now-published territory is the same problem as backdating into it.
    IF public.salary_rule_range_is_locked(v_row.user_id, p_effective_from, p_effective_to) THEN
        RAISE EXCEPTION
            'ALREADY PAID FOR: part of % to % already has a published payslip for this person.',
            p_effective_from, COALESCE(p_effective_to::text, 'present');
    END IF;

    SELECT count(*) INTO v_overlap_count
      FROM public.staff_salary_rules
     WHERE user_id = v_row.user_id
       AND id <> p_rule_id
       AND daterange(effective_from, effective_to, '[]')
           && daterange(p_effective_from, p_effective_to, '[]');
    IF v_overlap_count > 0 THEN
        RAISE EXCEPTION
            'OVERLAPPING RULE: this range overlaps % other rule(s) on file for this person.',
            v_overlap_count;
    END IF;

    UPDATE public.staff_salary_rules
       SET rules = p_rules,
           effective_from = p_effective_from,
           effective_to = p_effective_to,
           pay_cycle_type = p_pay_cycle_type,
           pay_cycle_days = p_pay_cycle_days,
           note = p_note
     WHERE id = p_rule_id;
END;
$fn$;

COMMENT ON FUNCTION public.update_salary_rule(UUID, JSONB, DATE, DATE, TEXT, INT, TEXT) IS
    'Edits a salary rule in place — content and/or dates. Refuses if the rule''s current range, '
    'or its proposed new range, overlaps a published payslip; identity columns are untouchable '
    '(section 5). Migration 039.';

REVOKE ALL ON FUNCTION public.update_salary_rule(UUID, JSONB, DATE, DATE, TEXT, INT, TEXT)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_salary_rule(UUID, JSONB, DATE, DATE, TEXT, INT, TEXT)
    TO authenticated;


-- ====================================================================================
-- SECTION 8 — RLS
-- ====================================================================================
-- Select/Insert/Delete are re-created rather than merely left alone because the OWNER check in
-- all three is switching from current_role_name() (the JWT claim, stale for up to 48h — see the
-- header) to is_current_org_owner() (037's live memberships check). Update is new. Delete is
-- widened with the same lock guard as Update — an unrestricted DELETE on a locked row would make
-- the lock meaningless.

DROP POLICY IF EXISTS "Salary_Rules_Select" ON public.staff_salary_rules;
CREATE POLICY "Salary_Rules_Select" ON public.staff_salary_rules FOR SELECT
    USING (
        org_id = public.current_org_id()
        AND (
              user_id = auth.uid()
              OR public.is_current_org_owner()
              OR (public.current_role_name() = 'MANAGER'
                  AND branch_id = public.current_branch_id())
            )
    );

DROP POLICY IF EXISTS "Salary_Rules_Insert" ON public.staff_salary_rules;
CREATE POLICY "Salary_Rules_Insert" ON public.staff_salary_rules FOR INSERT
    WITH CHECK (
        org_id = public.current_org_id()
        AND public.is_current_org_owner()
        AND created_by_user_id = auth.uid()
    );

DROP POLICY IF EXISTS "Salary_Rules_Update" ON public.staff_salary_rules;
CREATE POLICY "Salary_Rules_Update" ON public.staff_salary_rules FOR UPDATE
    USING (
        org_id = public.current_org_id()
        AND public.is_current_org_owner()
        AND NOT public.salary_rule_range_is_locked(user_id, effective_from, effective_to)
    )
    WITH CHECK (
        org_id = public.current_org_id()
        AND public.is_current_org_owner()
        AND NOT public.salary_rule_range_is_locked(user_id, effective_from, effective_to)
    );

DROP POLICY IF EXISTS "Salary_Rules_Delete" ON public.staff_salary_rules;
CREATE POLICY "Salary_Rules_Delete" ON public.staff_salary_rules FOR DELETE
    USING (
        org_id = public.current_org_id()
        AND public.is_current_org_owner()
        AND NOT public.salary_rule_range_is_locked(user_id, effective_from, effective_to)
    );


-- ====================================================================================
-- SECTION 9 — WHICH RULE IS IN FORCE (correctness fix, not just a column add)
-- ====================================================================================
-- The old "newest row at or before this date" resolution was correct only because a gap between
-- rows was impossible under the open-chain model. Now that a rule can be closed without an
-- immediate successor (someone leaves for two months, say), that same query would wrongly keep
-- returning the OLD rule forever. The fix is to also require the date be inside the row's own
-- range. Zero rows during a genuine gap is correct — every caller already treats that as
-- "unknown", never as zero pay (028's own rule).
--
-- RETURNS TABLE changes, so these must be dropped before being recreated.

DROP FUNCTION IF EXISTS public.get_effective_salary_rules(UUID, DATE);
CREATE FUNCTION public.get_effective_salary_rules(p_user_id UUID, p_as_of DATE DEFAULT CURRENT_DATE)
RETURNS TABLE (
    rules          JSONB,
    effective_from DATE,
    effective_to   DATE,
    pay_cycle_type TEXT,
    pay_cycle_days INT,
    note           TEXT
)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $fn$
    SELECT r.rules, r.effective_from, r.effective_to, r.pay_cycle_type, r.pay_cycle_days, r.note
      FROM public.staff_salary_rules r
     WHERE r.user_id = p_user_id
       AND r.effective_from <= p_as_of
       AND (r.effective_to IS NULL OR r.effective_to >= p_as_of)
     LIMIT 1
$fn$;

COMMENT ON FUNCTION public.get_effective_salary_rules(UUID, DATE) IS
    'The salary rule in force for this person on this date: the row whose [effective_from, '
    'effective_to] contains it (at most one, enforced by section 4''s non-overlap constraint). '
    'Zero rows when no rule covers this date — "unknown", never zero pay. Migration 039.';

DROP FUNCTION IF EXISTS public.get_my_salary_rules(DATE);
CREATE FUNCTION public.get_my_salary_rules(p_as_of DATE DEFAULT CURRENT_DATE)
RETURNS TABLE (
    rules          JSONB,
    effective_from DATE,
    effective_to   DATE,
    pay_cycle_type TEXT,
    pay_cycle_days INT,
    note           TEXT
)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $fn$
    SELECT * FROM public.get_effective_salary_rules(auth.uid(), p_as_of)
$fn$;

REVOKE ALL ON FUNCTION public.get_effective_salary_rules(UUID, DATE) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_my_salary_rules(DATE)             FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_effective_salary_rules(UUID, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_my_salary_rules(DATE)              TO authenticated;


-- ====================================================================================
-- SECTION 10 — PAY-CYCLE PRORATION ARITHMETIC
-- ====================================================================================
-- split_by_calendar_month splits a range at every calendar-month boundary it crosses, with each
-- piece's own day count — a segment spanning 20 Jul to 10 Aug is not "20 days of a 31-day month",
-- it is 12/31 of July plus 10/31 of August, computed and rounded separately, same discipline as
-- evaluate_salary_rules already uses ("round each step, sum the rounded steps").

CREATE OR REPLACE FUNCTION public.split_by_calendar_month(p_from DATE, p_to DATE)
RETURNS TABLE (piece_from DATE, piece_to DATE, month_days INT)
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $fn$
    SELECT GREATEST(m.month_start::date, p_from) AS piece_from,
           LEAST((m.month_start + INTERVAL '1 month - 1 day')::date, p_to) AS piece_to,
           extract(day FROM (m.month_start + INTERVAL '1 month - 1 day'))::int AS month_days
      FROM generate_series(
               date_trunc('month', p_from::timestamp),
               date_trunc('month', p_to::timestamp),
               interval '1 month'
           ) AS m(month_start)
     ORDER BY m.month_start
$fn$;

COMMENT ON FUNCTION public.split_by_calendar_month(DATE, DATE) IS
    'A date range split at every calendar-month boundary it crosses, with each piece''s own '
    'month length. Used by prorate_flat_base for CALENDAR_MONTH pay cycles. Migration 039.';

REVOKE ALL ON FUNCTION public.split_by_calendar_month(DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.split_by_calendar_month(DATE, DATE) TO authenticated;


-- prorate_flat_base is the single place that turns (amount, period, cycle) into a rupee figure.
-- NONE returns the amount untouched — byte-identical to every payslip computed before this
-- migration. This is deliberately separate from evaluate_salary_rules, which stays pure rule
-- arithmetic shared with the Rs.5,480 fixture; cycle proration is a property of WHEN a rule ran,
-- which evaluate_salary_rules is never told.
CREATE OR REPLACE FUNCTION public.prorate_flat_base(
    p_amount     NUMERIC,
    p_from       DATE,
    p_to         DATE,
    p_cycle_type TEXT,
    p_cycle_days INT
)
RETURNS NUMERIC
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_total NUMERIC;
BEGIN
    IF p_cycle_type IS NULL OR p_cycle_type = 'NONE' THEN
        RETURN round(p_amount, 2);
    ELSIF p_cycle_type = 'FIXED_DAYS' THEN
        RETURN round(p_amount * (p_to - p_from + 1)::numeric / p_cycle_days, 2);
    ELSIF p_cycle_type = 'CALENDAR_MONTH' THEN
        SELECT SUM(round(p_amount * (piece_to - piece_from + 1)::numeric / month_days, 2))
          INTO v_total
          FROM public.split_by_calendar_month(p_from, p_to);
        RETURN v_total;
    ELSE
        RAISE EXCEPTION 'UNSUPPORTED PAY CYCLE: %', p_cycle_type;
    END IF;
END;
$fn$;

COMMENT ON FUNCTION public.prorate_flat_base(NUMERIC, DATE, DATE, TEXT, INT) IS
    'A flat_base amount, prorated to how much of one pay cycle the given range actually covers. '
    'NONE returns the amount unchanged. Layers UNDER attendance proration (034), which is applied '
    'by compute_payroll on top of this function''s output. Migration 039.';

REVOKE ALL ON FUNCTION public.prorate_flat_base(NUMERIC, DATE, DATE, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prorate_flat_base(NUMERIC, DATE, DATE, TEXT, INT) TO authenticated;


-- ====================================================================================
-- SECTION 11 — get_salary_rule_segments, REWRITTEN AS A PLAIN SCAN
-- ====================================================================================
-- No more lead()-based inference (033) — effective_to is real and non-overlapping, so this is
-- just "every row whose range intersects the requested period", clipped to it.
--
-- RETURNS TABLE changes, so this must be dropped before being recreated.

DROP FUNCTION IF EXISTS public.get_salary_rule_segments(UUID, DATE, DATE);
CREATE FUNCTION public.get_salary_rule_segments(
    p_user_id UUID,
    p_from    DATE,
    p_to      DATE
)
RETURNS TABLE (
    segment_from   DATE,
    segment_to     DATE,
    effective_from DATE,
    effective_to   DATE,
    rules          JSONB,
    pay_cycle_type TEXT,
    pay_cycle_days INT
)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $fn$
    SELECT GREATEST(r.effective_from, p_from) AS segment_from,
           LEAST(COALESCE(r.effective_to, p_to), p_to) AS segment_to,
           r.effective_from, r.effective_to, r.rules, r.pay_cycle_type, r.pay_cycle_days
      FROM public.staff_salary_rules r
     WHERE r.user_id = p_user_id
       AND r.effective_from <= p_to
       AND (r.effective_to IS NULL OR r.effective_to >= p_from)
     ORDER BY r.effective_from
$fn$;

COMMENT ON FUNCTION public.get_salary_rule_segments(UUID, DATE, DATE) IS
    'The period split at every salary-rule boundary inside it, so a mid-period raise is paid '
    'from the date it took effect. Zero rows when no rule covers any of the period — "unknown", '
    'never zero pay. Migration 039 (simplified from 033 now that effective_to is real).';

REVOKE ALL ON FUNCTION public.get_salary_rule_segments(UUID, DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_salary_rule_segments(UUID, DATE, DATE) TO authenticated;


-- ====================================================================================
-- SECTION 12 — compute_payroll_core: CYCLE PRORATION + RULE-GAP DETECTION
-- ====================================================================================
-- Two additions to 033's function (renamed to compute_payroll_core by 034), same signature,
-- same authorization, same everything else:
--
--   1. Cycle-fraction proration on flat_base steps, applied to each segment right after
--      evaluate_salary_rules runs — UNDER, not instead of, the attendance factor
--      compute_payroll (034) still applies on top unmodified. NONE is a no-op, so every
--      existing rule (all backfilled to NONE) computes byte-identically to before this
--      migration.
--   2. rule_gap: dates inside the requested period covered by NO rule at all. This was
--      structurally impossible under the old open-chain model and becomes possible now that a
--      rule can be closed without an immediate successor. Distinct from anomalies.unmatched_*
--      (a rule existed but a line matched none of its groups) because "no rule existed" is a
--      strictly more severe fact.

CREATE OR REPLACE FUNCTION public.compute_payroll_core(
    p_user_id UUID,
    p_from    DATE,
    p_to      DATE
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_org_id    UUID := public.current_org_id();
    v_role      TEXT := public.current_role_name();
    v_branch_id UUID := public.current_branch_id();
    v_settings  public.salon_settings;
    v_seg       RECORD;
    v_lines     JSONB;
    v_eval      JSONB;
    v_segments  JSONB := '[]'::jsonb;
    v_steps     JSONB := '[]'::jsonb;
    v_all_lines JSONB := '[]'::jsonb;
    v_gross     NUMERIC := 0;
    v_any_rule  BOOLEAN := false;
    v_anom      JSONB;
    v_target_branch UUID;
    -- New for cycle proration
    v_new_steps    JSONB;
    v_step         JSONB;
    v_step_amount  NUMERIC;
    v_seg_total    NUMERIC;
    v_span_days    INT;
    -- New for gap detection
    v_gap_ranges  DATEMULTIRANGE;
    v_gap_r       DATERANGE;
    v_gap_days    INT := 0;
    v_gap_periods JSONB := '[]'::jsonb;
    v_gap_value   NUMERIC := 0;
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'NO CONTEXT: call set_user_context() first.';
    END IF;
    IF p_from IS NULL OR p_to IS NULL OR p_to < p_from THEN
        RAISE EXCEPTION 'INVALID RANGE: p_from must be on or before p_to.';
    END IF;

    -- ── Authorization: identical shape to get_staff_earnings (028) ───────────────────
    IF p_user_id <> auth.uid() THEN
        IF v_role = 'OWNER' THEN
            IF NOT EXISTS (
                SELECT 1 FROM public.memberships m
                 WHERE m.user_id = p_user_id AND m.org_id = v_org_id
            ) THEN
                RAISE EXCEPTION 'ACCESS DENIED: that person is not in your salon.';
            END IF;
        ELSIF v_role = 'MANAGER' THEN
            IF v_branch_id IS NULL OR NOT EXISTS (
                SELECT 1 FROM public.staff_branch_assignments a
                 WHERE a.user_id = p_user_id AND a.branch_id = v_branch_id
            ) THEN
                RAISE EXCEPTION 'ACCESS DENIED: that person does not work at this branch.';
            END IF;
        ELSE
            RAISE EXCEPTION 'ACCESS DENIED: you can only see your own pay.';
        END IF;
    END IF;

    v_target_branch := COALESCE(v_branch_id, (
        SELECT b.id FROM public.branches b WHERE b.org_id = v_org_id ORDER BY b.created_at LIMIT 1
    ));
    v_settings := public.resolve_salon_settings(v_target_branch);

    -- ── Per segment: the rule that applied, the work inside that span, cycle proration ─
    FOR v_seg IN
        SELECT * FROM public.get_salary_rule_segments(p_user_id, p_from, p_to)
    LOOP
        v_any_rule := true;

        SELECT COALESCE(jsonb_agg(jsonb_build_object(
                   'item_name', e.item_name,
                   'quantity',  e.quantity,
                   'value',     e.revenue,
                   'invoice_id', e.invoice_id,
                   'performed_at', e.performed_at
               ) ORDER BY e.performed_at), '[]'::jsonb)
          INTO v_lines
          FROM public.get_staff_earnings(p_user_id, v_seg.segment_from, v_seg.segment_to) e;

        v_eval := public.evaluate_salary_rules(v_seg.rules, v_lines);

        -- Cycle-fraction proration, flat_base only. NONE (every pre-existing rule) is a no-op:
        -- prorate_flat_base returns round(amount, 2) unchanged, so v_eval is left byte-identical.
        v_new_steps := '[]'::jsonb;
        v_seg_total := 0;
        v_span_days := v_seg.segment_to - v_seg.segment_from + 1;
        FOR v_step IN SELECT * FROM jsonb_array_elements(v_eval -> 'steps')
        LOOP
            IF v_step ->> 'kind' = 'flat_base' AND v_seg.pay_cycle_type <> 'NONE' THEN
                v_step_amount := public.prorate_flat_base(
                    (v_step ->> 'amount')::numeric, v_seg.segment_from, v_seg.segment_to,
                    v_seg.pay_cycle_type, v_seg.pay_cycle_days);
                v_step := v_step || jsonb_build_object(
                    'amount', v_step_amount,
                    'formula', (v_step ->> 'formula') || ' × ' || v_span_days::text || ' day(s) of a '
                        || CASE v_seg.pay_cycle_type
                               WHEN 'FIXED_DAYS' THEN v_seg.pay_cycle_days::text || '-day cycle'
                               ELSE 'calendar month'
                           END,
                    'cycle_type', v_seg.pay_cycle_type,
                    'cycle_prorated', true
                );
            ELSE
                v_step_amount := (v_step ->> 'amount')::numeric;
            END IF;
            v_new_steps := v_new_steps || jsonb_build_array(v_step);
            v_seg_total := v_seg_total + v_step_amount;
        END LOOP;
        v_eval := jsonb_build_object('steps', v_new_steps, 'total', round(v_seg_total, 2));

        v_segments := v_segments || jsonb_build_array(jsonb_build_object(
            'segment_from', v_seg.segment_from,
            'segment_to',   v_seg.segment_to,
            'effective_from', v_seg.effective_from,
            'rules', v_seg.rules,
            'pay_cycle_type', v_seg.pay_cycle_type,
            'pay_cycle_days', v_seg.pay_cycle_days,
            'line_count', jsonb_array_length(v_lines),
            'subtotal', v_eval -> 'total'
        ));

        v_steps := v_steps || (
            SELECT COALESCE(jsonb_agg(s || jsonb_build_object(
                       'segment_from', v_seg.segment_from,
                       'segment_to', v_seg.segment_to)), '[]'::jsonb)
              FROM jsonb_array_elements(v_eval -> 'steps') AS s
        );
        v_all_lines := v_all_lines || v_lines;
        v_gross := v_gross + COALESCE((v_eval ->> 'total')::numeric, 0);
    END LOOP;

    -- ── Anomalies: what must be disclosed alongside the figure ──────────────────────
    SELECT jsonb_build_object(
               'line_discount_total',      COALESCE(SUM(le.line_discount), 0),
               'bill_discount_share_total',COALESCE(SUM(le.bill_discount_share), 0),
               'tax_total',                COALESCE(SUM(le.tax_amount), 0),
               'rate_card_total',          COALESCE(SUM(le.rate_card_value), 0),
               'no_rate_card_lines',       COALESCE(SUM(CASE WHEN le.is_custom_line THEN 1 ELSE 0 END), 0),
               'price_deviations',         COALESCE(jsonb_agg(jsonb_build_object(
                                               'item_name', le.item_name,
                                               'billed_at', le.unit_price,
                                               'rate_card', le.catalog_price
                                           )) FILTER (WHERE le.price_deviates), '[]'::jsonb)
           )
      INTO v_anom
      FROM public.line_economics le
     WHERE le.staff_user_id = p_user_id
       AND le.status = 'COMPLETED'
       AND le.created_at >= (p_from::timestamp AT TIME ZONE public.org_timezone(v_org_id, v_target_branch))
       AND le.created_at <  ((p_to + 1)::timestamp AT TIME ZONE public.org_timezone(v_org_id, v_target_branch));

    v_anom := v_anom || (
        SELECT jsonb_build_object(
                   'unmatched_lines', COALESCE(jsonb_agg(jsonb_build_object(
                       'item_name', l ->> 'item_name',
                       'quantity',  l ->> 'quantity',
                       'value',     l ->> 'value')), '[]'::jsonb),
                   'unmatched_count', count(*),
                   'unmatched_value', COALESCE(SUM((l ->> 'value')::numeric), 0)
               )
          FROM jsonb_array_elements(v_all_lines) AS l
         WHERE NOT EXISTS (
            SELECT 1
              FROM jsonb_array_elements(v_segments) AS seg,
                   jsonb_array_elements(seg -> 'rules') AS r
             WHERE r ? 'group'
               AND position(lower(btrim(r ->> 'group'))
                            in lower(COALESCE(l ->> 'item_name', ''))) > 0
         )
    );

    -- ── Rule gaps: dates in [p_from, p_to] with no covering rule row at all ──────────
    SELECT COALESCE(
               datemultirange(daterange(p_from, p_to, '[]')) - COALESCE(rg.covered, '{}'::datemultirange),
               datemultirange(daterange(p_from, p_to, '[]'))
           )
      INTO v_gap_ranges
      FROM (
          SELECT range_agg(daterange(segment_from, segment_to, '[]')) AS covered
            FROM public.get_salary_rule_segments(p_user_id, p_from, p_to)
      ) rg;

    IF NOT isempty(v_gap_ranges) THEN
        FOR v_gap_r IN SELECT * FROM unnest(v_gap_ranges)
        LOOP
            v_gap_days := v_gap_days + (upper(v_gap_r) - lower(v_gap_r));
            v_gap_periods := v_gap_periods || jsonb_build_array(jsonb_build_object(
                'gap_from', lower(v_gap_r), 'gap_to', upper(v_gap_r) - 1));
            SELECT v_gap_value + COALESCE(SUM(e.revenue), 0) INTO v_gap_value
              FROM public.get_staff_earnings(p_user_id, lower(v_gap_r), upper(v_gap_r) - 1) e;
        END LOOP;
    END IF;

    v_anom := v_anom || jsonb_build_object(
        'rule_gap', jsonb_build_object(
            'gap_days', v_gap_days,
            'gap_periods', v_gap_periods,
            'gap_value', round(v_gap_value, 2)
        )
    );

    RETURN jsonb_build_object(
        'user_id', p_user_id,
        'period_from', p_from,
        'period_to', p_to,
        'has_rule', v_any_rule,
        'rules_snapshot', v_segments,
        'lines_snapshot', v_all_lines,
        'steps_snapshot', v_steps,
        'anomalies', COALESCE(v_anom, '{}'::jsonb),
        'settings_snapshot', jsonb_build_object(
            'discount_policy', v_settings.discount_policy,
            'tax_enabled', v_settings.tax_enabled,
            'base_proration', v_settings.base_proration
        ),
        'gross_amount', CASE WHEN v_any_rule THEN round(v_gross, 2) ELSE NULL END,
        'line_count', jsonb_array_length(v_all_lines)
    );
END;
$fn$;

COMMENT ON FUNCTION public.compute_payroll_core(UUID, DATE, DATE) IS
    'Migration 033''s payslip computation, now with pay-cycle proration on flat_base steps '
    '(prorate_flat_base; a NONE cycle is a no-op, so pre-existing rules are unaffected) and '
    'anomalies.rule_gap for dates with no covering rule at all. Attendance-unaware — callers '
    'should use compute_payroll(), which wraps this. Migrations 033, 034, 039.';

REVOKE ALL ON FUNCTION public.compute_payroll_core(UUID, DATE, DATE) FROM PUBLIC, anon, authenticated;


-- ====================================================================================
-- SECTION 13 — finalise_payroll_run: RULE GAPS MUST BE ACKNOWLEDGED TOO
-- ====================================================================================
-- Same shape as gate (3) already does for unmatched work, and deliberately reuses the same
-- p_accept_unmatched flag rather than adding a second one: both are "money earned with no rule
-- backing it", and asking the owner to tick two near-identical boxes buys nothing.

CREATE OR REPLACE FUNCTION public.finalise_payroll_run(
    p_run_id            UUID,
    p_accept_unmatched  BOOLEAN DEFAULT false
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_run       public.payroll_runs;
    v_today     DATE;
    v_steps_sum NUMERIC;
    v_unmatched INTEGER;
    v_value     NUMERIC;
    v_gap_days  INTEGER;
    v_gap_value NUMERIC;
BEGIN
    IF public.current_role_name() <> 'OWNER' THEN
        RAISE EXCEPTION 'ACCESS DENIED: only the salon owner can publish a payslip.';
    END IF;

    SELECT * INTO v_run FROM public.payroll_runs
     WHERE id = p_run_id AND org_id = public.current_org_id();
    IF v_run.id IS NULL THEN
        RAISE EXCEPTION 'NOT FOUND: no such payroll run.';
    END IF;
    IF v_run.status <> 'DRAFT' THEN
        RAISE EXCEPTION 'ALREADY PUBLISHED: this payslip is %.', v_run.status;
    END IF;

    v_today := (NOW() AT TIME ZONE public.org_timezone(v_run.org_id, v_run.branch_id))::date;
    IF v_run.period_to >= v_today THEN
        RAISE EXCEPTION
            'PERIOD NOT CLOSED: % has not finished yet (today is % at this salon). Work done '
            'before it ends would have nowhere to go.',
            v_run.period_to, v_today;
    END IF;

    SELECT COALESCE(SUM((s ->> 'amount')::numeric), 0) INTO v_steps_sum
      FROM jsonb_array_elements(v_run.steps_snapshot) AS s;

    IF round(v_steps_sum, 2) <> round(v_run.gross_amount, 2) THEN
        RAISE EXCEPTION
            'DOES NOT RECONCILE: the steps add up to % but the gross says %. Re-draft this run.',
            round(v_steps_sum, 2), round(v_run.gross_amount, 2);
    END IF;
    IF round(v_run.net_amount, 2)
       <> round(v_run.gross_amount + v_run.adjustments_total, 2) THEN
        RAISE EXCEPTION
            'DOES NOT RECONCILE: net % is not gross % plus adjustments %.',
            v_run.net_amount, v_run.gross_amount, v_run.adjustments_total;
    END IF;

    v_unmatched := COALESCE((v_run.anomalies ->> 'unmatched_count')::integer, 0);
    v_value     := COALESCE((v_run.anomalies ->> 'unmatched_value')::numeric, 0);
    IF v_unmatched > 0 AND NOT p_accept_unmatched THEN
        RAISE EXCEPTION
            'UNMATCHED WORK: % service line(s) worth % matched no pay rule and earned nothing. '
            'Either add a rule for them or confirm that is correct — pass p_accept_unmatched to '
            'confirm.',
            v_unmatched, v_value;
    END IF;

    -- New in 039: a rule gap is money earned with no rule on file at all — a more severe
    -- version of the same problem, so it shares the same acknowledgment flag.
    v_gap_days  := COALESCE((v_run.anomalies -> 'rule_gap' ->> 'gap_days')::integer, 0);
    v_gap_value := COALESCE((v_run.anomalies -> 'rule_gap' ->> 'gap_value')::numeric, 0);
    IF v_gap_days > 0 AND NOT p_accept_unmatched THEN
        RAISE EXCEPTION
            'RULE GAP: % day(s) worth % had no salary rule on file at all and earned nothing. '
            'Either backdate a rule to cover them or confirm that is correct — pass '
            'p_accept_unmatched to confirm.',
            v_gap_days, v_gap_value;
    END IF;

    UPDATE public.payroll_runs
       SET status = 'FINALISED',
           finalised_at = NOW(),
           finalised_by_user_id = auth.uid()
     WHERE id = p_run_id;
END;
$fn$;

COMMENT ON FUNCTION public.finalise_payroll_run(UUID, BOOLEAN) IS
    'Publishes a DRAFT payslip. Refuses an open period, a run whose steps do not sum to its '
    'gross, or unacknowledged unmatched work or rule gaps. OWNER only. Migrations 033, 039.';

REVOKE ALL ON FUNCTION public.finalise_payroll_run(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finalise_payroll_run(UUID, BOOLEAN) TO authenticated;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- See scripts/validate_migration_039.py for the automated version (rolls back unless --apply).
-- The assertions that matter:
--
-- 1. NON-REGRESSION, the gate above all others. Every existing rule is backfilled to
--    pay_cycle_type = 'NONE'. compute_payroll_core for a person with a pre-existing rule must
--    return the exact same gross_amount and steps_snapshot amounts as before this migration,
--    for any period — including one that does not align to a calendar month.
--
-- 2. FIXED_DAYS proration. A rule {flat_base 6000}, pay_cycle_type FIXED_DAYS, pay_cycle_days 30,
--    computed over a 15-day segment -> base step amount 3000.00 (factor exactly 0.5).
--
-- 3. CALENDAR_MONTH proration across a boundary. Same rule, CALENDAR_MONTH, computed over 20 Jul
--    to 10 Aug -> base = round(6000 * 12/31, 2) + round(6000 * 10/31, 2), each piece rounded
--    before summing.
--
-- 4. LOCKING. Create a rule, finalise a payroll run covering part of its range, then:
--      SELECT update_salary_rule(...);   -- expect LOCKED
--      DELETE FROM staff_salary_rules WHERE id = '<that rule>';  -- expect 0 rows (RLS)
--
-- 5. AUTO-CLOSE. Person has one open-ended rule from 1 Jan. create_salary_rule for the same
--    person from 1 Aug: the January rule's effective_to must become 31 Jul, and the two rows
--    must not violate the non-overlap constraint.
--
-- 6. AUTO-CLOSE REFUSAL. Same setup, but a payroll run is already FINALISED for 1-15 Aug.
--    create_salary_rule from 1 Aug must raise ALREADY PAID FOR and must NOT have modified the
--    January rule's effective_to.
--
-- 7. FLOOR. create_salary_rule with p_effective_from before the branch's created_at must raise
--    TOO EARLY.
--
-- 8. RULE GAP. Close a rule with no successor, then compute_payroll_core across the gap ->
--    anomalies.rule_gap.gap_days > 0, and finalise_payroll_run on a draft covering it refuses
--    until p_accept_unmatched => true.
--
-- 9. THE SHARED FIXTURE STILL HOLDS. evaluate_salary_rules (untouched by this migration) must
--    still return 5480 for doc 07 §6's example, confirming this migration did not perturb the
--    pure arithmetic four other implementations are verified against.
-- ====================================================================================
