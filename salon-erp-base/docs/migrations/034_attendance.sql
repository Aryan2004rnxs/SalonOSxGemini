-- ====================================================================================
-- MIGRATION 034 — ATTENDANCE, AND BASE-SALARY PRORATION
-- ====================================================================================
-- WHY THIS IS LAST, DELIBERATELY
-- ====================================================================================
-- `public.attendance_logs` already exists in this database. It has ZERO rows, zero references
-- anywhere in the codebase, and the shape of a punch clock (org, branch, user, log_type,
-- timestamp).
--
-- That empty table is the argument for sequencing attendance last: a table with no consumer
-- collects nothing. Had this shipped before payroll existed, nobody would have marked attendance
-- reliably, and the first payroll run would have been computed against months of unusable data.
-- Now there is something that reads it, so marking it has a visible consequence.
--
-- ====================================================================================
-- WHY NOT BUILD ON attendance_logs
-- ====================================================================================
-- A punch clock is the wrong primitive for a salon. Missed clock-outs dominate: somebody forgets,
-- somebody punches from home, somebody's shift ends while they are finishing a customer. You then
-- spend all your time on exception handling and still cannot answer "was she here on the 12th?".
--
-- Day STATUS answers that directly, and it is five seconds of work: the owner taps a grid. So this
-- adds `attendance_days` alongside rather than reinterpreting punches into days.
-- `attendance_logs` is left untouched and marked deprecated.
--
-- ====================================================================================
-- WHAT ATTENDANCE CAN AND CANNOT AFFECT
-- ====================================================================================
--     flat_base          affected — proration is the entire point
--     per_item           NOT affected
--     percent_of_value   NOT affected
--
-- Commission derives from invoices, which already record what was performed. If Rahul did 24
-- haircuts, he did them, and his attendance adds nothing to that fact. So this migration touches
-- exactly one of the three rule kinds, which is what makes it safe to add after payroll shipped.
--
-- ====================================================================================
-- THE RULE THAT MATTERS MOST: MISSING ATTENDANCE IS NOT ABSENCE
-- ====================================================================================
-- A day with no row means UNKNOWN, never absent. Treating absence as the default would mean the
-- first payroll run after enabling attendance paid everybody a base of zero — a wrong number
-- delivered confidently, which is the failure this whole body of work exists to remove.
--
-- So proration only applies when the period's attendance is COMPLETE. Incomplete coverage pays
-- the full base and says so, in `anomalies.attendance`. Refusing to prorate is recoverable;
-- prorating against half the data is not.
--
-- Proration is also OFF by default (`salon_settings.base_proration`, migration 032). Plenty of
-- salons track attendance for discipline and still pay the full base — deducting from it is a
-- separate decision the owner has to make on purpose.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Requires 032 and 033.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — THE TABLE
-- ====================================================================================

CREATE TABLE IF NOT EXISTS public.attendance_days (
    id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id    UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    user_id   UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,

    work_date DATE NOT NULL,
    -- PRESENT / HALF_DAY / ABSENT           what happened
    -- PAID_LEAVE / UNPAID_LEAVE            authorised, and whether it pays
    -- WEEKLY_OFF / HOLIDAY                 not a working day at all, so it leaves the expected
    --                                      count rather than counting as an absence
    status TEXT NOT NULL,

    marked_by_user_id UUID NOT NULL REFERENCES public.users(id),
    marked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    note TEXT,

    CONSTRAINT attendance_days_status CHECK (status IN (
        'PRESENT', 'HALF_DAY', 'ABSENT', 'PAID_LEAVE', 'UNPAID_LEAVE', 'WEEKLY_OFF', 'HOLIDAY'
    )),
    CONSTRAINT attendance_days_note_len CHECK (note IS NULL OR length(note) <= 300),
    -- One status per person per day. Re-marking a day UPSERTs onto this, which is what makes
    -- correcting a mistake ("no, she was here") a normal action rather than a duplicate row.
    CONSTRAINT attendance_days_one_per_day UNIQUE (user_id, work_date)
);

COMMENT ON TABLE public.attendance_days IS
    'One row per person per day. Day STATUS, not punches — a salon''s missed clock-outs dominate a '
    'punch clock. Consumed only by base-salary proration in compute_payroll(); commission is '
    'unaffected because it derives from invoices. Migration 034.';

COMMENT ON TABLE public.attendance_logs IS
    'DEPRECATED (migration 034). A punch-clock event log that was never written to (0 rows) and '
    'never read. Use attendance_days, which records day status directly. Retained only so any '
    'external reader keeps parsing.';

CREATE INDEX IF NOT EXISTS idx_attendance_person_date
    ON public.attendance_days (user_id, work_date DESC);
CREATE INDEX IF NOT EXISTS idx_attendance_branch_date
    ON public.attendance_days (branch_id, work_date DESC);


-- ====================================================================================
-- SECTION 2 — RLS
-- ====================================================================================
-- Read your own always: whether you were marked absent on a day you worked is not a secret from
-- you, it is the thing most likely to be wrong. OWNER org-wide, MANAGER their branch.
-- Write: OWNER and MANAGER — unlike pay, marking a register is a daily operational act and the
-- person running the floor is the one who knows.

ALTER TABLE public.attendance_days ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Attendance_Select" ON public.attendance_days;
DROP POLICY IF EXISTS "Attendance_Write" ON public.attendance_days;
DROP POLICY IF EXISTS "Attendance_Update" ON public.attendance_days;
DROP POLICY IF EXISTS "Attendance_Delete" ON public.attendance_days;

CREATE POLICY "Attendance_Select" ON public.attendance_days FOR SELECT
    USING (
        org_id = public.current_org_id()
        AND (
              user_id = auth.uid()
              OR public.current_role_name() = 'OWNER'
              OR (public.current_role_name() = 'MANAGER'
                  AND branch_id = public.current_branch_id())
            )
    );

CREATE POLICY "Attendance_Write" ON public.attendance_days FOR INSERT
    WITH CHECK (
        org_id = public.current_org_id()
        AND public.current_role_name() IN ('OWNER', 'MANAGER')
        AND marked_by_user_id = auth.uid()
    );

CREATE POLICY "Attendance_Update" ON public.attendance_days FOR UPDATE
    USING      (org_id = public.current_org_id()
                AND public.current_role_name() IN ('OWNER', 'MANAGER'))
    WITH CHECK (org_id = public.current_org_id()
                AND public.current_role_name() IN ('OWNER', 'MANAGER'));

CREATE POLICY "Attendance_Delete" ON public.attendance_days FOR DELETE
    USING (org_id = public.current_org_id()
           AND public.current_role_name() IN ('OWNER', 'MANAGER'));


-- ====================================================================================
-- SECTION 3 — WHAT A PERIOD'S ATTENDANCE ADDS UP TO
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.attendance_summary(
    p_user_id UUID,
    p_from    DATE,
    p_to      DATE
)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $fn$
    WITH calendar AS (
        SELECT d::date AS work_date FROM generate_series(p_from, p_to, interval '1 day') AS d
    ),
    marked AS (
        SELECT c.work_date, a.status
          FROM calendar c
          LEFT JOIN public.attendance_days a
                 ON a.user_id = p_user_id AND a.work_date = c.work_date
    )
    SELECT jsonb_build_object(
        'days_in_period', (SELECT count(*) FROM calendar),
        'days_marked',    (SELECT count(*) FROM marked WHERE status IS NOT NULL),
        'days_unmarked',  (SELECT count(*) FROM marked WHERE status IS NULL),
        -- WEEKLY_OFF and HOLIDAY are not working days, so they leave the denominator rather than
        -- counting against somebody.
        'expected_days',  (SELECT count(*) FROM marked
                            WHERE status IS NOT NULL
                              AND status NOT IN ('WEEKLY_OFF', 'HOLIDAY')),
        'present_equivalent', (SELECT COALESCE(SUM(
                                  CASE status
                                    WHEN 'PRESENT'      THEN 1.0
                                    WHEN 'HALF_DAY'     THEN 0.5
                                    WHEN 'PAID_LEAVE'   THEN 1.0
                                    ELSE 0.0              -- ABSENT, UNPAID_LEAVE
                                  END), 0)
                                FROM marked
                               WHERE status IS NOT NULL
                                 AND status NOT IN ('WEEKLY_OFF', 'HOLIDAY')),
        -- The gate. Every day in the period must have a status before a base can be reduced.
        'complete', (SELECT count(*) = 0 FROM marked WHERE status IS NULL),
        'by_status', (SELECT COALESCE(jsonb_object_agg(status, n), '{}'::jsonb)
                        FROM (SELECT status, count(*) AS n FROM marked
                               WHERE status IS NOT NULL GROUP BY status) t)
    )
$fn$;

COMMENT ON FUNCTION public.attendance_summary(UUID, DATE, DATE) IS
    'Attendance for a period as {days_in_period, days_marked, days_unmarked, expected_days, '
    'present_equivalent, complete, by_status}. `complete` is false whenever ANY day is unmarked — '
    'proration must not run on partial data, because a missing day means unknown, not absent. '
    'Migration 034.';

REVOKE ALL ON FUNCTION public.attendance_summary(UUID, DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attendance_summary(UUID, DATE, DATE) TO authenticated;


-- ====================================================================================
-- SECTION 3b — WHICH BRANCH IS A PERSON'S PAY FILED AGAINST  (fixes a bug in 033)
-- ====================================================================================
-- 033's create_payroll_draft resolved this with:
--
--     (SELECT a.branch_id FROM staff_branch_assignments a WHERE a.user_id = p_user_id LIMIT 1)
--
-- No ORDER BY and, worse, NO ORG FILTER. Writing this migration's validation surfaced it: the
-- staff member used as a fixture has FIVE assignment rows across different branches, so `LIMIT 1`
-- returned an arbitrary one — and for a person who works at more than one salon it could return
-- ANOTHER ORG'S branch entirely.
--
-- Two consequences, both real:
--   * `payroll_runs.branch_id` has an FK to branches but nothing tying it to `org_id`, so a
--     payslip could be filed against a branch outside the salon that created it. RLS still keeps
--     reads inside the org, but the MANAGER branch-scoped policy would then behave unpredictably.
--   * The proration and discount policy are read per branch, so it would apply another salon's
--     settings — which is how somebody's base gets prorated by a rule their owner never set.
--
-- Deterministic and org-scoped, in the order that matches intent: the branch the owner is actually
-- standing in, else the person's earliest assignment WITHIN THIS ORG, else the org's first branch.
CREATE OR REPLACE FUNCTION public.payroll_branch_for(p_user_id UUID, p_org_id UUID)
RETURNS UUID
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $fn$
    SELECT COALESCE(
        -- 1. The current branch, but only if this person actually works there.
        (SELECT b.id
           FROM public.branches b
           JOIN public.staff_branch_assignments a
                 ON a.branch_id = b.id AND a.user_id = p_user_id
          WHERE b.org_id = p_org_id
            AND b.id = public.current_branch_id()
          LIMIT 1),
        -- 2. Their earliest assignment inside this org. ORDER BY, so re-running is identical.
        (SELECT b.id
           FROM public.branches b
           JOIN public.staff_branch_assignments a
                 ON a.branch_id = b.id AND a.user_id = p_user_id
          WHERE b.org_id = p_org_id
          ORDER BY b.created_at, b.id
          LIMIT 1),
        -- 3. No assignment recorded at all — file it against the salon's first branch.
        (SELECT b.id FROM public.branches b
          WHERE b.org_id = p_org_id ORDER BY b.created_at, b.id LIMIT 1)
    )
$fn$;

COMMENT ON FUNCTION public.payroll_branch_for(UUID, UUID) IS
    'The branch a person''s pay belongs to, deterministically and always within the given org. '
    'Replaces an unordered, un-org-filtered LIMIT 1 in migration 033 that could return another '
    'salon''s branch for someone assigned to more than one. Migration 034.';

REVOKE ALL ON FUNCTION public.payroll_branch_for(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.payroll_branch_for(UUID, UUID) TO authenticated;

-- 033's draft creator, repointed at the helper. Signature unchanged, so CREATE OR REPLACE is
-- enough and its grants survive.
CREATE OR REPLACE FUNCTION public.create_payroll_draft(
    p_user_id UUID,
    p_from    DATE,
    p_to      DATE
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_org_id UUID := public.current_org_id();
    v_snap   JSONB;
    v_branch UUID;
    v_id     UUID;
    v_gross  NUMERIC;
BEGIN
    IF public.current_role_name() <> 'OWNER' THEN
        RAISE EXCEPTION 'ACCESS DENIED: only the salon owner can create a payroll run.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.payroll_runs r
         WHERE r.user_id = p_user_id
           AND r.status IN ('FINALISED', 'PAID')
           AND daterange(r.period_from, r.period_to, '[]') && daterange(p_from, p_to, '[]')
    ) THEN
        RAISE EXCEPTION
            'ALREADY PAID FOR: part of % to % is inside a payslip that has already been '
            'published. Pick a range that starts after it, or put the difference on the next '
            'period as a CORRECTION.',
            p_from, p_to;
    END IF;

    v_snap := public.compute_payroll(p_user_id, p_from, p_to);

    IF NOT (v_snap ->> 'has_rule')::boolean THEN
        RAISE EXCEPTION
            'NO SALARY RULE: nobody has recorded how this person is paid, so there is no figure '
            'to draft. Set it under Salaries & commission first.';
    END IF;

    v_branch := public.payroll_branch_for(p_user_id, v_org_id);
    v_gross  := COALESCE((v_snap ->> 'gross_amount')::numeric, 0);

    DELETE FROM public.payroll_runs
     WHERE user_id = p_user_id AND period_from = p_from AND period_to = p_to
       AND status = 'DRAFT';

    INSERT INTO public.payroll_runs (
        org_id, branch_id, user_id, period_from, period_to, status,
        rules_snapshot, lines_snapshot, steps_snapshot, anomalies, settings_snapshot,
        gross_amount, adjustments_total, net_amount, created_by_user_id
    ) VALUES (
        v_org_id, v_branch, p_user_id, p_from, p_to, 'DRAFT',
        v_snap -> 'rules_snapshot', v_snap -> 'lines_snapshot', v_snap -> 'steps_snapshot',
        v_snap -> 'anomalies', v_snap -> 'settings_snapshot',
        v_gross, 0, v_gross, auth.uid()
    )
    RETURNING id INTO v_id;

    RETURN v_id;
END;
$fn$;


-- ====================================================================================
-- SECTION 4 — PRORATION, FOLDED INTO compute_payroll
-- ====================================================================================
-- This is the ONE part of 034 that is not purely additive: compute_payroll() gains a wrapper.
--
-- 033's function is RENAMED to compute_payroll_core rather than having its body copied here. A
-- copy would mean two 150-line definitions of the same computation drifting apart — the exact
-- problem the whole line_economics/one-definition effort exists to remove. ALTER FUNCTION ...
-- RENAME TO moves it intact, grants and all, and the new compute_payroll wraps it.
--
-- The new behaviour is inert until an owner turns `base_proration` on: with it off (the default,
-- and every salon today) the wrapper returns 033's output with only an explanatory
-- `anomalies.attendance` block added. The validation script asserts that rather than assuming it.
--
-- Proration is applied to the STEPS after evaluate_salary_rules has run, never inside it. That
-- function stays pure — rules and lines in, arithmetic out — because it is the piece shared with
-- the Rs.5,480 fixture that keeps four implementations honest. Attendance is not arithmetic about
-- services; it is a modifier on one rule kind, and it belongs where the period is known.

-- Idempotent: after the first run compute_payroll_core exists and compute_payroll is already the
-- wrapper, so the rename must not be attempted again.
DO $$
BEGIN
    IF to_regprocedure('public.compute_payroll_core(uuid,date,date)') IS NULL THEN
        ALTER FUNCTION public.compute_payroll(UUID, DATE, DATE) RENAME TO compute_payroll_core;
    END IF;
END $$;

COMMENT ON FUNCTION public.compute_payroll_core(UUID, DATE, DATE) IS
    'Migration 033''s payslip computation: authorization, rule segments, earnings, anomalies. '
    'Attendance-unaware. Callers should use compute_payroll(), which wraps this and applies base '
    'proration — this one is exposed only so the wrapper can reach it. Migration 034.';

-- Callers go through the wrapper, so the core does not need to be reachable from PostgREST. The
-- wrapper is SECURITY DEFINER and can call it regardless.
REVOKE ALL ON FUNCTION public.compute_payroll_core(UUID, DATE, DATE) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.compute_payroll(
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
    v_base      JSONB;
    v_settings  public.salon_settings;
    v_att       JSONB;
    v_factor    NUMERIC;
    v_steps     JSONB := '[]'::jsonb;
    v_step      JSONB;
    v_gross     NUMERIC := 0;
    v_amount    NUMERIC;
    v_branch    UUID;
    v_prorated  BOOLEAN := false;
BEGIN
    -- Everything 033 already did, unchanged: authorization, segments, earnings, anomalies.
    v_base := public.compute_payroll_core(p_user_id, p_from, p_to);

    IF NOT (v_base ->> 'has_rule')::boolean THEN
        RETURN v_base;
    END IF;

    -- Deterministic and org-scoped; see section 3b for what this replaces and why it mattered.
    v_branch := public.payroll_branch_for(p_user_id, public.current_org_id());
    v_settings := public.resolve_salon_settings(v_branch);
    v_att := public.attendance_summary(p_user_id, p_from, p_to);

    -- Three conditions, all required. Any one missing pays the full base.
    IF v_settings.base_proration
       AND (v_att ->> 'complete')::boolean
       AND COALESCE((v_att ->> 'expected_days')::numeric, 0) > 0
    THEN
        v_factor := (v_att ->> 'present_equivalent')::numeric
                    / (v_att ->> 'expected_days')::numeric;
        v_prorated := true;
    ELSE
        v_factor := 1;
    END IF;

    IF NOT v_prorated THEN
        -- Nothing to change. Return 033's answer with the attendance context attached, so the
        -- screen can explain WHY the base was not prorated instead of leaving it unexplained.
        RETURN jsonb_set(
            v_base, '{anomalies,attendance}',
            v_att || jsonb_build_object(
                'prorated', false,
                'reason', CASE
                    WHEN NOT v_settings.base_proration THEN 'proration_off'
                    WHEN NOT (v_att ->> 'complete')::boolean THEN 'attendance_incomplete'
                    ELSE 'no_working_days_marked'
                END)
        );
    END IF;

    FOR v_step IN SELECT * FROM jsonb_array_elements(v_base -> 'steps_snapshot')
    LOOP
        IF v_step ->> 'kind' = 'flat_base' THEN
            v_amount := round((v_step ->> 'amount')::numeric * v_factor, 2);
            v_step := v_step || jsonb_build_object(
                'amount', v_amount,
                -- The formula carries the proration so the payslip explains itself: a stylist
                -- seeing a smaller base than they expected can read why without asking.
                'formula', (v_step ->> 'formula')
                           || ' × ' || trim_scale((v_att ->> 'present_equivalent')::numeric)::text
                           || '/' || (v_att ->> 'expected_days')
                           || ' days present',
                'prorated', true
            );
        ELSE
            v_amount := (v_step ->> 'amount')::numeric;
        END IF;
        v_steps := v_steps || jsonb_build_array(v_step);
        v_gross := v_gross + v_amount;
    END LOOP;

    RETURN v_base
        || jsonb_build_object('steps_snapshot', v_steps, 'gross_amount', round(v_gross, 2))
        || jsonb_build_object('anomalies',
             (v_base -> 'anomalies') || jsonb_build_object('attendance',
                 v_att || jsonb_build_object('prorated', true, 'factor', round(v_factor, 4))));
END;
$fn$;

COMMENT ON FUNCTION public.compute_payroll(UUID, DATE, DATE) IS
    'The whole payslip for one person over one range, without writing. Prorates flat_base by '
    'attendance ONLY when the branch has base_proration on AND every day in the period is marked '
    '— a missing day is unknown, not absent. Commission is never prorated. Migrations 033, 034.';

REVOKE ALL ON FUNCTION public.compute_payroll(UUID, DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.compute_payroll(UUID, DATE, DATE) TO authenticated;


-- ====================================================================================
-- VERIFICATION — scripts/validate_migration_034.py runs this in a rolled-back transaction.
--
-- 1. NON-REGRESSION, the gate that matters. With base_proration off (every salon today),
--    compute_payroll must return the same gross_amount and the same steps as before 034.
--
-- 2. MISSING ATTENDANCE IS NOT ABSENCE. base_proration ON, no attendance rows at all:
--      expect prorated=false, reason='attendance_incomplete', and the FULL base.
--
-- 3. PARTIAL ATTENDANCE STILL PAYS IN FULL. Mark 5 of 30 days:
--      expect complete=false, prorated=false, full base.
--
-- 4. COMPLETE ATTENDANCE PRORATES. Mark every day of a 10-day period: 8 PRESENT, 1 HALF_DAY,
--    1 ABSENT -> expected_days 10, present_equivalent 8.5, base × 0.85.
--
-- 5. WEEKLY_OFF LEAVES THE DENOMINATOR. 10 days, 2 WEEKLY_OFF, 8 PRESENT ->
--      expected_days 8, present_equivalent 8, factor 1.0, full base.
--
-- 6. COMMISSION IS NEVER TOUCHED. The per_item and percent_of_value steps must be identical with
--    and without proration.
--
-- 7. PAID_LEAVE pays, UNPAID_LEAVE does not.
--
-- 8. RLS: a staff member reads their OWN attendance and not a colleague's; a MANAGER may mark it;
--    a STAFF member may not.
-- ====================================================================================
