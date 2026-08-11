-- ====================================================================================
-- MIGRATION 028 — SALARY RULES, AND A READ THAT DOESN'T UNDERSTATE PAY
-- ====================================================================================
-- WHAT THIS IS FOR
-- ====================================================================================
-- A stylist asks the AI copilot "what is my salary this month, and how did you get that?"
-- and gets a real derivation: base + ₹/service + %-of-value, with the matched services
-- listed. Two things have to exist first, and neither does today.
--
--   1. SOMEWHERE TO PUT THE RULE. There is no salary concept in this schema at all — no
--      base pay, no pay cycle, no per-service rate, no payout ledger. The only primitive is
--      catalog_items.default_commission_percent, which has no UI and is therefore 0.00 on
--      every row in every salon.
--
--   2. A READ THAT RETURNS THE RIGHT ROWS. This is the subtle one. See below.
--
-- ====================================================================================
-- THE BUG THIS FIXES: STAFF PAY IS SILENTLY UNDERSTATED
-- ====================================================================================
-- Migration 024 scoped invoice_line_items SELECT to can_write_invoice_children(), which for
-- STAFF and APPRENTICE resolves to `invoices.created_by_user_id = auth.uid()` — bills THEY
-- rang up.
--
-- But earnings do not attach to who rang the bill up. They attach to
-- invoice_line_items.staff_user_id — who PERFORMED the service. On a busy counter one person
-- bills all day while others work the chairs, so for those others the two are almost never
-- the same row.
--
-- So a STAFF member querying their own earnings under their own RLS gets a subset of the
-- services they actually performed, with no error and no missing-data signal. Migration 024's
-- own comment block says this out loud and accepts it, because at the time only OWNER and
-- MANAGER could open a pay screen:
--
--     "A creator-only rule would silently understate a payout — a wrong number with no
--      error, which is the worst failure a pay screen can have. Only OWNER/MANAGER can open
--      that panel (StaffPage gates it) [...] so the totals stay correct."
--
-- The Counter plan breaks that assumption: STAFF are now a first-class audience for the pay
-- question. So the read has to move somewhere that can see the right rows, which is what
-- get_staff_earnings() below is. Widening the RLS policy instead was rejected — that would
-- also hand staff the line items, prices and commissions of bills they have no business
-- reading, to fix a query about themselves. A narrow SECURITY DEFINER function returning
-- only their own rows is the smaller blast radius.
--
-- ====================================================================================
-- WHY THE RULE IS STORED AS JSONB AND NOT AS COLUMNS
-- ====================================================================================
-- Because the shape is already fixed by something else. gemini-orchestrator's
-- services/compute/commission_calc.py consumes exactly this list:
--
--     [{"kind": "flat_base",        "amount":  2000},
--      {"kind": "per_item",         "group": "haircut", "amount": 20},
--      {"kind": "percent_of_value", "group": "facial",  "percent": 50}]
--
-- and its SUPPORTED_RULE_KINDS is the same closed vocabulary that services/semantic/plan.py
-- validates ad-hoc what-if plans against. Storing it in that shape means the rule goes from
-- this table into compute_rules() with no translation layer to drift — and an owner-set rule
-- and an AI what-if run through byte-identical arithmetic.
--
-- The CHECK constraint in section 1 is the SQL mirror of plan.py's _RULE_REQUIRED_FIELDS.
-- Two independent gates on one vocabulary, which is the pattern doc 07 asks for.
--
-- ====================================================================================
-- WHY RULES ARE INSERT-ONLY
-- ====================================================================================
-- No UPDATE. A change is a new row with a later effective_from, and the rule in force on a
-- date is the newest row at or before it.
--
-- If rules were mutable, raising someone's base in August would retroactively change what
-- July says it paid them. A pay figure that moves after the fact is not a pay figure, and
-- "the AI told me a different number last month" is not a conversation anyone wants to have
-- with their staff. The RLS in section 2 grants no UPDATE at all, to make that structural
-- rather than a convention.
--
-- ====================================================================================
-- NOTE ON commission_earned
-- ====================================================================================
-- This migration does NOT read invoice_line_items.commission_earned, on purpose. That column
-- is 0.00 on every bill ever created in this product (nothing writes it — see
-- NewWalkInPage.tsx:1622 and :1498), so anything reading it reports ₹0.
--
-- Salary here is computed from rules × recorded FACTS (quantity, unit_price), which are real
-- on every bill going back to the beginning. That makes historical months answerable with no
-- backfill, and it means fixing commission_earned later changes nothing about these answers.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Requires migration 027 (plan_code) only
-- for ordering tidiness; nothing here depends on it.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — THE TABLE
-- ====================================================================================

-- Used by the CHECK constraint below, so it must be IMMUTABLE and must not raise. Every
-- comparison against a number is done jsonb-to-jsonb rather than by casting: a cast would
-- throw a hard error on `{"amount": "twenty"}` instead of producing a clean constraint
-- violation, and Postgres does not guarantee OR short-circuits to protect the cast.
CREATE OR REPLACE FUNCTION public.is_valid_salary_rules(p_rules JSONB)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
AS $fn$
    SELECT jsonb_typeof(p_rules) = 'array'
       AND jsonb_array_length(p_rules) >= 1
       AND NOT EXISTS (
            SELECT 1
              FROM jsonb_array_elements(p_rules) AS r
             WHERE jsonb_typeof(r.value) <> 'object'
                OR COALESCE(r.value ->> 'kind', '')
                       NOT IN ('flat_base', 'per_item', 'percent_of_value')

                -- flat_base: a non-negative amount, no group.
                OR (r.value ->> 'kind' = 'flat_base' AND (
                        COALESCE(jsonb_typeof(r.value -> 'amount'), 'missing') <> 'number'
                     OR (r.value -> 'amount') < '0'::jsonb
                    ))

                -- per_item: a named group and a non-negative rupee rate per unit.
                OR (r.value ->> 'kind' = 'per_item' AND (
                        COALESCE(btrim(r.value ->> 'group'), '') = ''
                     OR COALESCE(jsonb_typeof(r.value -> 'amount'), 'missing') <> 'number'
                     OR (r.value -> 'amount') < '0'::jsonb
                    ))

                -- percent_of_value: a named group and a percentage in 0..100.
                OR (r.value ->> 'kind' = 'percent_of_value' AND (
                        COALESCE(btrim(r.value ->> 'group'), '') = ''
                     OR COALESCE(jsonb_typeof(r.value -> 'percent'), 'missing') <> 'number'
                     OR (r.value -> 'percent') < '0'::jsonb
                     OR (r.value -> 'percent') > '100'::jsonb
                    ))
       )
$fn$;

COMMENT ON FUNCTION public.is_valid_salary_rules(JSONB) IS
    'Validates a staff_salary_rules.rules payload against commission_calc.SUPPORTED_RULE_KINDS. '
    'SQL mirror of services/semantic/plan.py _RULE_REQUIRED_FIELDS. Migration 028.';


CREATE TABLE IF NOT EXISTS public.staff_salary_rules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,

    rules JSONB NOT NULL,
    effective_from DATE NOT NULL DEFAULT CURRENT_DATE,
    note TEXT,

    created_by_user_id UUID NOT NULL REFERENCES public.users(id),
    created_at TIMESTAMPTZ DEFAULT NOW(),

    -- One rule set per person per day. A second edit on the same day replaces it (the app
    -- deletes then re-inserts), which is the one case where losing history is right: a typo
    -- corrected within the minute is not a pay change.
    CONSTRAINT staff_salary_rules_unique_effective UNIQUE (branch_id, user_id, effective_from),
    CONSTRAINT staff_salary_rules_valid CHECK (public.is_valid_salary_rules(rules)),
    CONSTRAINT staff_salary_rules_note_len CHECK (note IS NULL OR length(note) <= 500)
);

COMMENT ON TABLE public.staff_salary_rules IS
    'How each staff member''s pay is calculated. Insert-only history: a change is a new row '
    'with a later effective_from, so a past month''s figure never moves. rules is the exact '
    'shape commission_calc.compute_rules() consumes. Migration 028.';

-- The lookup is always "newest row at or before this date, for this person".
CREATE INDEX IF NOT EXISTS idx_salary_rules_lookup
    ON public.staff_salary_rules (user_id, effective_from DESC);

-- get_staff_earnings() filters lines by performer and date. Without this it is a seq scan on
-- the largest table in the schema, on a screen a stylist opens every day.
--
-- ⚠ THE ONLY STATEMENT IN THESE FOUR MIGRATIONS THAT TOUCHES A HOT PRODUCTION TABLE.
--
-- A plain CREATE INDEX takes a SHARE lock on invoice_line_items, which blocks INSERTs for as
-- long as the build takes. That table is written on every single bill, so while this runs,
-- billing stalls.
--
-- At current size (low thousands of rows) that is single-digit milliseconds and not worth
-- ceremony. If invoice_line_items has grown past ~100k rows, do NOT run this line as part of
-- the file. Run it separately, outside a transaction, as:
--
--     CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_line_items_staff_created
--         ON public.invoice_line_items (staff_user_id, created_at);
--
-- CONCURRENTLY never blocks writes, but it cannot run inside a transaction block — so it has to
-- be its own execution, and if it fails it leaves an INVALID index behind that must be dropped
-- before retrying. Check first:
--
--     SELECT count(*) FROM public.invoice_line_items;
--     -- and afterwards, that the index is valid:
--     SELECT indexrelid::regclass, indisvalid FROM pg_index
--      WHERE indexrelid = 'idx_line_items_staff_created'::regclass;
CREATE INDEX IF NOT EXISTS idx_line_items_staff_created
    ON public.invoice_line_items (staff_user_id, created_at);


-- ====================================================================================
-- SECTION 2 — RLS
-- ====================================================================================
-- Read: your own always; OWNER org-wide; MANAGER their branch.
-- Write: OWNER only, INSERT and DELETE. No UPDATE for anyone (see header).

ALTER TABLE public.staff_salary_rules ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Salary_Rules_Select" ON public.staff_salary_rules;
DROP POLICY IF EXISTS "Salary_Rules_Insert" ON public.staff_salary_rules;
DROP POLICY IF EXISTS "Salary_Rules_Delete" ON public.staff_salary_rules;

/*
 * Everyone can read their OWN rule unconditionally — including APPRENTICE. A person is
 * entitled to know how their pay is calculated, and a pay rule they cannot see is not a
 * rule, it is an assertion.
 */
CREATE POLICY "Salary_Rules_Select" ON public.staff_salary_rules FOR SELECT
    USING (
        org_id = public.current_org_id()
        AND (
              user_id = auth.uid()
              OR public.current_role_name() = 'OWNER'
              OR (public.current_role_name() = 'MANAGER'
                  AND branch_id = public.current_branch_id())
            )
    );

CREATE POLICY "Salary_Rules_Insert" ON public.staff_salary_rules FOR INSERT
    WITH CHECK (
        org_id = public.current_org_id()
        AND public.current_role_name() = 'OWNER'
        AND created_by_user_id = auth.uid()
    );

/*
 * DELETE is for correcting a mistake, and for the app's same-day replace. It is NOT how you
 * change a rule going forward — that is a new row with a later effective_from.
 */
CREATE POLICY "Salary_Rules_Delete" ON public.staff_salary_rules FOR DELETE
    USING (
        org_id = public.current_org_id()
        AND public.current_role_name() = 'OWNER'
    );

-- Note the absence of a Salary_Rules_Update policy. With RLS enabled and no permissive
-- UPDATE policy, every UPDATE matches zero rows. That is intentional and load-bearing.


-- ====================================================================================
-- SECTION 3 — WHICH RULE IS IN FORCE
-- ====================================================================================
-- Deliberately NOT security definer: the RLS above already encodes exactly who may read
-- whose rule, so this only needs to encode "which row wins on a given date". Centralised so
-- the owner's preview screen, the AI tool and any future payroll report cannot disagree.

CREATE OR REPLACE FUNCTION public.get_effective_salary_rules(p_user_id UUID, p_as_of DATE DEFAULT CURRENT_DATE)
RETURNS TABLE (
    rules JSONB,
    effective_from DATE,
    note TEXT
)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $fn$
    SELECT r.rules, r.effective_from, r.note
      FROM public.staff_salary_rules r
     WHERE r.user_id = p_user_id
       AND r.effective_from <= p_as_of
     ORDER BY r.effective_from DESC
     LIMIT 1
$fn$;

COMMENT ON FUNCTION public.get_effective_salary_rules(UUID, DATE) IS
    'The salary rule in force for this person on this date: newest effective_from at or '
    'before it. Returns zero rows when no rule was ever set — which the caller must treat as '
    '"unknown", never as zero pay. Migration 028.';

-- The unambiguous self-only wrapper. The AI tool calls THIS one rather than passing a user
-- id, so a staff caller's tool surface has no parameter that could point at a colleague.
CREATE OR REPLACE FUNCTION public.get_my_salary_rules(p_as_of DATE DEFAULT CURRENT_DATE)
RETURNS TABLE (
    rules JSONB,
    effective_from DATE,
    note TEXT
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
-- SECTION 4 — THE EARNINGS READ
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.get_staff_earnings(
    p_user_id UUID,
    p_from DATE,
    p_to DATE
)
RETURNS TABLE (
    service_group TEXT,
    item_name TEXT,
    quantity NUMERIC,
    revenue NUMERIC,
    invoice_id UUID,
    performed_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_org_id    UUID := public.current_org_id();
    v_role      TEXT := public.current_role_name();
    v_branch_id UUID := public.current_branch_id();
    v_target    UUID := COALESCE(p_user_id, auth.uid());
    v_tz        TEXT;
    v_start     TIMESTAMPTZ;
    v_end       TIMESTAMPTZ;
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'NO CONTEXT: call set_user_context() first.';
    END IF;

    IF p_from IS NULL OR p_to IS NULL OR p_to < p_from THEN
        RAISE EXCEPTION 'INVALID RANGE: p_from must be on or before p_to.';
    END IF;

    -- ── Authorization ────────────────────────────────────────────────────────────────
    -- Your own earnings: always. This is the case that exists at all only because of this
    -- function — see the header.
    IF v_target <> auth.uid() THEN
        -- Somebody else's: OWNER anywhere in their org, MANAGER only for someone who works
        -- at the branch they are currently in. Anyone else, no.
        IF v_role = 'OWNER' THEN
            IF NOT EXISTS (
                SELECT 1 FROM public.memberships m
                 WHERE m.user_id = v_target AND m.org_id = v_org_id
            ) THEN
                RAISE EXCEPTION 'ACCESS DENIED: that person is not in your salon.';
            END IF;
        ELSIF v_role = 'MANAGER' THEN
            IF v_branch_id IS NULL OR NOT EXISTS (
                SELECT 1 FROM public.staff_branch_assignments a
                 WHERE a.user_id = v_target AND a.branch_id = v_branch_id
            ) THEN
                RAISE EXCEPTION 'ACCESS DENIED: that person does not work at this branch.';
            END IF;
        ELSE
            RAISE EXCEPTION 'ACCESS DENIED: you can only see your own earnings.';
        END IF;
    END IF;

    -- ── Period, in the salon's own clock ─────────────────────────────────────────────
    -- Never CURRENT_DATE. A bill rung at 00:30 IST belongs to the previous salon day for a
    -- shop that closes at 01:00, and the server is not in the salon's timezone.
    v_tz    := public.org_timezone(v_org_id, v_branch_id);
    v_start := (p_from::timestamp) AT TIME ZONE v_tz;
    v_end   := ((p_to + 1)::timestamp) AT TIME ZONE v_tz;   -- exclusive

    RETURN QUERY
    SELECT
        lower(btrim(li.item_name))                          AS service_group,
        li.item_name,
        COALESCE(li.quantity, 1)::numeric                   AS quantity,
        -- Identical to gemini-orchestrator's stylist.py:38 and semantic/compiler.py:181-183.
        -- Three code paths, one definition of what a line earned, so a stylist's pay screen
        -- and the owner's revenue report can never disagree about the same line.
        (COALESCE(li.quantity, 1) * li.unit_price
            - COALESCE(li.line_discount_amount, 0))::numeric AS revenue,
        li.invoice_id,
        li.created_at                                        AS performed_at
      FROM public.invoice_line_items li
      JOIN public.invoices i ON i.id = li.invoice_id
     WHERE li.staff_user_id = v_target
       AND i.org_id = v_org_id
       -- An allow-list, not a deny-list. You are not paid for a draft, a voided bill or a
       -- refund; and if a new invoice_status is ever added, it should have to opt IN to
       -- being payable rather than start counting toward wages by default.
       AND i.status = 'COMPLETED'
       AND li.created_at >= v_start
       AND li.created_at <  v_end
     ORDER BY li.created_at;
END;
$fn$;

COMMENT ON FUNCTION public.get_staff_earnings(UUID, DATE, DATE) IS
    'Line items a person PERFORMED (staff_user_id) in a period, for salary calculation. '
    'SECURITY DEFINER because migration 024 scopes STAFF reads of invoice_line_items to bills '
    'they CREATED, which silently omits services performed on a colleague''s bill and '
    'understates pay. Self always; OWNER org-wide; MANAGER own branch. Migration 028.';

-- Self-only wrapper, for the same reason as get_my_salary_rules: the tool the AI exposes to
-- a stylist should have no argument that can name someone else.
CREATE OR REPLACE FUNCTION public.get_my_earnings(p_from DATE, p_to DATE)
RETURNS TABLE (
    service_group TEXT,
    item_name TEXT,
    quantity NUMERIC,
    revenue NUMERIC,
    invoice_id UUID,
    performed_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $fn$
    SELECT * FROM public.get_staff_earnings(auth.uid(), p_from, p_to)
$fn$;

COMMENT ON FUNCTION public.get_my_earnings(DATE, DATE) IS
    'get_staff_earnings() pinned to the caller. What the AI salary tool calls. Migration 028.';

REVOKE ALL ON FUNCTION public.get_staff_earnings(UUID, DATE, DATE) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_my_earnings(DATE, DATE)          FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_staff_earnings(UUID, DATE, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_my_earnings(DATE, DATE)          TO authenticated;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1. The CHECK rejects malformed rules. As an OWNER session, each of these must FAIL:
--
--      INSERT INTO staff_salary_rules (org_id, branch_id, user_id, rules, created_by_user_id)
--      VALUES ('<org>','<branch>','<staff>', '[{"kind":"per_item","group":"haircut"}]', auth.uid());
--      -- missing amount → violates staff_salary_rules_valid
--
--      ... '[{"kind":"bonus","amount":100}]'          -- unknown kind
--      ... '[{"kind":"flat_base","amount":"2000"}]'   -- amount is a string, not a number
--      ... '[{"kind":"percent_of_value","group":"facial","percent":150}]'  -- >100
--      ... '[]'                                       -- empty
--
--    And this must SUCCEED:
--      ... '[{"kind":"flat_base","amount":2000},
--             {"kind":"per_item","group":"haircut","amount":20},
--             {"kind":"percent_of_value","group":"facial","percent":50}]'
--
-- 2. No UPDATE path exists. As the OWNER who inserted it:
--
--      UPDATE staff_salary_rules SET rules = '[{"kind":"flat_base","amount":9999}]';
--      -- expect: UPDATE 0.  Zero rows, not an error — that is RLS with no UPDATE policy.
--
-- 3. THE IMPORTANT ONE — the understated-pay bug is actually fixed. Set up the exact shape:
--
--      a. staff A and staff B both at the same branch
--      b. sign in as B, ring up a bill, and set the line's stylist to A
--      c. sign in as A and run:
--
--           SELECT count(*) FROM invoice_line_items WHERE staff_user_id = auth.uid();
--           -- the OLD path. Will NOT include the line B rang up. This is the bug.
--
--           SELECT count(*) FROM get_my_earnings(CURRENT_DATE, CURRENT_DATE);
--           -- MUST include it. If these two numbers are equal, this migration achieved
--           -- nothing and the AI will underpay every stylist who doesn't do the billing.
--
-- 4. Cross-staff reads are refused. As staff A:
--
--      SELECT * FROM get_staff_earnings('<staff B uuid>', CURRENT_DATE, CURRENT_DATE);
--      -- expect: ACCESS DENIED: you can only see your own earnings.
--
--    As OWNER, the same call must succeed (this is what the salary-rule preview screen uses).
--
-- 5. Drafts and voids do not pay. Create a DRAFT invoice with a line for staff A, then:
--
--      SELECT count(*) FROM get_my_earnings(CURRENT_DATE, CURRENT_DATE);  -- unchanged
--
-- 6. Rule precedence by date. Insert two rules for one person, effective_from '2026-01-01'
--    and '2026-08-01', then:
--
--      SELECT effective_from FROM get_effective_salary_rules('<staff>', '2026-07-15');
--      -- expect 2026-01-01
--      SELECT effective_from FROM get_effective_salary_rules('<staff>', '2026-08-15');
--      -- expect 2026-08-01
--      SELECT count(*) FROM get_effective_salary_rules('<staff>', '2025-06-01');
--      -- expect 0 rows — NOT a zero-pay rule. The caller must say "no rule set", never "₹0".
-- ====================================================================================
