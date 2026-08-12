-- ====================================================================================
-- MIGRATION 033 — PAYROLL: FROZEN SNAPSHOTS OVER ARBITRARY DATE RANGES
-- ====================================================================================
-- ADDITIVE ONLY. This migration creates new objects and modifies nothing that exists — no
-- column is altered, no function is replaced, no trigger is attached to an existing table. So
-- it cannot change the behaviour of billing, finance, the AI or any current screen. The only way
-- it affects a salon is if somebody opens the payroll screen.
--
-- ====================================================================================
-- WHY A SNAPSHOT AND NOT A QUERY
-- ====================================================================================
-- A payslip has to keep saying what it said. Compute it on open and editing a July invoice in
-- August silently changes July's payslip — the stylist saw Rs.8,000 last week and Rs.7,800 today,
-- with no event to point at. Migration 028 made salary RULES insert-only for exactly this reason
-- ("a pay figure that moves after the fact is not a pay figure"); this is the same principle
-- applied one layer later, to the OUTPUT.
--
-- So `payroll_runs` stores the ANSWER, not the inputs. `rules_snapshot` is copied rather than
-- referenced, so deleting or superseding a rule afterwards cannot move a published figure.
--
-- ====================================================================================
-- WHY THERE IS NO PAY CYCLE IN THIS SCHEMA
-- ====================================================================================
-- An Indian salon is not an enterprise. Nobody fixes comp at the start of the month: pay is
-- negotiated mid-conversation, people leave on a Tuesday, and a payout might cover 1-30, then
-- 1-14, then 15-27. So a period here is just two dates, and MONTHLY/FORTNIGHTLY/WEEKLY are
-- buttons in the UI that prefill them — never a column, never a constraint.
--
-- That reframes the whole feature: payroll is not "did we run August", it is COVERAGE. Every
-- completed line item is either inside a finalised run or it is not, and the job is to drive the
-- uncovered set to zero. `payroll_coverage()` in section 8 is what the owner actually opens.
-- Mid-period exits, ad-hoc negotiations and irregular payouts then need no special cases at all.
--
-- ====================================================================================
-- WHY THE ARITHMETIC MOVES INTO SQL
-- ====================================================================================
-- There are already two implementations of the rule arithmetic — commission_calc.py (the AI) and
-- src/lib/salary.ts (the owner's preview) — and a third is a cost, not a bonus. It is accepted
-- here for three reasons that only apply to the payslip:
--
--   1. REPRODUCIBLE. A stored payslip must be re-derivable from stored inputs years later,
--      independent of which app version or model produced it.
--   2. UNTAMPERABLE. A client-computed payslip is a payslip the client can get wrong.
--   3. SELF-CHECKING. Because one function computes both the steps and the total, the "steps sum
--      to the total" invariant is enforceable as a CHECK rather than hoped for.
--
-- The other two stay PREVIEWS. `evaluate_salary_rules()` below is verified against the same
-- Rs.5,480 vector as test_compute.py, test_salary.py and salary.ts's salaryDevSelfCheck — four
-- implementations, one fixture. If they ever disagree, that fixture is what says so.
--
-- ONE DELIBERATE DIVERGENCE: this rounds each step to whole paise and sums the rounded steps,
-- because the numbers on a payslip have to add up on screen. commission_calc.py keeps full
-- precision and rounds once at display (doc 07 §4), so on a rule like 33.333% the two can differ
-- by a paisa. salary.ts already works in integer paise, so the OWNER'S PREVIEW and this agree —
-- which is the pair that matters, since those two are shown side by side.
--
-- ====================================================================================
-- HOW TO RUN: whole file, one execution. Idempotent. Requires 028 (staff_salary_rules,
-- get_staff_earnings) and 032 (line_economics, salon_settings).
-- ====================================================================================


-- ====================================================================================
-- SECTION 0 — btree_gist, for the overlap constraint
-- ====================================================================================
-- Needed so the EXCLUDE constraint in section 1 can use `=` on a uuid alongside `&&` on a
-- daterange. Available on this instance (1.7) but not installed.
--
-- Wrapped because a managed instance can refuse CREATE EXTENSION, and payroll must still install
-- if it does. Section 1 adds a trigger-based overlap check when the constraint is unavailable —
-- the same guarantee, enforced a weaker way, rather than no guarantee.
DO $$
BEGIN
    CREATE EXTENSION IF NOT EXISTS btree_gist;
EXCEPTION WHEN insufficient_privilege OR feature_not_supported THEN
    RAISE NOTICE 'btree_gist unavailable; falling back to the trigger overlap check.';
END $$;


-- ====================================================================================
-- SECTION 1 — THE RUN
-- ====================================================================================

CREATE TABLE IF NOT EXISTS public.payroll_runs (
    id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id   UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    user_id  UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,

    -- Two dates. No cycle, no anchor, no frequency — see the header.
    period_from DATE NOT NULL,
    period_to   DATE NOT NULL,

    status TEXT NOT NULL DEFAULT 'DRAFT',

    -- ── The snapshots ────────────────────────────────────────────────────────────────
    -- Every one of these is copied, never referenced. A rule edited or deleted after the fact
    -- must not be able to change what a published payslip says.
    --
    -- rules_snapshot: [{segment_from, segment_to, effective_from, rules}] — one entry per span
    --   the period was split into, so a mid-period raise is visible as two spans rather than
    --   silently applying the newer rate to the whole month.
    rules_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
    -- lines_snapshot: [{item_name, quantity, value, groups[]}] — the work counted, and which
    --   rule groups each line matched. This is what answers "which 14 haircuts?".
    lines_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
    -- steps_snapshot: [{kind, label, formula, amount, matched_lines}] — the derivation.
    steps_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
    -- adjustments: [{kind, label, amount, created_by, created_at}].
    --   A bonus is NOT a rule kind. SUPPORTED_RULE_KINDS is a closed vocabulary describing how
    --   somebody is paid every period; a Diwali bonus is a one-off decision about ONE period, and
    --   modelling it as a rule would make it recur or force a second rule row to switch it off.
    adjustments JSONB NOT NULL DEFAULT '[]'::jsonb,
    -- anomalies: unmatched work, missing rate cards, price deviations, discount and tax totals.
    --   Not decoration — `unmatched_value` is money somebody earned that no rule paid them for,
    --   and finalising without looking at it is how a renamed catalog item quietly stops paying.
    anomalies JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- settings_snapshot: {discount_policy, tax_enabled, base_proration} in force when computed.
    --   Changing the discount policy next month must not restate what was already paid.
    settings_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,

    -- ── The money ────────────────────────────────────────────────────────────────────
    gross_amount      NUMERIC(12,2) NOT NULL DEFAULT 0,
    adjustments_total NUMERIC(12,2) NOT NULL DEFAULT 0,
    net_amount        NUMERIC(12,2) NOT NULL DEFAULT 0,

    -- ── Provenance ───────────────────────────────────────────────────────────────────
    computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_by_user_id UUID NOT NULL REFERENCES public.users(id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finalised_at TIMESTAMPTZ,
    finalised_by_user_id UUID REFERENCES public.users(id),
    paid_at TIMESTAMPTZ,
    paid_by_user_id UUID REFERENCES public.users(id),
    note TEXT,

    CONSTRAINT payroll_runs_status CHECK (status IN ('DRAFT', 'FINALISED', 'PAID')),
    CONSTRAINT payroll_runs_period CHECK (period_from <= period_to),
    -- The arithmetic invariant. Enforced as a CHECK because every term is a stored column, so a
    -- computation bug cannot be written down at all — as opposed to being findable later.
    CONSTRAINT payroll_runs_nets_out CHECK (
        round(net_amount, 2) = round(gross_amount + adjustments_total, 2)
    ),
    -- A payslip nobody has published cannot have been paid, and neither state is reachable
    -- without the timestamps that record who did it.
    CONSTRAINT payroll_runs_finalised_fields CHECK (
        (status = 'DRAFT' AND finalised_at IS NULL AND finalised_by_user_id IS NULL)
        OR (status IN ('FINALISED', 'PAID') AND finalised_at IS NOT NULL
            AND finalised_by_user_id IS NOT NULL)
    ),
    CONSTRAINT payroll_runs_paid_fields CHECK (
        (status <> 'PAID' AND paid_at IS NULL AND paid_by_user_id IS NULL)
        OR (status = 'PAID' AND paid_at IS NOT NULL AND paid_by_user_id IS NOT NULL)
    ),
    CONSTRAINT payroll_runs_note_len CHECK (note IS NULL OR length(note) <= 500),
    -- One DRAFT per person per period, so re-running a preview updates rather than accumulating
    -- near-identical rows the owner then has to choose between.
    CONSTRAINT payroll_runs_one_draft UNIQUE (user_id, period_from, period_to, status)
);

COMMENT ON TABLE public.payroll_runs IS
    'A frozen payslip for one person over one arbitrary date range. Snapshots are copied, never '
    'referenced, so a later rule change cannot move a published figure. No pay cycle exists in '
    'this schema — MONTHLY/WEEKLY are UI presets. Migration 033.';

COMMENT ON COLUMN public.payroll_runs.anomalies IS
    'unmatched work, missing rate cards, price deviations, discount and tax totals. '
    'unmatched_value is money earned that no rule paid for — finalise refuses until it is '
    'acknowledged. Migration 033.';

CREATE INDEX IF NOT EXISTS idx_payroll_runs_person
    ON public.payroll_runs (user_id, period_from DESC);
CREATE INDEX IF NOT EXISTS idx_payroll_runs_branch
    ON public.payroll_runs (branch_id, status, period_from DESC);

-- ── Paying twice for the same day is made IMPOSSIBLE, not merely checked ─────────────
-- A code-level "does this overlap?" test loses to two people finalising at once. This does not.
-- DRAFTs are excluded so previewing overlapping ranges stays free.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gist') THEN
        BEGIN
            ALTER TABLE public.payroll_runs
                ADD CONSTRAINT payroll_runs_no_overlap
                EXCLUDE USING gist (
                    user_id WITH =,
                    daterange(period_from, period_to, '[]') WITH &&
                ) WHERE (status IN ('FINALISED', 'PAID'));
        EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL;
        END;
    END IF;
END $$;

-- Fallback for an instance where btree_gist could not be installed. Same guarantee, weaker
-- mechanism: a trigger races where a constraint does not, so this is second choice, not equal.
CREATE OR REPLACE FUNCTION public.tg_payroll_no_overlap()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $fn$
BEGIN
    IF NEW.status NOT IN ('FINALISED', 'PAID') THEN
        RETURN NEW;
    END IF;
    IF EXISTS (
        SELECT 1 FROM public.payroll_runs r
         WHERE r.user_id = NEW.user_id
           AND r.id <> NEW.id
           AND r.status IN ('FINALISED', 'PAID')
           AND daterange(r.period_from, r.period_to, '[]')
               && daterange(NEW.period_from, NEW.period_to, '[]')
    ) THEN
        RAISE EXCEPTION
            'OVERLAPPING PAYROLL: % to % is already covered by a finalised run for this person.',
            NEW.period_from, NEW.period_to;
    END IF;
    RETURN NEW;
END;
$fn$;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payroll_runs_no_overlap') THEN
        DROP TRIGGER IF EXISTS trg_payroll_no_overlap ON public.payroll_runs;
        CREATE TRIGGER trg_payroll_no_overlap
            BEFORE INSERT OR UPDATE OF status, period_from, period_to ON public.payroll_runs
            FOR EACH ROW EXECUTE FUNCTION public.tg_payroll_no_overlap();
    END IF;
END $$;


-- ====================================================================================
-- SECTION 2 — RLS
-- ====================================================================================
-- Read: your OWN published payslip always. OWNER org-wide. MANAGER their branch.
-- Write: OWNER only.
--
-- A DRAFT is deliberately invisible to the person it is about. It is a working figure the owner
-- is still checking — showing it would mean a stylist watching their pay change as anomalies get
-- resolved, and asking about a number nobody has stood behind yet.
--
-- MANAGER gets read and no write, matching 028: a manager may see how pay is worked out, because
-- that is the terms of employment rather than a secret, but changing it belongs to whoever bears
-- the cost.

ALTER TABLE public.payroll_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Payroll_Select" ON public.payroll_runs;
DROP POLICY IF EXISTS "Payroll_Insert" ON public.payroll_runs;
DROP POLICY IF EXISTS "Payroll_Update" ON public.payroll_runs;
DROP POLICY IF EXISTS "Payroll_Delete" ON public.payroll_runs;

CREATE POLICY "Payroll_Select" ON public.payroll_runs FOR SELECT
    USING (
        org_id = public.current_org_id()
        AND (
              (user_id = auth.uid() AND status IN ('FINALISED', 'PAID'))
              OR public.current_role_name() = 'OWNER'
              OR (public.current_role_name() = 'MANAGER'
                  AND branch_id = public.current_branch_id())
            )
    );

CREATE POLICY "Payroll_Insert" ON public.payroll_runs FOR INSERT
    WITH CHECK (
        org_id = public.current_org_id()
        AND public.current_role_name() = 'OWNER'
        AND created_by_user_id = auth.uid()
    );

CREATE POLICY "Payroll_Update" ON public.payroll_runs FOR UPDATE
    USING      (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER')
    WITH CHECK (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- Deleting a DRAFT is how you discard a preview you no longer want. A FINALISED run is not
-- deletable by anybody: it is what somebody was told they earned.
CREATE POLICY "Payroll_Delete" ON public.payroll_runs FOR DELETE
    USING (
        org_id = public.current_org_id()
        AND public.current_role_name() = 'OWNER'
        AND status = 'DRAFT'
    );


-- ====================================================================================
-- SECTION 3 — WHICH RULE APPLIED WHEN
-- ====================================================================================
-- get_effective_salary_rules() (028:255) answers "the rule in force on ONE date". Asking it about
-- the period end and applying the answer to the whole period is wrong the moment somebody gets a
-- raise mid-month: a rate effective the 15th would silently be paid for the 1st onward.
--
-- So the period is split at every effective_from inside it, and each span is computed under its
-- own rule. That is also what makes a raise explicable on the payslip — "1-14 Aug at Rs.20,
-- 15-31 Aug at Rs.25" — instead of one figure the stylist cannot reconcile.

CREATE OR REPLACE FUNCTION public.get_salary_rule_segments(
    p_user_id UUID,
    p_from    DATE,
    p_to      DATE
)
RETURNS TABLE (
    segment_from   DATE,
    segment_to     DATE,
    effective_from DATE,
    rules          JSONB
)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $fn$
    WITH boundaries AS (
        -- The rule already in force when the period opened. Its own effective_from may be years
        -- earlier, which is why the span starts at p_from and not at that date.
        (
            SELECT r.effective_from, r.rules
              FROM public.staff_salary_rules r
             WHERE r.user_id = p_user_id
               AND r.effective_from <= p_from
             ORDER BY r.effective_from DESC, r.id
             LIMIT 1
        )
        UNION ALL
        -- Every change that lands inside the period.
        (
            SELECT r.effective_from, r.rules
              FROM public.staff_salary_rules r
             WHERE r.user_id = p_user_id
               AND r.effective_from > p_from
               AND r.effective_from <= p_to
        )
    ),
    spanned AS (
        SELECT
            GREATEST(b.effective_from, p_from) AS segment_from,
            LEAST(
                COALESCE(
                    lead(b.effective_from) OVER (ORDER BY b.effective_from) - 1,
                    p_to
                ),
                p_to
            ) AS segment_to,
            b.effective_from,
            b.rules
          FROM boundaries b
    )
    SELECT s.segment_from, s.segment_to, s.effective_from, s.rules
      FROM spanned s
     WHERE s.segment_from <= s.segment_to
     ORDER BY s.segment_from
$fn$;

COMMENT ON FUNCTION public.get_salary_rule_segments(UUID, DATE, DATE) IS
    'The period split at every salary-rule change inside it, so a mid-period raise is paid from '
    'the date it took effect and is visible as two spans on the payslip. Zero rows when no rule '
    'was ever set — which the caller must treat as "unknown", never as zero pay. Migration 033.';

REVOKE ALL ON FUNCTION public.get_salary_rule_segments(UUID, DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_salary_rule_segments(UUID, DATE, DATE) TO authenticated;


-- ====================================================================================
-- SECTION 4 — THE ARITHMETIC
-- ====================================================================================
-- Pure: rules + lines in, steps out. No tables, no time, no identity — so it is testable in
-- isolation against the same fixture the Python and TypeScript implementations use.
--
-- `p_lines` is [{item_name, quantity, value}]. Group membership is decided HERE, case-insensitive
-- substring, matching tools/salary.py:_tag_rows and src/lib/salary.ts:rowsInGroup exactly:
-- a group of "haircut" covers "Haircut", "Kids Haircut" and "haircut + wash", because salon
-- catalogues are hand-typed and an owner who says "Rs.20 per haircut" means all of them.
--
-- `position(... in ...)` rather than LIKE, deliberately: a group legitimately named "50% off" or
-- "wash_dry" would be a pattern under LIKE, and escaping user text into a pattern is a bug
-- waiting to happen. position() has no metacharacters.
--
-- A line matching two groups counts under BOTH. That is intentional (same as _tag_rows): if an
-- owner writes overlapping rules, both must apply and both must be visible, rather than one
-- silently winning.

CREATE OR REPLACE FUNCTION public.evaluate_salary_rules(
    p_rules JSONB,
    p_lines JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_rule       JSONB;
    v_kind       TEXT;
    v_group      TEXT;
    v_amount     NUMERIC;
    v_percent    NUMERIC;
    v_qty        NUMERIC;
    v_base       NUMERIC;
    v_value      NUMERIC;
    v_matched    INTEGER;
    v_steps      JSONB := '[]'::jsonb;
    v_total      NUMERIC := 0;
    v_any        BOOLEAN := false;
BEGIN
    IF p_rules IS NULL OR jsonb_typeof(p_rules) <> 'array' THEN
        RETURN jsonb_build_object('steps', '[]'::jsonb, 'total', NULL);
    END IF;

    FOR v_rule IN SELECT * FROM jsonb_array_elements(p_rules)
    LOOP
        v_kind := v_rule ->> 'kind';

        IF v_kind = 'flat_base' THEN
            v_amount := (v_rule ->> 'amount')::numeric;
            v_value  := round(v_amount, 2);
            v_steps := v_steps || jsonb_build_array(jsonb_build_object(
                'kind', v_kind,
                'label', 'Base',
                'formula', 'flat ' || trim_scale(v_amount)::text,
                'amount', v_value,
                'matched_lines', 0
            ));

        ELSIF v_kind = 'per_item' THEN
            v_group  := lower(btrim(v_rule ->> 'group'));
            v_amount := (v_rule ->> 'amount')::numeric;
            SELECT COALESCE(SUM((l ->> 'quantity')::numeric), 0), count(*)
              INTO v_qty, v_matched
              FROM jsonb_array_elements(p_lines) AS l
             WHERE position(v_group in lower(COALESCE(l ->> 'item_name', ''))) > 0;
            v_value := round(v_amount * v_qty, 2);
            v_steps := v_steps || jsonb_build_array(jsonb_build_object(
                'kind', v_kind,
                'label', v_rule ->> 'group',
                'formula', trim_scale(v_amount)::text || ' × ' || trim_scale(v_qty)::text
                           || ' (' || (v_rule ->> 'group') || ')',
                'amount', v_value,
                'matched_lines', v_matched
            ));

        ELSIF v_kind = 'percent_of_value' THEN
            v_group   := lower(btrim(v_rule ->> 'group'));
            v_percent := (v_rule ->> 'percent')::numeric;
            SELECT COALESCE(SUM((l ->> 'value')::numeric), 0), count(*)
              INTO v_base, v_matched
              FROM jsonb_array_elements(p_lines) AS l
             WHERE position(v_group in lower(COALESCE(l ->> 'item_name', ''))) > 0;
            v_value := round(v_base * v_percent / 100, 2);
            v_steps := v_steps || jsonb_build_array(jsonb_build_object(
                'kind', v_kind,
                'label', v_rule ->> 'group',
                'formula', trim_scale(v_percent)::text || '% × ' || trim_scale(v_base)::text
                           || ' (' || (v_rule ->> 'group') || ')',
                'amount', v_value,
                'matched_lines', v_matched
            ));

        ELSE
            -- Mirrors commission_calc.compute_rules' ComputeError: an unrecognised kind is a
            -- typed failure naming what IS supported, never a silently skipped rule. Skipping
            -- one would underpay somebody with no error anywhere.
            RAISE EXCEPTION
                'UNSUPPORTED RULE KIND: % — supported kinds are flat_base, per_item, percent_of_value.',
                COALESCE(v_kind, 'null');
        END IF;

        v_total := v_total + v_value;
        v_any := true;
    END LOOP;

    -- NULL, not 0, when there were no rules to run. "No rule recorded" and "earned nothing" are
    -- different facts and only one of them is true — the whole reason CommissionWhatIf.total is
    -- Optional upstream (028's header, tools/salary.py:198).
    RETURN jsonb_build_object(
        'steps', v_steps,
        'total', CASE WHEN v_any THEN round(v_total, 2) ELSE NULL END
    );
END;
$fn$;

COMMENT ON FUNCTION public.evaluate_salary_rules(JSONB, JSONB) IS
    'Pure rule arithmetic: flat_base / per_item / percent_of_value over [{item_name, quantity, '
    'value}]. Group membership is case-insensitive substring, matching salary.py:_tag_rows and '
    'salary.ts:rowsInGroup. Returns {steps, total}; total is NULL when there were no rules. '
    'Verified against the same Rs.5,480 fixture as test_compute.py. Migration 033.';

REVOKE ALL ON FUNCTION public.evaluate_salary_rules(JSONB, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.evaluate_salary_rules(JSONB, JSONB) TO authenticated;


-- ====================================================================================
-- SECTION 5 — COMPUTE, WITHOUT WRITING
-- ====================================================================================
-- Returns the whole snapshot so the screen can PREVIEW an arbitrary range — including one that is
-- still open — without creating anything. Only section 6 writes, and only for a closed period.

CREATE OR REPLACE FUNCTION public.compute_payroll(
    p_user_id UUID,
    p_from    DATE,
    p_to      DATE
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
-- SECURITY DEFINER for the same reason get_staff_earnings is (028's header): migration 024 scopes
-- a STAFF read of invoice_line_items to bills they CREATED, which silently omits work performed
-- on a colleague's bill. The authorization below is this function's own, and mirrors that one.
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
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'NO CONTEXT: call set_user_context() first.';
    END IF;
    IF p_from IS NULL OR p_to IS NULL OR p_to < p_from THEN
        RAISE EXCEPTION 'INVALID RANGE: p_from must be on or before p_to.';
    END IF;

    -- ── Authorization: identical shape to get_staff_earnings (028:341-361) ───────────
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

    -- ── Per segment: the rule that applied, and the work inside that span ────────────
    FOR v_seg IN
        SELECT * FROM public.get_salary_rule_segments(p_user_id, p_from, p_to)
    LOOP
        v_any_rule := true;

        -- get_staff_earnings resolves the period through org_timezone and compares
        -- [start, end) — so a bill rung at 23:59:59.9997 belongs to the right day and none is
        -- lost at a boundary. Reused rather than reimplemented for exactly that reason.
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

        v_segments := v_segments || jsonb_build_array(jsonb_build_object(
            'segment_from', v_seg.segment_from,
            'segment_to',   v_seg.segment_to,
            'effective_from', v_seg.effective_from,
            'rules', v_seg.rules,
            'line_count', jsonb_array_length(v_lines),
            'subtotal', v_eval -> 'total'
        ));

        -- Steps carry their span, so two segments' "Base" rows are distinguishable on the
        -- payslip rather than looking like a duplicate.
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
    -- Read through line_economics (032) so the discount apportionment, the tax carve-out and the
    -- rate-card comparison are the SAME definitions the AI and the bill screen use.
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

    -- Work that no rule covered. This is the one anomaly that changes what somebody is PAID:
    -- Rio's live rule is {flat_base 5000, per_item "haircut" 10} and the only recorded service
    -- was a Beard Trim, so Rs.100 of real work earned nothing — correct per the rule as written,
    -- and invisible unless it is stated. It is also how a renamed catalog item drops out of a
    -- group forever.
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
        -- NULL gross when no rule exists, so a caller cannot mistake it for zero pay.
        'gross_amount', CASE WHEN v_any_rule THEN round(v_gross, 2) ELSE NULL END,
        'line_count', jsonb_array_length(v_all_lines)
    );
END;
$fn$;

COMMENT ON FUNCTION public.compute_payroll(UUID, DATE, DATE) IS
    'The whole payslip for one person over one range, computed and returned WITHOUT writing — so '
    'an open period can be previewed. gross_amount is NULL when no salary rule exists, never 0. '
    'Migration 033.';

REVOKE ALL ON FUNCTION public.compute_payroll(UUID, DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.compute_payroll(UUID, DATE, DATE) TO authenticated;


-- ====================================================================================
-- SECTION 6 — DRAFT
-- ====================================================================================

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

    -- Refuse up front if a published run already covers any of these days. The overlap
    -- constraint would catch it at finalise anyway, but only after the owner had reviewed
    -- anomalies and entered adjustments on a draft that could never be published — so the check
    -- belongs at the start, where it costs them nothing.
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

    -- compute_payroll does its own authorization and its own range validation.
    v_snap := public.compute_payroll(p_user_id, p_from, p_to);

    IF NOT (v_snap ->> 'has_rule')::boolean THEN
        RAISE EXCEPTION
            'NO SALARY RULE: nobody has recorded how this person is paid, so there is no figure '
            'to draft. Set it under Salaries & commission first.';
    END IF;

    -- The branch the person actually works at, so a payslip is filed where the work happened
    -- rather than wherever the owner happened to be standing.
    v_branch := COALESCE(
        (SELECT a.branch_id FROM public.staff_branch_assignments a
          WHERE a.user_id = p_user_id LIMIT 1),
        public.current_branch_id(),
        (SELECT b.id FROM public.branches b WHERE b.org_id = v_org_id ORDER BY b.created_at LIMIT 1)
    );

    v_gross := COALESCE((v_snap ->> 'gross_amount')::numeric, 0);

    -- Re-drafting the same range replaces the previous draft rather than adding a second one the
    -- owner then has to choose between. Adjustments are deliberately NOT preserved: the figures
    -- underneath them have just been recomputed, so a bonus keyed to the old numbers should be
    -- re-entered against the new ones.
    DELETE FROM public.payroll_runs
     WHERE user_id = p_user_id AND period_from = p_from AND period_to = p_to
       AND status = 'DRAFT';

    INSERT INTO public.payroll_runs (
        org_id, branch_id, user_id, period_from, period_to, status,
        rules_snapshot, lines_snapshot, steps_snapshot, anomalies, settings_snapshot,
        gross_amount, adjustments_total, net_amount,
        created_by_user_id
    ) VALUES (
        v_org_id, v_branch, p_user_id, p_from, p_to, 'DRAFT',
        v_snap -> 'rules_snapshot', v_snap -> 'lines_snapshot', v_snap -> 'steps_snapshot',
        v_snap -> 'anomalies', v_snap -> 'settings_snapshot',
        v_gross, 0, v_gross,
        auth.uid()
    )
    RETURNING id INTO v_id;

    RETURN v_id;
END;
$fn$;

COMMENT ON FUNCTION public.create_payroll_draft(UUID, DATE, DATE) IS
    'Computes and stores a DRAFT payslip. OWNER only. Re-drafting the same range replaces the '
    'previous draft. Refuses when no salary rule exists rather than drafting a zero. '
    'Migration 033.';

REVOKE ALL ON FUNCTION public.create_payroll_draft(UUID, DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_payroll_draft(UUID, DATE, DATE) TO authenticated;


-- Adjustments: bonuses, deductions, advances, corrections. Rewrites the whole array, which is
-- what makes the net recompute trivially consistent — and only on a DRAFT.
CREATE OR REPLACE FUNCTION public.set_payroll_adjustments(
    p_run_id      UUID,
    p_adjustments JSONB
)
RETURNS NUMERIC
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_run   public.payroll_runs;
    v_total NUMERIC := 0;
    v_a     JSONB;
BEGIN
    IF public.current_role_name() <> 'OWNER' THEN
        RAISE EXCEPTION 'ACCESS DENIED: only the salon owner can adjust a payroll run.';
    END IF;

    SELECT * INTO v_run FROM public.payroll_runs
     WHERE id = p_run_id AND org_id = public.current_org_id();
    IF v_run.id IS NULL THEN
        RAISE EXCEPTION 'NOT FOUND: no such payroll run.';
    END IF;
    IF v_run.status <> 'DRAFT' THEN
        RAISE EXCEPTION
            'ALREADY FINALISED: this payslip has been published. Put the change on the next '
            'period as a CORRECTION instead — a figure somebody has already been told must not '
            'move.';
    END IF;

    IF p_adjustments IS NULL OR jsonb_typeof(p_adjustments) <> 'array' THEN
        RAISE EXCEPTION 'INVALID REQUEST: adjustments must be an array.';
    END IF;

    FOR v_a IN SELECT * FROM jsonb_array_elements(p_adjustments)
    LOOP
        IF COALESCE(v_a ->> 'kind', '') NOT IN ('BONUS', 'DEDUCTION', 'ADVANCE', 'CORRECTION') THEN
            RAISE EXCEPTION
                'INVALID ADJUSTMENT: kind must be BONUS, DEDUCTION, ADVANCE or CORRECTION (got %).',
                COALESCE(v_a ->> 'kind', 'null');
        END IF;
        IF jsonb_typeof(v_a -> 'amount') <> 'number' THEN
            RAISE EXCEPTION 'INVALID ADJUSTMENT: amount must be a number.';
        END IF;
        IF COALESCE(btrim(v_a ->> 'label'), '') = '' THEN
            -- An unexplained line on somebody's payslip is a question you cannot answer later.
            RAISE EXCEPTION 'INVALID ADJUSTMENT: every adjustment needs a label saying what it is for.';
        END IF;
        -- Signed by kind rather than by whatever sign the caller typed, so "DEDUCTION 500" and
        -- "DEDUCTION -500" cannot mean opposite things.
        v_total := v_total + CASE
            WHEN v_a ->> 'kind' IN ('DEDUCTION', 'ADVANCE')
                THEN -abs((v_a ->> 'amount')::numeric)
            WHEN v_a ->> 'kind' = 'CORRECTION' THEN (v_a ->> 'amount')::numeric
            ELSE abs((v_a ->> 'amount')::numeric)
        END;
    END LOOP;

    UPDATE public.payroll_runs
       SET adjustments = p_adjustments,
           adjustments_total = round(v_total, 2),
           net_amount = round(gross_amount + round(v_total, 2), 2)
     WHERE id = p_run_id;

    RETURN round(v_total, 2);
END;
$fn$;

COMMENT ON FUNCTION public.set_payroll_adjustments(UUID, JSONB) IS
    'Replaces a DRAFT run''s adjustments and recomputes the net. DEDUCTION and ADVANCE are always '
    'negative, BONUS always positive, CORRECTION signed — so a typed sign cannot invert the '
    'meaning. Every adjustment needs a label. Migration 033.';

REVOKE ALL ON FUNCTION public.set_payroll_adjustments(UUID, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_payroll_adjustments(UUID, JSONB) TO authenticated;


-- ====================================================================================
-- SECTION 7 — FINALISE, THEN PAY
-- ====================================================================================
-- The gate. Three things must hold, and each has cost somebody money somewhere:
--
--   1. THE PERIOD MUST BE CLOSED. Finalise on the 20th and work done on the 25th has nowhere to
--      go — it is not in this run and the overlap constraint blocks a second run covering it.
--   2. THE ARITHMETIC MUST TIE OUT. steps + adjustments = net. Belt to the CHECK's braces, and
--      it names the discrepancy rather than leaving a bad row to be found later.
--   3. UNMATCHED WORK MUST BE ACKNOWLEDGED. Money earned that no rule paid for is either correct
--      or a missing rule, and only the owner can say which. Silence defaults to underpaying.
--
-- PAID is separate from FINALISED because "computed" and "handed over" are different facts, and
-- every pay dispute lives in the gap between them.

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

    -- (1) Salon-local today, never the server's. A shop closing at 01:00 is still on yesterday.
    v_today := (NOW() AT TIME ZONE public.org_timezone(v_run.org_id, v_run.branch_id))::date;
    IF v_run.period_to >= v_today THEN
        RAISE EXCEPTION
            'PERIOD NOT CLOSED: % has not finished yet (today is % at this salon). Work done '
            'before it ends would have nowhere to go.',
            v_run.period_to, v_today;
    END IF;

    -- (2)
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

    -- (3)
    v_unmatched := COALESCE((v_run.anomalies ->> 'unmatched_count')::integer, 0);
    v_value     := COALESCE((v_run.anomalies ->> 'unmatched_value')::numeric, 0);
    IF v_unmatched > 0 AND NOT p_accept_unmatched THEN
        RAISE EXCEPTION
            'UNMATCHED WORK: % service line(s) worth % matched no pay rule and earned nothing. '
            'Either add a rule for them or confirm that is correct — pass p_accept_unmatched to '
            'confirm.',
            v_unmatched, v_value;
    END IF;

    UPDATE public.payroll_runs
       SET status = 'FINALISED',
           finalised_at = NOW(),
           finalised_by_user_id = auth.uid()
     WHERE id = p_run_id;
END;
$fn$;

COMMENT ON FUNCTION public.finalise_payroll_run(UUID, BOOLEAN) IS
    'Publishes a DRAFT payslip to the staff member. Refuses an open period, a run whose steps do '
    'not sum to its gross, or unacknowledged unmatched work. OWNER only. Migration 033.';

CREATE OR REPLACE FUNCTION public.mark_payroll_paid(p_run_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE v_run public.payroll_runs;
BEGIN
    IF public.current_role_name() <> 'OWNER' THEN
        RAISE EXCEPTION 'ACCESS DENIED: only the salon owner can mark a payslip paid.';
    END IF;
    SELECT * INTO v_run FROM public.payroll_runs
     WHERE id = p_run_id AND org_id = public.current_org_id();
    IF v_run.id IS NULL THEN
        RAISE EXCEPTION 'NOT FOUND: no such payroll run.';
    END IF;
    IF v_run.status <> 'FINALISED' THEN
        RAISE EXCEPTION 'NOT PUBLISHED: only a finalised payslip can be marked paid (it is %).',
            v_run.status;
    END IF;
    UPDATE public.payroll_runs
       SET status = 'PAID', paid_at = NOW(), paid_by_user_id = auth.uid()
     WHERE id = p_run_id;
END;
$fn$;

REVOKE ALL ON FUNCTION public.finalise_payroll_run(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finalise_payroll_run(UUID, BOOLEAN) TO authenticated;
REVOKE ALL ON FUNCTION public.mark_payroll_paid(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_payroll_paid(UUID) TO authenticated;


-- ====================================================================================
-- SECTION 8 — COVERAGE: THE QUESTION THE OWNER ACTUALLY HAS
-- ====================================================================================
-- Not "did we run August" but "have I paid everyone for everything?". With arbitrary periods that
-- is the only question with a stable answer, and it makes a mid-period leaver need no special
-- handling at all: run 1-18, finalise, coverage complete.

CREATE OR REPLACE FUNCTION public.payroll_coverage(
    p_from DATE DEFAULT NULL,
    p_to   DATE DEFAULT NULL
)
RETURNS TABLE (
    user_id           UUID,
    full_name         TEXT,
    role              TEXT,
    has_rule          BOOLEAN,
    first_uncovered   DATE,
    last_uncovered    DATE,
    uncovered_days    INTEGER,
    covered_runs      INTEGER,
    last_finalised_to DATE
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_org_id UUID := public.current_org_id();
    v_role   TEXT := public.current_role_name();
    v_from   DATE;
    v_to     DATE;
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'NO CONTEXT: call set_user_context() first.';
    END IF;
    IF v_role NOT IN ('OWNER', 'MANAGER') THEN
        RAISE EXCEPTION 'ACCESS DENIED: payroll coverage is for owners and managers.';
    END IF;

    v_to   := COALESCE(p_to, (NOW() AT TIME ZONE public.org_timezone(v_org_id, public.current_branch_id()))::date);
    -- Default window starts at the first bill anybody raised, so "never paid" shows up as what
    -- it is rather than as an empty result.
    v_from := COALESCE(p_from, (
        SELECT LEAST(
            COALESCE(MIN(i.created_at)::date, v_to),
            v_to
        ) FROM public.invoices i WHERE i.org_id = v_org_id
    ), v_to);

    RETURN QUERY
    WITH people AS (
        SELECT m.user_id, u.full_name, m.role::text AS role
          FROM public.memberships m
          JOIN public.users u ON u.id = m.user_id
         WHERE m.org_id = v_org_id AND m.is_active
           -- An owner draws profit, not a salary. Excluded here rather than listed with an empty
           -- result the screen then has to explain.
           AND m.role::text <> 'OWNER'
    ),
    runs AS (
        SELECT r.user_id,
               count(*)::int AS covered_runs,
               max(r.period_to) AS last_to,
               -- The finalised days, as a single range set.
               range_agg(daterange(r.period_from, r.period_to, '[]')) AS covered
          FROM public.payroll_runs r
         WHERE r.org_id = v_org_id AND r.status IN ('FINALISED', 'PAID')
         GROUP BY r.user_id
    ),
    gaps AS (
        SELECT p.user_id,
               -- What is NOT covered inside the window.
               -- datemultirange(), not multirange(): the constructor is per range type.
               COALESCE(
                   datemultirange(daterange(v_from, v_to, '[]'))
                       - COALESCE(rn.covered, '{}'::datemultirange),
                   datemultirange(daterange(v_from, v_to, '[]'))
               ) AS uncovered
          FROM people p LEFT JOIN runs rn ON rn.user_id = p.user_id
    )
    SELECT p.user_id,
           p.full_name,
           p.role,
           EXISTS (SELECT 1 FROM public.staff_salary_rules sr WHERE sr.user_id = p.user_id) AS has_rule,
           CASE WHEN isempty(g.uncovered) THEN NULL ELSE lower(g.uncovered) END AS first_uncovered,
           CASE WHEN isempty(g.uncovered) THEN NULL ELSE upper(g.uncovered) - 1 END AS last_uncovered,
           CASE WHEN isempty(g.uncovered) THEN 0
                ELSE (SELECT COALESCE(SUM(upper(x) - lower(x)), 0)::int
                        FROM unnest(g.uncovered) AS x) END AS uncovered_days,
           COALESCE(rn.covered_runs, 0) AS covered_runs,
           rn.last_to AS last_finalised_to
      FROM people p
      JOIN gaps g ON g.user_id = p.user_id
      LEFT JOIN runs rn ON rn.user_id = p.user_id
     ORDER BY uncovered_days DESC, p.full_name;
END;
$fn$;

COMMENT ON FUNCTION public.payroll_coverage(DATE, DATE) IS
    'Per person: how many days in the window are not inside a finalised payroll run. Payroll as '
    'coverage rather than as a calendar — which is what makes arbitrary periods and mid-period '
    'leavers need no special handling. Migration 033.';

REVOKE ALL ON FUNCTION public.payroll_coverage(DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.payroll_coverage(DATE, DATE) TO authenticated;


-- ====================================================================================
-- SECTION 9 — WOULD THIS RULE CHANGE TOUCH SOMETHING ALREADY PAID?
-- ====================================================================================
-- SMB owners backdate ("fine, 25% from the 1st"), so a retroactive rule change is a legitimate
-- thing to do and is NOT blocked. What is not legitimate is silently restating a figure somebody
-- has already been given.
--
-- This reports which published payslips a proposed effective_from would have changed, so the UI
-- (and the AI) can say "that affects Rio's 1-31 Aug payslip, already published at Rs.5,000 —
-- the difference will need to go on the next period as a CORRECTION" instead of just saving it.
--
-- The correction is deliberately NOT generated automatically. There are no finalised runs in
-- existence yet, so auto-generation would be untested machinery guessing at an intent only the
-- owner has.

CREATE OR REPLACE FUNCTION public.payroll_conflicts_for_rule(
    p_user_id        UUID,
    p_effective_from DATE
)
RETURNS TABLE (
    run_id      UUID,
    period_from DATE,
    period_to   DATE,
    status      TEXT,
    net_amount  NUMERIC
)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $fn$
    SELECT r.id, r.period_from, r.period_to, r.status, r.net_amount
      FROM public.payroll_runs r
     WHERE r.user_id = p_user_id
       AND r.status IN ('FINALISED', 'PAID')
       AND r.period_to >= p_effective_from
     ORDER BY r.period_from
$fn$;

COMMENT ON FUNCTION public.payroll_conflicts_for_rule(UUID, DATE) IS
    'Published payslips a rule effective from this date would have changed. Advisory: backdating '
    'is allowed, silently restating a paid figure is not. Migration 033.';

REVOKE ALL ON FUNCTION public.payroll_conflicts_for_rule(UUID, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.payroll_conflicts_for_rule(UUID, DATE) TO authenticated;


-- ====================================================================================
-- VERIFICATION — see scripts/validate_migration_033.py, which runs all of this in a
-- transaction it rolls back. The assertions that matter:
--
-- 1. THE SHARED FIXTURE. evaluate_salary_rules() must return 5480 for doc 07 §6's example —
--    Rs.2,000 base + Rs.20 x 14 haircuts + 50% of Rs.6,400 facials — matching test_compute.py,
--    test_salary.py and salary.ts's salaryDevSelfCheck. Four implementations, one number.
--
-- 2. NO RULE IS NOT ZERO. evaluate_salary_rules('[]', lines) -> total NULL, and compute_payroll
--    returns gross_amount NULL with has_rule false. Never 0.
--
-- 3. AN UNKNOWN RULE KIND RAISES rather than being skipped:
--      SELECT public.evaluate_salary_rules('[{"kind":"bonus","amount":100}]', '[]');
--
-- 4. MID-PERIOD RAISE SPLITS. Two rules for one person (1 Aug and 15 Aug), then:
--      SELECT * FROM public.get_salary_rule_segments('<uid>', '2026-08-01', '2026-08-31');
--    -- expect exactly 2 rows: 1-14 and 15-31.
--
-- 5. OVERLAP IS IMPOSSIBLE. Two FINALISED runs covering the same day for one person must raise
--    (payroll_runs_no_overlap, or the trigger where btree_gist is absent).
--
-- 6. AN OPEN PERIOD CANNOT BE FINALISED:
--      SELECT public.finalise_payroll_run('<draft covering today>');   -- expect PERIOD NOT CLOSED
--
-- 7. UNMATCHED WORK BLOCKS FINALISE. Rio's live case: rule {flat_base 5000, per_item haircut 10}
--    with only a Beard Trim recorded. Expect UNMATCHED WORK, and expect it to succeed with
--    p_accept_unmatched => true.
--
-- 8. A PUBLISHED PAYSLIP IS IMMUTABLE. set_payroll_adjustments on a FINALISED run must raise.
--
-- 9. STAFF CANNOT SEE A DRAFT. As that staff member, SELECT from payroll_runs returns 0 rows
--    while the run is DRAFT, and 1 once FINALISED.
--
-- 10. COVERAGE. payroll_coverage() reports the whole window uncovered before any run, and the
--     remaining days after one is finalised.
-- ====================================================================================
