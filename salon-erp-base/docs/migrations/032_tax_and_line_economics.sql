-- ====================================================================================
-- MIGRATION 032 — TAX, DISCOUNT APPORTIONMENT, AND ONE DEFINITION OF WHAT A LINE EARNED
-- ====================================================================================
-- WHY THIS EXISTS
-- ====================================================================================
-- Three defects, one root cause: money arithmetic is implemented in six places and they
-- disagree.
--
--   1. `invoices.discount_amount` is invisible to pay. Every implementation of "what a line
--      earned" is `qty * unit_price - line_discount_amount` — stylist.py:61, services.py:21,
--      compiler.py:198, 028_salary_rules.sql:378, salary.ts:127, InvoiceEditModal.tsx:175 —
--      and none of them subtract the bill-level discount. A read-only audit found 14 of 92
--      invoices carry one (Rs.485 total) and ZERO carry a line-level one, because no UI has
--      ever offered a line-level discount. So 100% of real discounts sit in the column that
--      100% of pay calculations skip.
--
--   2. There is no tax anywhere. `invoices.tax_amount` exists and is 0.00 on all 92 rows;
--      `invoice_line_items` has no tax column at all; `catalog_items` has no rate. Services
--      and products are taxed differently under GST, so a single per-salon rate cannot work.
--
--   3. `invoice_line_items.commission_earned` is a second source of truth for pay, competing
--      with `staff_salary_rules`. It is 0.00 on all 113 lines and
--      `catalog_items.default_commission_percent` is 0.00 on all 153 items, so it has never
--      produced a correct number — but two AI tools read it and report Rs.0 as fact.
--
-- ====================================================================================
-- WHY THE ARITHMETIC GOES IN A TRIGGER AND NOT IN THE WRITERS
-- ====================================================================================
-- There are FOUR independent invoice writers:
--
--   create_walkin_bill()               029_create_walkin_bill.sql:81   <- PureBillPage only
--   direct PostgREST inserts           NewWalkInPage.tsx:1378,1461,1480,1507,1605,1630
--   auto_apply_approved_invoice_edit() a trigger; lives ONLY in the live DB, not in this dir
--   check_in_appointment()             013b_arrival_and_checkin.sql:305
--
-- Putting tax resolution and discount apportionment in each of them guarantees they drift —
-- that is exactly how the six formulas above came to exist. So it goes in ONE statement-level
-- trigger calling `reapportion_invoice()`. Three of the four writers are never touched and
-- still get correct behaviour.
--
-- ====================================================================================
-- WHY INCLUSIVE PRICING IS LOAD-BEARING, NOT COSMETIC
-- ====================================================================================
-- Under INCLUSIVE, tax is carved OUT of the price the customer already pays: a Rs.300 haircut
-- stays Rs.300 and Rs.45.76 of it becomes tax. `invoices.total_amount` therefore NEVER moves.
--
-- That is what makes this migration safe against a live salon:
--   * create_walkin_bill's payment-balance assertion (029:206-210) still passes untouched.
--   * NewWalkInPage's client-computed totals (NewWalkInPage.tsx:1020-1023) still agree.
--   * Every reader of total_amount — FinancePage, Dashboard, customer LTV, WhatsApp
--     templates, the public receipt — is unaffected.
--
-- EXCLUSIVE would add tax on top, moving every total and breaking all of the above. It is
-- therefore NOT permitted by the CHECK constraint in section 1 yet; enabling it is a separate
-- task that must update the writers first. Fail closed, not "mostly works".
--
-- ====================================================================================
-- WHY TAX TREATMENT IS SNAPSHOTTED ON THE INVOICE
-- ====================================================================================
-- Sayali Beauty Parlour is not GST-registered today (0 taxed invoices). When she crosses the
-- threshold and registers, her existing 92 bills must remain tax-free forever — a GST invoice
-- records what was actually remitted, and rates change by notification besides.
--
-- If tax were resolved from current settings at read time, registering would retroactively
-- add tax to every historical bill. So `invoices.tax_mode` is written ONCE, at creation, and
-- `reapportion_invoice` honours the stored value for any invoice that already has one. Only a
-- brand-new invoice consults settings. Every existing row defaults to 'NONE' and can never
-- gain tax.
--
-- Same reasoning that already makes `unit_price` and `item_name` snapshots rather than joins.
--
-- ====================================================================================
-- HOW TO RUN: whole file, one execution. Idempotent — safe to re-run.
-- Requires 028 (staff_salary_rules) and 029 (create_walkin_bill) only for ordering tidiness.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — PER-SALON POLICY
-- ====================================================================================
-- Lives in `public`, deliberately, even though `ai.salon_rulebook` looks like the natural
-- home. The settings SCREEN is React, React reads through PostgREST, and the `ai` schema is
-- deliberately not on Supabase's Exposed schemas list (ai_01_schema_and_roles.sql) — so a
-- setting stored there is unreachable from the app that has to edit it.

CREATE TABLE IF NOT EXISTS public.salon_settings (
    branch_id UUID PRIMARY KEY REFERENCES public.branches(id) ON DELETE CASCADE,
    org_id    UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,

    -- ── Tax ──────────────────────────────────────────────────────────────────────────
    tax_enabled              BOOLEAN      NOT NULL DEFAULT false,
    -- 'NONE' is not the same as tax_enabled=false: the flag is the owner's switch, the mode
    -- is what gets stamped onto new invoices. Keeping both means turning tax off does not
    -- rewrite what already-issued bills say about themselves.
    tax_mode                 TEXT         NOT NULL DEFAULT 'INCLUSIVE',
    default_tax_rate_service NUMERIC(5,2) NOT NULL DEFAULT 18.00,
    default_tax_rate_product NUMERIC(5,2) NOT NULL DEFAULT 18.00,
    gstin                    TEXT,

    -- ── Discounts ────────────────────────────────────────────────────────────────────
    discounts_enabled BOOLEAN NOT NULL DEFAULT true,
    -- Who absorbs a discount, for PAY purposes only. This never changes what the customer is
    -- charged.
    --   SALON_ABSORBS  commission on rate card; the owner eats the discount.  <- default,
    --                  because it is what the code already did by accident, so switching to
    --                  it changes nobody's pay on deploy.
    --   PRO_RATA       commission on what was actually collected for that line.
    discount_policy TEXT NOT NULL DEFAULT 'SALON_ABSORBS',

    -- ── Payroll ──────────────────────────────────────────────────────────────────────
    -- Whether a flat base salary is reduced for absence. Default OFF: plenty of salons track
    -- attendance for discipline and still pay the full base. Consumed by migration 033.
    base_proration BOOLEAN NOT NULL DEFAULT false,

    updated_by_user_id UUID REFERENCES public.users(id),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- EXCLUSIVE is deliberately absent. See the header: it moves total_amount, which breaks
    -- create_walkin_bill's payment assertion and every reader of that column. Widen this
    -- constraint only in the same migration that updates the four writers.
    CONSTRAINT salon_settings_tax_mode  CHECK (tax_mode IN ('NONE', 'INCLUSIVE')),
    CONSTRAINT salon_settings_policy    CHECK (discount_policy IN ('SALON_ABSORBS', 'PRO_RATA')),
    CONSTRAINT salon_settings_svc_rate  CHECK (default_tax_rate_service BETWEEN 0 AND 100),
    CONSTRAINT salon_settings_prod_rate CHECK (default_tax_rate_product BETWEEN 0 AND 100),
    CONSTRAINT salon_settings_gstin_len CHECK (gstin IS NULL OR length(btrim(gstin)) = 15)
);

COMMENT ON TABLE public.salon_settings IS
    'Per-branch tax and discount policy. In `public` rather than `ai` because the settings '
    'screen reads it through PostgREST and the `ai` schema is not exposed. Migration 032.';

COMMENT ON COLUMN public.salon_settings.discount_policy IS
    'Whose PAY absorbs a discount. Never affects what the customer is charged. '
    'SALON_ABSORBS matches the behaviour the code had before this migration existed.';

-- One row per branch, created lazily on first read (see resolve_salon_settings below), so no
-- backfill is required and a new branch needs no extra insert at signup.

ALTER TABLE public.salon_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Salon_Settings_Select" ON public.salon_settings;
DROP POLICY IF EXISTS "Salon_Settings_Insert" ON public.salon_settings;
DROP POLICY IF EXISTS "Salon_Settings_Update" ON public.salon_settings;

-- Everyone in the salon may READ it: a stylist is entitled to know whether their commission
-- is computed on rate card or on what was collected. That is not a secret, it is the terms.
CREATE POLICY "Salon_Settings_Select" ON public.salon_settings FOR SELECT
    USING (org_id = public.current_org_id());

-- OWNER only for both writes. A MANAGER must not be able to change how pay is computed —
-- the owner bears the cost, so the owner makes the decision. Same posture as
-- 028_salary_rules.sql's Salary_Rules_Insert.
CREATE POLICY "Salon_Settings_Insert" ON public.salon_settings FOR INSERT
    WITH CHECK (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

CREATE POLICY "Salon_Settings_Update" ON public.salon_settings FOR UPDATE
    USING      (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER')
    WITH CHECK (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- No DELETE policy: settings are updated, never removed. With RLS on and no permissive
-- DELETE policy, every DELETE matches zero rows. Intentional.


-- ====================================================================================
-- SECTION 2 — PER-ITEM TAX RATE
-- ====================================================================================
-- Nullable on purpose: NULL means "use the branch default for this item's type", so a salon
-- that taxes everything at one rate never has to touch 153 catalog rows, while one selling
-- both services and retail products can set each independently.

ALTER TABLE public.catalog_items
    ADD COLUMN IF NOT EXISTS tax_rate_pct NUMERIC(5,2),
    ADD COLUMN IF NOT EXISTS hsn_sac_code TEXT;

DO $$ BEGIN
    ALTER TABLE public.catalog_items
        ADD CONSTRAINT catalog_items_tax_rate CHECK (tax_rate_pct IS NULL OR tax_rate_pct BETWEEN 0 AND 100);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMENT ON COLUMN public.catalog_items.tax_rate_pct IS
    'GST rate for this item. NULL = fall back to salon_settings.default_tax_rate_service or '
    '_product depending on this row''s `type`. Migration 032.';
COMMENT ON COLUMN public.catalog_items.hsn_sac_code IS
    'HSN (product) or SAC (service) code. Legally required on a GST invoice line. Migration 032.';


-- ====================================================================================
-- SECTION 3 — THE LINE COLUMNS
-- ====================================================================================
-- All additive with defaults, so adding them changes no existing behaviour and no reader
-- breaks. `taxable_value` is GENERATED, which is the important choice: it cannot drift from
-- its inputs, it needs no backfill, and it is automatically correct for all 113 existing rows
-- the moment it exists.

ALTER TABLE public.invoice_line_items
    ADD COLUMN IF NOT EXISTS bill_discount_share NUMERIC(10,2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS tax_rate_pct        NUMERIC(5,2)  NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS tax_amount          NUMERIC(10,2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS hsn_sac_code        TEXT;

-- Added second, because a generated column can only be created once the columns it reads
-- already exist.
DO $$ BEGIN
    ALTER TABLE public.invoice_line_items
        ADD COLUMN taxable_value NUMERIC(12,2)
        GENERATED ALWAYS AS (
            GREATEST(COALESCE(quantity, 1), 1) * unit_price
                - COALESCE(line_discount_amount, 0)
                - COALESCE(bill_discount_share, 0)
        ) STORED;
EXCEPTION WHEN duplicate_column THEN NULL; END $$;

COMMENT ON COLUMN public.invoice_line_items.bill_discount_share IS
    'This line''s apportioned share of invoices.discount_amount, by line value, allocated in '
    'whole paise by largest remainder so the shares sum EXACTLY to the bill discount. Written '
    'by reapportion_invoice(). Migration 032.';
COMMENT ON COLUMN public.invoice_line_items.taxable_value IS
    'GENERATED: qty*unit_price - line_discount - bill_discount_share. The GST taxable value, '
    'and the pay base under PRO_RATA. Cannot drift from its inputs. Migration 032.';
COMMENT ON COLUMN public.invoice_line_items.tax_rate_pct IS
    'The rate actually applied to THIS line at the moment of sale — a snapshot, not a join. '
    'Rates change by notification; a past bill must keep saying what it said. Migration 032.';

-- The second source of truth for pay. Provably never used: 0 non-zero values across all 113
-- lines, and default_commission_percent is 0.00 on all 153 catalog items, so anything reading
-- it reports Rs.0 with total confidence. Pay is derived from staff_salary_rules (028).
COMMENT ON COLUMN public.invoice_line_items.commission_earned IS
    'DEPRECATED (migration 032). Never a reliable figure — 0.00 on every line ever written. '
    'Pay is derived from staff_salary_rules via commission_calc.compute_rules(). Do NOT read '
    'this column; it is retained only so existing SELECTs keep parsing.';

-- Superseded by staff_salary_rules' flat_base rule kind, which is effective-dated and
-- insert-only. This column is a single mutable value with no history: 15 members, all 0.00,
-- and no code in the repo reads or writes it.
COMMENT ON COLUMN public.memberships.base_salary IS
    'DEPRECATED (migration 032). Use staff_salary_rules with {"kind":"flat_base"} — that one '
    'is effective-dated, so raising someone''s base in August cannot change what July paid.';


-- ====================================================================================
-- SECTION 4 — TAX TREATMENT, SNAPSHOTTED ON THE INVOICE
-- ====================================================================================

-- DELIBERATELY NULLABLE, WITH NO DEFAULT. The three states are distinct and collapsing any
-- two of them is a real bug:
--
--   NULL         never stamped -> resolve from current settings, then stamp. A new bill.
--   'NONE'       stamped as untaxed, permanently. Never re-resolved.
--   'INCLUSIVE'  stamped as taxed at the rates in force then.
--
-- The first draft of this migration used `NOT NULL DEFAULT 'NONE'`, which made "never stamped"
-- and "definitively untaxed" the same value — so switching GST on retroactively taxed an
-- already-issued bill the moment anybody touched it. A test caught it adding Rs.45.76 to a
-- June invoice.
ALTER TABLE public.invoices
    ADD COLUMN IF NOT EXISTS tax_mode TEXT;

DO $$ BEGIN
    ALTER TABLE public.invoices
        ADD CONSTRAINT invoices_tax_mode
        CHECK (tax_mode IS NULL OR tax_mode IN ('NONE', 'INCLUSIVE'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMENT ON COLUMN public.invoices.tax_mode IS
    'How tax was treated on THIS bill, stamped once and never re-resolved. NULL means not yet '
    'stamped (a new bill); ''NONE'' means permanently untaxed. Every row that predates this '
    'migration is explicitly stamped ''NONE'', so registering for GST later can never '
    'retroactively tax an old invoice. INCLUSIVE means the tax is carved out of total_amount, '
    'which therefore does not move. Migration 032.';

-- Stamp every pre-existing invoice explicitly. These were issued by an unregistered salon and
-- must stay untaxed for good, however the settings change later.
UPDATE public.invoices SET tax_mode = 'NONE' WHERE tax_mode IS NULL;


-- ====================================================================================
-- SECTION 5 — SETTINGS RESOLUTION
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.resolve_salon_settings(p_branch_id UUID)
RETURNS public.salon_settings
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $fn$
    -- COALESCE against a synthetic default row rather than requiring a row to exist. A branch
    -- that has never opened the settings screen behaves exactly like one with defaults, so
    -- there is no "settings missing" state for any caller to handle.
    SELECT COALESCE(
        (SELECT s FROM public.salon_settings s WHERE s.branch_id = p_branch_id),
        ROW(
            p_branch_id,
            (SELECT b.org_id FROM public.branches b WHERE b.id = p_branch_id),
            false, 'INCLUSIVE', 18.00, 18.00, NULL,
            true, 'SALON_ABSORBS',
            false,
            NULL, NOW()
        )::public.salon_settings
    )
$fn$;

COMMENT ON FUNCTION public.resolve_salon_settings(UUID) IS
    'Branch settings, or the defaults if no row exists yet. Means no backfill and no '
    '"unconfigured" state for callers to special-case. Migration 032.';


-- ====================================================================================
-- SECTION 6 — THE ONE IMPLEMENTATION OF THE ARITHMETIC
-- ====================================================================================
-- Order is fixed by GST law, not by preference: tax applies to the taxable value AFTER
-- discount. So the bill-level discount must be apportioned BEFORE tax can be computed, which
-- is also why this cannot be a per-row trigger — apportionment needs the whole bill.
--
--     rate_card      = qty * unit_price
--                    - line_discount_amount
--                    - bill_discount_share        <- apportioned here
--                    = taxable_value              (generated column)
--     INCLUSIVE: base = taxable_value / (1 + r/100);  tax = taxable_value - base
--
-- ROUNDING IS THE PART THAT MATTERS
-- --------------------------------------------------------------------------------------
-- Rs.20 split three ways is Rs.6.67 x 3 = Rs.20.01. Allocate naively and the shares stop
-- summing to the discount, so line-level totals stop matching invoice-level totals, and the
-- finance page and the salary page disagree by paise that compound. That is how a finance
-- module becomes untrustworthy.
--
-- So: everything in integer paise, allocated by LARGEST REMAINDER, with the leftover paise
-- going to the largest lines. Ties break on line value then id, so a re-run is identical.

CREATE OR REPLACE FUNCTION public.reapportion_invoice(p_invoice_id UUID)
RETURNS VOID
LANGUAGE plpgsql
-- SECURITY DEFINER because this runs from a trigger on behalf of whoever wrote the bill, and
-- must be able to update sibling line rows regardless of that caller's RLS scope.
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_inv        RECORD;
    v_settings   public.salon_settings;
    v_mode        TEXT;
    v_discount_p  BIGINT;
    v_tax_total   NUMERIC(12,2);
    v_share_total NUMERIC(12,2);
BEGIN
    SELECT id, branch_id, discount_amount, tax_mode
      INTO v_inv
      FROM public.invoices
     WHERE id = p_invoice_id;

    IF v_inv.id IS NULL THEN
        RETURN;   -- lines deleted along with their invoice; nothing to do
    END IF;

    -- The invoice's OWN stamp wins, INCLUDING 'NONE'. Only an unstamped (NULL) bill consults
    -- current settings — that is precisely what stops a later GST registration from taxing
    -- bills that were issued before it. Do not "optimise" this into `<> 'NONE'`.
    IF v_inv.tax_mode IS NOT NULL THEN
        v_mode := v_inv.tax_mode;
    ELSE
        v_settings := public.resolve_salon_settings(v_inv.branch_id);
        IF v_settings.tax_enabled THEN
            v_mode := v_settings.tax_mode;
        ELSE
            v_mode := 'NONE';
        END IF;
    END IF;

    v_discount_p := round(COALESCE(v_inv.discount_amount, 0) * 100)::BIGINT;

    -- ── Step 1: apportion the bill discount ──────────────────────────────────────────
    WITH base AS (
        SELECT li.id,
               round((GREATEST(COALESCE(li.quantity, 1), 1) * li.unit_price
                        - COALESCE(li.line_discount_amount, 0)) * 100)::BIGINT AS net_p
          FROM public.invoice_line_items li
         WHERE li.invoice_id = p_invoice_id
    ),
    tot AS (
        -- The ::BIGINT cast is load-bearing. SUM() over a BIGINT returns NUMERIC in Postgres
        -- (overflow safety), and BIGINT / NUMERIC is NUMERIC division — so without this cast
        -- `floor_p` below comes out as 62.5 rather than 62, the floor/remainder decomposition
        -- stops meaning anything, and assigning 0.625 to a NUMERIC(10,2) column silently
        -- rounds it to 0.63. Three lines like that leak a paisa off every bill.
        SELECT COALESCE(SUM(GREATEST(net_p, 0)), 0)::BIGINT AS total_p FROM base
    ),
    split AS (
        SELECT b.id,
               b.net_p,
               -- Integer division on two BIGINTs: a true floor, in whole paise.
               CASE WHEN t.total_p <= 0 THEN 0::BIGINT
                    ELSE (v_discount_p * GREATEST(b.net_p, 0)) / t.total_p END AS floor_p,
               CASE WHEN t.total_p <= 0 THEN 0::BIGINT
                    ELSE (v_discount_p * GREATEST(b.net_p, 0)) % t.total_p END AS remainder
          FROM base b CROSS JOIN tot t
    ),
    ranked AS (
        SELECT s.*,
               row_number() OVER (ORDER BY s.remainder DESC, s.net_p DESC, s.id) AS rn
          FROM split s
    ),
    leftover AS (
        SELECT v_discount_p - COALESCE(SUM(floor_p), 0) AS extra_p FROM split
    )
    UPDATE public.invoice_line_items li
       SET bill_discount_share =
               (r.floor_p + CASE WHEN r.rn <= l.extra_p THEN 1 ELSE 0 END) / 100.0
      FROM ranked r CROSS JOIN leftover l
     WHERE li.id = r.id
       -- Skip the write when nothing changed, so a no-op edit does not churn the table or
       -- re-fire the trigger.
       AND li.bill_discount_share
           <> (r.floor_p + CASE WHEN r.rn <= l.extra_p THEN 1 ELSE 0 END) / 100.0;

    -- ── Step 1b: prove the allocation did not leak ───────────────────────────────────
    -- With whole-paise largest-remainder allocation the shares sum to the discount exactly, by
    -- construction — so a mismatch here is a logic error, not a rounding limit. The first
    -- version of this function leaked a paisa on 3-line bills (SUM() over BIGINT returns
    -- NUMERIC, so the "floor" was never a floor) and nothing would have noticed.
    --
    -- WARNING and not EXCEPTION, deliberately: this runs inside the trigger that fires while a
    -- customer is being charged. The apportionment only affects PAY — total_amount is
    -- untouched — so refusing the INSERT would take a salon's till down over a commission
    -- defect. The hard gate belongs where the money actually leaves: migration 033's payroll
    -- run refuses to finalise unless every line reconciles.
    SELECT COALESCE(SUM(bill_discount_share), 0) INTO v_share_total
      FROM public.invoice_line_items WHERE invoice_id = p_invoice_id;

    IF round(v_share_total, 2) <> round(COALESCE(v_inv.discount_amount, 0), 2) THEN
        RAISE WARNING
            'APPORTIONMENT LEAK on invoice %: shares sum to % but the bill discount is %. '
            'Pay figures for this bill will be wrong; payroll will refuse to finalise it.',
            p_invoice_id, v_share_total, v_inv.discount_amount;
    END IF;

    -- ── Step 2: resolve the rate and carve the tax ───────────────────────────────────
    -- taxable_value is generated, so by this point it already reflects step 1.
    IF v_mode = 'NONE' THEN
        UPDATE public.invoice_line_items
           SET tax_rate_pct = 0, tax_amount = 0
         WHERE invoice_id = p_invoice_id
           AND (tax_rate_pct <> 0 OR tax_amount <> 0);
    ELSE
        UPDATE public.invoice_line_items li
           SET tax_rate_pct = res.rate,
               -- INCLUSIVE: the price already contains the tax, so carve it out rather than
               -- adding it on. A Rs.118 line at 18% has a Rs.100 base and Rs.18 of tax --
               -- which is also the commission base, because tax was never the salon's money.
               tax_amount   = round(li.taxable_value - (li.taxable_value / (1 + res.rate / 100.0)), 2)
          FROM (
            SELECT l2.id,
                   COALESCE(
                       ci.tax_rate_pct,
                       CASE WHEN ci.type = 'PRODUCT' THEN s.default_tax_rate_product
                            ELSE s.default_tax_rate_service END,
                       0
                   ) AS rate
              FROM public.invoice_line_items l2
              LEFT JOIN public.catalog_items ci ON ci.id = l2.catalog_item_id
              CROSS JOIN public.resolve_salon_settings(v_inv.branch_id) s
             WHERE l2.invoice_id = p_invoice_id
          ) res
         WHERE li.id = res.id
           AND (li.tax_rate_pct <> res.rate
                OR li.tax_amount <> round(li.taxable_value - (li.taxable_value / (1 + res.rate / 100.0)), 2));
    END IF;

    -- ── Step 3: roll the header up from the lines ────────────────────────────────────
    -- Only tax_amount and tax_mode. subtotal_amount, discount_amount and total_amount are
    -- deliberately NOT recomputed here: they are the writers' business, they already
    -- reconcile (verified: 0 mismatches across 92 invoices), and under INCLUSIVE the tax sits
    -- inside total_amount so there is nothing to add.
    SELECT COALESCE(SUM(tax_amount), 0) INTO v_tax_total
      FROM public.invoice_line_items WHERE invoice_id = p_invoice_id;

    UPDATE public.invoices
       SET tax_amount = v_tax_total,
           tax_mode   = v_mode
     WHERE id = p_invoice_id
       AND (tax_amount <> v_tax_total OR tax_mode <> v_mode);
END;
$fn$;

COMMENT ON FUNCTION public.reapportion_invoice(UUID) IS
    'Apportions invoices.discount_amount across lines (integer paise, largest remainder, so '
    'shares sum exactly) then carves per-line tax at each line''s own rate and rolls the tax '
    'total up to the header. Idempotent. The single implementation of this arithmetic — all '
    'four invoice writers reach it through the trigger below. Migration 032.';

REVOKE ALL ON FUNCTION public.reapportion_invoice(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reapportion_invoice(UUID) TO authenticated;


-- ====================================================================================
-- SECTION 7 — THE TRIGGER
-- ====================================================================================
-- Statement-level, not row-level, because apportionment needs every line on the bill and a
-- FOR EACH ROW trigger sees one. `transition tables` give us the affected invoice ids without
-- a second query.
--
-- pg_trigger_depth() guard: reapportion_invoice UPDATEs invoice_line_items, which would
-- re-enter this trigger. One level deep is the real write; anything deeper is our own echo.

CREATE OR REPLACE FUNCTION public.tg_reapportion_invoice_lines()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_id UUID;
BEGIN
    IF pg_trigger_depth() > 1 THEN
        RETURN NULL;
    END IF;

    FOR v_id IN
        SELECT DISTINCT invoice_id FROM changed_lines WHERE invoice_id IS NOT NULL
    LOOP
        PERFORM public.reapportion_invoice(v_id);
    END LOOP;

    RETURN NULL;
END;
$fn$;

-- Three separate triggers because a single trigger cannot declare both NEW TABLE and OLD
-- TABLE for INSERT and DELETE respectively.
DROP TRIGGER IF EXISTS trg_reapportion_lines_ins ON public.invoice_line_items;
CREATE TRIGGER trg_reapportion_lines_ins
    AFTER INSERT ON public.invoice_line_items
    REFERENCING NEW TABLE AS changed_lines
    FOR EACH STATEMENT EXECUTE FUNCTION public.tg_reapportion_invoice_lines();

DROP TRIGGER IF EXISTS trg_reapportion_lines_upd ON public.invoice_line_items;
CREATE TRIGGER trg_reapportion_lines_upd
    AFTER UPDATE ON public.invoice_line_items
    REFERENCING NEW TABLE AS changed_lines
    FOR EACH STATEMENT EXECUTE FUNCTION public.tg_reapportion_invoice_lines();

DROP TRIGGER IF EXISTS trg_reapportion_lines_del ON public.invoice_line_items;
CREATE TRIGGER trg_reapportion_lines_del
    AFTER DELETE ON public.invoice_line_items
    REFERENCING OLD TABLE AS changed_lines
    FOR EACH STATEMENT EXECUTE FUNCTION public.tg_reapportion_invoice_lines();

-- A change to the bill-level discount must re-apportion too — the discount lives on the
-- invoice, not the lines, so the triggers above would not see it.
CREATE OR REPLACE FUNCTION public.tg_reapportion_invoice_header()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN
    IF pg_trigger_depth() > 1 THEN
        RETURN NULL;
    END IF;
    PERFORM public.reapportion_invoice(NEW.id);
    RETURN NULL;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_reapportion_header ON public.invoices;
CREATE TRIGGER trg_reapportion_header
    AFTER UPDATE OF discount_amount ON public.invoices
    FOR EACH ROW
    WHEN (OLD.discount_amount IS DISTINCT FROM NEW.discount_amount)
    EXECUTE FUNCTION public.tg_reapportion_invoice_header();


-- ====================================================================================
-- SECTION 8 — BACKFILL
-- ====================================================================================
-- 14 invoices carry a bill-level discount (Rs.485 total) that has never been apportioned.
-- Without this, `SUM(taxable_value) = subtotal - discount` would hold for 78 invoices and
-- fail for 14 — and a reconciliation invariant that is only mostly true is not an invariant.
--
-- Tax is untouched: every row is tax_mode='NONE', so this only writes bill_discount_share.

DO $$
DECLARE r RECORD;
BEGIN
    FOR r IN
        SELECT DISTINCT i.id
          FROM public.invoices i
          JOIN public.invoice_line_items li ON li.invoice_id = i.id
         WHERE COALESCE(i.discount_amount, 0) <> 0
    LOOP
        PERFORM public.reapportion_invoice(r.id);
    END LOOP;
END $$;


-- ====================================================================================
-- SECTION 9 — ONE DEFINITION OF WHAT A LINE EARNED
-- ====================================================================================
-- The point of this view is that the six divergent formulas listed in the header can be
-- repointed at it one at a time, each verifiable against its old value. It computes nothing
-- that is not already stored — it reads the snapshots and names the pieces — so there is no
-- second implementation to keep in sync.

CREATE OR REPLACE VIEW public.line_economics AS
SELECT
    li.id                AS line_item_id,
    li.invoice_id,
    i.org_id,
    i.branch_id,
    li.staff_user_id,
    li.catalog_item_id,
    li.item_name,
    i.status,
    i.created_at,
    i.tax_mode,
    GREATEST(COALESCE(li.quantity, 1), 1)                       AS quantity,
    li.unit_price,

    -- What the price list says, before anything was given away.
    round(GREATEST(COALESCE(li.quantity, 1), 1) * li.unit_price, 2) AS rate_card_value,
    COALESCE(li.line_discount_amount, 0)                        AS line_discount,
    COALESCE(li.bill_discount_share, 0)                         AS bill_discount_share,
    COALESCE(li.line_discount_amount, 0) + COALESCE(li.bill_discount_share, 0) AS total_discount,

    li.taxable_value,
    li.tax_rate_pct,
    li.tax_amount,

    -- What the customer actually paid for this line. Under INCLUSIVE this equals
    -- taxable_value, because the tax is already inside it.
    li.taxable_value                                            AS net_collected,
    -- Ex-tax, i.e. what the salon actually keeps. Tax was never the salon's money, so this is
    -- the honest revenue figure and the correct base for a percentage rule.
    round(li.taxable_value - COALESCE(li.tax_amount, 0), 2)      AS net_ex_tax,

    -- ── The pay base ─────────────────────────────────────────────────────────────────
    -- SALON_ABSORBS: rate card less tax. The stylist is paid on the listed price and the
    --   owner eats the discount. This is what the code did before this migration existed, so
    --   defaulting to it changes nobody's pay on deploy.
    -- PRO_RATA: what was actually collected, less tax.
    CASE
      WHEN s.discount_policy = 'PRO_RATA'
        THEN round(li.taxable_value - COALESCE(li.tax_amount, 0), 2)
      WHEN COALESCE(li.tax_rate_pct, 0) > 0
        THEN round((GREATEST(COALESCE(li.quantity, 1), 1) * li.unit_price)
                   / (1 + li.tax_rate_pct / 100.0), 2)
      ELSE round(GREATEST(COALESCE(li.quantity, 1), 1) * li.unit_price, 2)
    END                                                          AS commission_base,
    s.discount_policy,

    -- ── Flags the payroll run must surface ───────────────────────────────────────────
    (li.catalog_item_id IS NOT NULL)                             AS has_rate_card,
    (li.catalog_item_id IS NULL)                                 AS is_custom_line,
    -- A line priced off the rate card. Rare today (2 of 107, both BELOW list) but it is the
    -- difference between a genuine bespoke price and a typo, and only the owner can say which.
    (ci.id IS NOT NULL AND li.unit_price <> ci.default_price)     AS price_deviates,
    ci.default_price                                             AS catalog_price
  FROM public.invoice_line_items li
  JOIN public.invoices i ON i.id = li.invoice_id
  LEFT JOIN public.catalog_items ci ON ci.id = li.catalog_item_id
  CROSS JOIN public.resolve_salon_settings(i.branch_id) s;

COMMENT ON VIEW public.line_economics IS
    'THE definition of what an invoice line earned: rate card, both discounts, tax, net, and '
    'the policy-resolved commission_base, plus the anomaly flags a payroll run must disclose. '
    'Reads stored snapshots only — it computes no money that is not already on the row. The '
    'six divergent formulas (stylist.py:61, services.py:21, compiler.py:198, 028:378, '
    'salary.ts:127, InvoiceEditModal.tsx:175) should be repointed here one at a time. '
    'Migration 032.';

-- The view inherits RLS from invoice_line_items and invoices (Postgres 15+ runs a
-- non-SECURITY-DEFINER view with the querying user's permissions), so a stylist sees exactly
-- the lines they could already see.
ALTER VIEW public.line_economics SET (security_invoker = true);

GRANT SELECT ON public.line_economics TO authenticated;


-- ====================================================================================
-- SECTION 10 — create_walkin_bill: STOP WRITING commission_earned, STOP GUESSING THE STYLIST
-- ====================================================================================
-- Replaced here rather than by editing 029, which is already applied — a migration file must
-- keep matching what was actually run.
--
-- The signature is UNCHANGED, so CREATE OR REPLACE is enough: no DROP, and the existing
-- REVOKE/GRANT from 029:296-297 survive. Changing the argument list would have forced a DROP
-- and left PostgREST briefly resolving two overloads (300 Multiple Choices) for the same
-- 5-key request body.
--
-- TWO CHANGES.
--
-- 1. commission_earned is no longer written (029:250-258). It was a second source of truth for
--    pay competing with staff_salary_rules, and never a working one: 0.00 on all 113 lines
--    because default_commission_percent is 0.00 on all 153 catalog items. Two AI tools read it
--    and reported "Rs.0 commission" to an owner as though it were a fact about their business.
--    The column keeps its DEFAULT 0.00, so existing SELECTs still parse.
--
-- 2. A line with no stylist is now REFUSED instead of being attributed to whoever is holding
--    the phone. 029:239 did `COALESCE(x.staff_user_id, v_user_id)`, and PureBillPage's
--    addCatalogItem defaults to `user?.id` — so BOTH layers silently blame the biller. On a
--    counter where one person rings up while others work the chairs, every line is attributed
--    to the till: the performer is under-paid, the biller over-paid, no error either way.
--
--    Today this is latent (111 of 113 lines really are self-billed, and no invoice has ever had
--    two stylists on it), but Sayali has three active members, so it stops being theoretical
--    the first time a receptionist bills for a stylist. Migration 028 exists entirely to stop
--    pay being silently understated; this is the same bug one layer earlier, at data entry.
--
--    Checked as TEXT before the UUID cast, matching how 029:174-180 validates payment_method —
--    so an empty string comes back as this sentence and not as "invalid input syntax for uuid".

CREATE OR REPLACE FUNCTION public.create_walkin_bill(
    p_invoice_id      UUID,
    p_lines           JSONB,
    p_payments        JSONB,
    p_discount_amount NUMERIC DEFAULT 0,
    p_customer_id     UUID    DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_org_id     UUID := public.current_org_id();
    v_branch_id  UUID := public.current_branch_id();
    v_user_id    UUID := auth.uid();
    v_subtotal   NUMERIC(12,2);
    v_discount   NUMERIC(12,2);
    v_total      NUMERIC(12,2);
    v_paid       NUMERIC(12,2);
    v_line_count INTEGER;
    v_existing   RECORD;
BEGIN
    -- ── Context ──────────────────────────────────────────────────────────────────────
    IF v_org_id IS NULL OR v_user_id IS NULL THEN
        RAISE EXCEPTION 'NO CONTEXT: call set_user_context() first.';
    END IF;
    IF v_branch_id IS NULL THEN
        RAISE EXCEPTION 'NO BRANCH: pick a shop before billing.';
    END IF;
    IF p_invoice_id IS NULL THEN
        RAISE EXCEPTION 'INVALID REQUEST: p_invoice_id is required (the app generates it).';
    END IF;

    -- ── Idempotent retry ─────────────────────────────────────────────────────────────
    SELECT id, total_amount, org_id INTO v_existing
      FROM public.invoices WHERE id = p_invoice_id;

    IF v_existing.id IS NOT NULL THEN
        IF v_existing.org_id <> v_org_id THEN
            RAISE EXCEPTION 'CONFLICT: that invoice id already exists.';
        END IF;
        RETURN jsonb_build_object(
            'success',      true,
            'idempotent',   true,
            'invoice_id',   v_existing.id,
            'total_amount', v_existing.total_amount
        );
    END IF;

    -- ── Validate the lines ───────────────────────────────────────────────────────────
    IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
        RAISE EXCEPTION 'INVALID REQUEST: a bill needs at least one service.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM jsonb_to_recordset(p_lines) AS x(item_name TEXT, unit_price NUMERIC)
         WHERE COALESCE(btrim(x.item_name), '') = ''
            OR x.unit_price IS NULL
            OR x.unit_price < 0
    ) THEN
        RAISE EXCEPTION 'INVALID REQUEST: every line needs a name and a price of zero or more.';
    END IF;

    -- NEW (032): every line must name a stylist. No silent fallback to the biller — see the
    -- section header. Text check before the UUID cast, like the payment_method check below.
    IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_lines) AS p
         WHERE COALESCE(btrim(p.value ->> 'staff_user_id'), '') = ''
    ) THEN
        RAISE EXCEPTION
            'INVALID REQUEST: every line needs a stylist. Pay is attributed to whoever '
            'PERFORMED the service, so this cannot be guessed.';
    END IF;

    IF EXISTS (
        SELECT 1
          FROM jsonb_to_recordset(p_lines) AS x(staff_user_id UUID)
         WHERE x.staff_user_id IS NOT NULL
           AND NOT EXISTS (
                SELECT 1 FROM public.memberships m
                 WHERE m.user_id = x.staff_user_id
                   AND m.org_id = v_org_id
                   AND m.is_active
               )
    ) THEN
        RAISE EXCEPTION 'INVALID REQUEST: a line is assigned to someone who does not work here.';
    END IF;

    -- ── Validate the payments ────────────────────────────────────────────────────────
    IF p_payments IS NULL OR jsonb_typeof(p_payments) <> 'array' OR jsonb_array_length(p_payments) = 0 THEN
        RAISE EXCEPTION 'INVALID REQUEST: a bill needs at least one payment.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_payments) AS p
         WHERE COALESCE(p.value ->> 'payment_method', '')
                   NOT IN ('CASH', 'UPI', 'CARD', 'WALLET')
    ) THEN
        RAISE EXCEPTION 'INVALID REQUEST: payment method must be CASH, UPI, CARD or WALLET.';
    END IF;

    -- ── The arithmetic, done here and not in the browser ─────────────────────────────
    SELECT
        COALESCE(SUM(
            GREATEST(COALESCE(x.quantity, 1), 1) * x.unit_price
                - COALESCE(x.line_discount_amount, 0)
        ), 0),
        count(*)
      INTO v_subtotal, v_line_count
      FROM jsonb_to_recordset(p_lines) AS x(
            unit_price NUMERIC, quantity INTEGER, line_discount_amount NUMERIC);

    v_discount := round(GREATEST(COALESCE(p_discount_amount, 0), 0), 2);
    v_subtotal := round(v_subtotal, 2);

    IF v_discount > v_subtotal THEN
        RAISE EXCEPTION 'INVALID REQUEST: discount (%) is more than the bill (%).',
            v_discount, v_subtotal;
    END IF;

    v_total := round(GREATEST(v_subtotal - v_discount, 0), 2);

    SELECT round(COALESCE(SUM(x.amount), 0), 2) INTO v_paid
      FROM jsonb_to_recordset(p_payments) AS x(amount NUMERIC);

    -- Still exact, and still safe under INCLUSIVE tax: the reapportion trigger carves tax OUT
    -- of these amounts rather than adding it on, so v_total is what the customer pays either
    -- way and this assertion is unaffected by whether tax is switched on.
    IF v_paid <> v_total THEN
        RAISE EXCEPTION
            'PAYMENT MISMATCH: collected % but the bill is %. Split payments must add up exactly.',
            v_paid, v_total;
    END IF;

    -- ── Write ────────────────────────────────────────────────────────────────────────
    -- tax_amount and tax_mode are left to reapportion_invoice(), which the line-insert trigger
    -- fires below. tax_mode stays NULL here so that function knows this bill is unstamped and
    -- may resolve it from current settings — the one and only time that resolution happens.
    INSERT INTO public.invoices (
        id, org_id, branch_id, customer_id,
        subtotal_amount, discount_amount, tax_amount, total_amount,
        status, created_by_user_id
    ) VALUES (
        p_invoice_id,
        v_org_id,               -- from claims, never the payload
        v_branch_id,            -- ditto
        p_customer_id,
        v_subtotal, v_discount, 0.00, v_total,
        'COMPLETED',
        v_user_id
    );

    INSERT INTO public.invoice_line_items (
        invoice_id, catalog_item_id, item_name, staff_user_id,
        quantity, unit_price, line_discount_amount
    )
    SELECT
        p_invoice_id,
        x.catalog_item_id,
        btrim(x.item_name),
        x.staff_user_id,        -- validated non-null above; never defaulted to the biller
        GREATEST(COALESCE(x.quantity, 1), 1),
        x.unit_price,
        COALESCE(x.line_discount_amount, 0)
      FROM jsonb_to_recordset(p_lines) AS x(
            catalog_item_id UUID,
            item_name TEXT,
            staff_user_id UUID,
            unit_price NUMERIC,
            quantity INTEGER,
            line_discount_amount NUMERIC);

    INSERT INTO public.invoice_payments (invoice_id, payment_method, amount)
    SELECT p_invoice_id, x.payment_method, x.amount
      FROM jsonb_to_recordset(p_payments) AS x(
            payment_method public.payment_method, amount NUMERIC)
     WHERE x.amount > 0;

    RETURN jsonb_build_object(
        'success',         true,
        'idempotent',      false,
        'invoice_id',      p_invoice_id,
        'subtotal_amount', v_subtotal,
        'discount_amount', v_discount,
        'total_amount',    v_total,
        'line_count',      v_line_count
    );
END;
$fn$;

COMMENT ON FUNCTION public.create_walkin_bill(UUID, JSONB, JSONB, NUMERIC, UUID) IS
    'Raises a complete bill — invoice, line items and payments — in one transaction. Totals are '
    'computed here and payments must balance to them exactly. Every line must name the stylist '
    'who PERFORMED the service; there is no fallback to the biller. Tax and bill-discount '
    'apportionment are left to reapportion_invoice() via trigger. commission_earned is no '
    'longer written — pay derives from staff_salary_rules. org_id/branch_id/created_by_user_id '
    'come from JWT claims, never the payload. Idempotent on p_invoice_id. Migrations 029, 032.';


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1. NON-REGRESSION, the gate that matters. With tax_enabled false everywhere (the state
--    right after this runs), no total may have moved:
--
--      SELECT count(*) FROM public.invoices
--       WHERE round(COALESCE(subtotal_amount,0) - COALESCE(discount_amount,0)
--                   + COALESCE(tax_amount,0), 2) <> round(total_amount, 2);
--      -- expect 0, exactly as before this migration
--
--      SELECT count(*) FROM public.invoices WHERE tax_amount <> 0;   -- expect 0
--      SELECT count(*) FROM public.invoices WHERE tax_mode <> 'NONE';-- expect 0
--
-- 2. The apportionment invariant, which did NOT hold before section 8:
--
--      SELECT i.id, i.discount_amount, SUM(li.bill_discount_share) AS shared
--        FROM public.invoices i JOIN public.invoice_line_items li ON li.invoice_id = i.id
--       GROUP BY i.id, i.discount_amount
--      HAVING round(SUM(li.bill_discount_share),2) <> round(COALESCE(i.discount_amount,0),2);
--      -- expect 0 rows, for all 92 invoices
--
--      SELECT i.id FROM public.invoices i JOIN public.invoice_line_items li ON li.invoice_id = i.id
--       GROUP BY i.id, i.subtotal_amount, i.discount_amount
--      HAVING round(SUM(li.taxable_value),2)
--             <> round(COALESCE(i.subtotal_amount,0) - COALESCE(i.discount_amount,0),2);
--      -- expect 0 rows
--
-- 3. ROUNDING. Rs.20 across three unequal lines must sum to exactly Rs.20, never Rs.19.99 or
--    Rs.20.01. In a transaction you roll back:
--
--      BEGIN;
--      -- pick a 3-line invoice, set a discount that does not divide evenly
--      UPDATE public.invoices SET discount_amount = 20 WHERE id = '<3-line invoice>';
--      SELECT SUM(bill_discount_share) FROM public.invoice_line_items WHERE invoice_id = '<id>';
--      -- expect exactly 20.00
--      ROLLBACK;
--
-- 4. TRIGGER COVERAGE — the whole reason this is in the database. Each of the four writers
--    must produce identical results with no client change. In a rolled-back transaction:
--
--      BEGIN;
--      INSERT INTO public.salon_settings (branch_id, org_id, tax_enabled)
--      VALUES ('<branch>', '<org>', true)
--      ON CONFLICT (branch_id) DO UPDATE SET tax_enabled = true;
--
--      -- (a) the RPC
--      SELECT public.create_walkin_bill(gen_random_uuid(), '[...]'::jsonb, '[...]'::jsonb, 0, NULL);
--      -- (b) a direct insert, the way NewWalkInPage does it
--      INSERT INTO public.invoices (...) VALUES (...);
--      INSERT INTO public.invoice_line_items (...) VALUES (...);
--
--      SELECT invoice_id, tax_rate_pct, tax_amount, taxable_value, bill_discount_share
--        FROM public.invoice_line_items WHERE invoice_id IN (...);
--      -- both must be populated identically. If (b) has tax 0, the trigger is not firing.
--      ROLLBACK;
--
-- 5. RETROACTIVE TAX MUST BE IMPOSSIBLE. With tax_enabled = true, touch an OLD invoice and
--    confirm it stays untaxed, because its tax_mode is already 'NONE':
--
--      BEGIN;
--      UPDATE public.salon_settings SET tax_enabled = true WHERE branch_id = '<branch>';
--      UPDATE public.invoice_line_items SET quantity = quantity
--       WHERE invoice_id = '<an invoice from June>';
--      SELECT tax_amount FROM public.invoices WHERE id = '<that invoice>';   -- expect 0.00
--      ROLLBACK;
--
-- 6. RLS. As a MANAGER session, changing policy must fail closed:
--      UPDATE public.salon_settings SET discount_policy = 'PRO_RATA';  -- expect UPDATE 0
-- ====================================================================================
