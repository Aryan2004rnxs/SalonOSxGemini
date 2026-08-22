-- ====================================================================================
-- MIGRATION 046 — THREE GAPS THE RECEPTIONIST SEAT AUDIT FOUND
-- ====================================================================================
-- REQUIRES 041-045 (the receptionist seat). Nothing here introduces a new capability;
-- all three sections CLOSE something that is open today.
--
-- Numbered 046 because 041, 042 and 043 each exist TWICE in this folder — once for the
-- receptionist seat and once for the attendance module, which was authored in parallel and
-- landed with colliding numbers. 046 is the first free number. Do not reuse 041-045.
--
-- ====================================================================================
-- WHY THESE THREE, AND WHAT EACH ONE PERMITS TODAY
-- ====================================================================================
-- The audit that produced this file asked one question of every policy in the schema: after
-- `ALTER TYPE user_role ADD VALUE 'RECEPTIONIST'`, which policies silently began admitting a
-- SHARED COUNTER TERMINAL? A desk is not a person — it is a device on a counter that anyone
-- in the shop can touch — so "any member of the org" is a materially different sentence for it
-- than for a stylist.
--
-- The answer was reassuring for 108 of the 110 permissive policies: 55 enumerate roles and
-- omit the desk (it fails closed), and the rest gate on `is_current_org_owner()`, on
-- `auth.uid()`, or on org/branch membership in ways that are correct for a counter. Three
-- things were not reassuring.
--
-- ── 1. THE HORIZON BINDS READS BUT NOT WRITES, ONE LEVEL DOWN ────────────────────────
-- 043 restricted SELECT on `invoice_line_items` and `invoice_payments`, and SELECT *and*
-- UPDATE on `invoices`. Its own header explains why UPDATE was included:
--
--     "UPDATE as well as SELECT, because a policy is per-command and an UPDATE does not
--      need a prior SELECT."
--
-- That reasoning is right, and it was not carried down to the children. `Line_Items_Update`,
-- `Line_Items_Delete`, `Payments_Update` and `Payments_Delete` all delegate to
-- `can_write_invoice_children(invoice_id)`, which is SECURITY DEFINER and contains NO
-- `created_at` term at all — for a receptionist it reduces to
-- `i.branch_id = current_branch_id() AND i.created_by_user_id = auth.uid()`.
--
-- So a DRAWER-scoped desk can UPDATE or DELETE the line items and payment rows of ANY bill it
-- has ever raised at its branch, for all time, while being unable to READ those same rows.
-- It does not need to read them: a DELETE needs only the invoice id, and the desk raised
-- those bills. `Invoices_Delete` is deliberately OWNER-only; this walks around that intent
-- one table down, and what it destroys is exactly the evidence — the payment rows that say
-- what was collected and the line rows that say who earned the commission.
--
-- Fixed for UPDATE and DELETE. **NOT for INSERT**, for the reason 043 gives about `invoices`:
-- this is an offline-first PWA, a bill created yesterday and synced this morning carries
-- yesterday's `created_at`, and a horizon on INSERT would reject it at the counter.
--
-- ── 2. `memberships.base_salary` IS READABLE BY THE COUNTER ──────────────────────────
-- `authenticated` holds table-level SELECT on `memberships`, which means ALL columns; a
-- table-level grant cannot be partially revoked by a column-level REVOKE. 043's
-- `Desk_Reads_Branch_Roster` then grants the desk whole ROWS for every colleague assigned to
-- its branch — necessary, because without the roster the stylist picker is empty and the desk
-- cannot bill at all. The two combine into `GET /memberships?select=user_id,base_salary`
-- returning every branch stylist's salary to a device on a counter.
--
-- The seat's entire design premise is that it never sees pay. `role_performs_services()`
-- keeps it out of payroll, `canSeeOwnSalary` is false for it, and `finance_scope` exists to
-- withhold turnover — and then the salary column was one query string away.
--
-- This is PRE-EXISTING and not the desk's fault: `Role Based Membership Viewing` has a term
-- `(org_id = <claim> AND role = 'OWNER')` with no predicate on the VIEWER, so every STAFF and
-- APPRENTICE in the schema can already read the owner's `base_salary`. 043 widened the
-- exposure to the whole branch roster for one role; it did not create it. Fixing it here
-- closes it for every role at once.
--
-- Measured before touching it: 17 rows, every one `0.00`, no NULLs, and ZERO references in
-- app source (frontend, orchestrator, services, booking portal), function bodies, policies or
-- views. The column is vestigial — pay moved to `staff_salary_rules` in 028/039.
--
-- Revoked rather than DROPPED, deliberately. Dropping a column on a live table is
-- irreversible and this is a security fix, not a tidy-up; a revoke is one statement to undo
-- if some caller nobody found turns out to need it. Every column the application actually
-- reads is re-granted explicitly, and each one was verified against real call sites.
--
-- ── 3. THE DISCOUNT CAP IS BYPASSABLE AT LINE LEVEL ─────────────────────────────────
-- 043 added `enforce_desk_discount_cap` because "discount-and-pocket is the classic shrinkage
-- route at a salon till". It inspects `NEW.discount_amount` against `NEW.subtotal_amount` on
-- `invoices`, and those are the wrong two numbers, because `create_walkin_bill` computes
--
--     v_subtotal := SUM(qty * unit_price - line_discount_amount)
--
-- so a LINE discount is already subtracted before the cap is evaluated, and nothing anywhere
-- bounds `invoice_line_items.line_discount_amount` — no constraint, no trigger, no check in
-- any function. One line at ₹1000 with `line_discount_amount: 900` produces
-- `subtotal_amount = 100` and `discount_amount = 0`: the cap sees a ₹100 bill with no
-- discount on it and waves it through. The customer is charged ₹100 for a ₹1000 service.
--
-- Fixed with a per-line cap, sharing ONE constant with the bill-level cap so the two can
-- never disagree.
--
-- ⚠️  AND THE BOUND THIS ACHIEVES IS 19%, NOT 10%. Say it plainly rather than claim a
-- number the SQL does not deliver: with gross G, line discounts are capped at 0.1G, leaving
-- a subtotal of at least 0.9G, on which the bill-level cap permits a further 0.1 x 0.9G.
-- Total worst case 0.19G. Bounding the SUM of both at 10% of gross needs a constraint trigger
-- that fires after all lines exist, which is a materially riskier change to the one code path
-- a salon cannot trade without. 19% bounded beats unbounded; tighten it later if a salon
-- actually wants 10% exactly.
--
-- ====================================================================================
-- BEFORE YOU RUN THIS — THE RISKS, NAMED
-- ====================================================================================
-- 1. THE RESTRICTIVE CHILD POLICIES COULD HAVE BROKEN TAX REAPPORTIONMENT, and do not.
--    `tg_reapportion_invoice_lines`, `tg_reapportion_invoice_header` and
--    `reapportion_invoice` all UPDATE `invoice_line_items`, and all three are SECURITY
--    DEFINER — verified in db-snapshot/03-functions.md — so they bypass RLS entirely,
--    including on an offline bill synced the next morning whose `created_at` is behind the
--    horizon. Checked before writing, because a horizon on child UPDATE would otherwise have
--    silently stopped tax being carved out of yesterday's bills.
--
-- 2. THE COLUMN GRANT COULD HAVE BROKEN `select('*')`, and does not. Every `memberships`
--    read in the codebase names its columns explicitly — 11 call sites checked across the
--    frontend and the orchestrator, zero use `select('*')` or a bare `select()`. Under
--    column-level grants `SELECT *` would fail, so this was the thing to check.
--    `ai_worker`, `postgres` and `service_role` keep their table-level SELECT untouched.
--
-- 3. THE LINE CAP FIRES ON THE BILLING PATH. It is a BEFORE trigger on
--    `invoice_line_items`, so it binds `create_walkin_bill` (SECURITY DEFINER bypasses RLS
--    but NOT triggers) and the Full-plan direct INSERT identically. It returns immediately
--    for every session that is not a receptionist, and for any line with no discount.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Safe to re-run.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — THE HORIZON BINDS WRITES TO THE INVOICE CHILDREN
-- ====================================================================================
-- Same scalar, same shape, same proof of harmlessness as 043's four: for any session that is
-- not a DRAWER-scoped receptionist the horizon is NULL, `NULL IS NULL` is true, and the
-- policy admits every row without evaluating the EXISTS at all.

-- ── invoice_line_items ───────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "Desk_Update_Horizon_Lines" ON public.invoice_line_items;
CREATE POLICY "Desk_Update_Horizon_Lines" ON public.invoice_line_items
AS RESTRICTIVE FOR UPDATE TO authenticated
USING (
    (SELECT public.desk_history_horizon()) IS NULL
    OR EXISTS (
        SELECT 1 FROM public.invoices i
         WHERE i.id = invoice_line_items.invoice_id
           AND i.created_at >= (SELECT public.desk_history_horizon())
    )
);

DROP POLICY IF EXISTS "Desk_Delete_Horizon_Lines" ON public.invoice_line_items;
CREATE POLICY "Desk_Delete_Horizon_Lines" ON public.invoice_line_items
AS RESTRICTIVE FOR DELETE TO authenticated
USING (
    (SELECT public.desk_history_horizon()) IS NULL
    OR EXISTS (
        SELECT 1 FROM public.invoices i
         WHERE i.id = invoice_line_items.invoice_id
           AND i.created_at >= (SELECT public.desk_history_horizon())
    )
);

-- ── invoice_payments ─────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "Desk_Update_Horizon_Payments" ON public.invoice_payments;
CREATE POLICY "Desk_Update_Horizon_Payments" ON public.invoice_payments
AS RESTRICTIVE FOR UPDATE TO authenticated
USING (
    (SELECT public.desk_history_horizon()) IS NULL
    OR EXISTS (
        SELECT 1 FROM public.invoices i
         WHERE i.id = invoice_payments.invoice_id
           AND i.created_at >= (SELECT public.desk_history_horizon())
    )
);

DROP POLICY IF EXISTS "Desk_Delete_Horizon_Payments" ON public.invoice_payments;
CREATE POLICY "Desk_Delete_Horizon_Payments" ON public.invoice_payments
AS RESTRICTIVE FOR DELETE TO authenticated
USING (
    (SELECT public.desk_history_horizon()) IS NULL
    OR EXISTS (
        SELECT 1 FROM public.invoices i
         WHERE i.id = invoice_payments.invoice_id
           AND i.created_at >= (SELECT public.desk_history_horizon())
    )
);

-- NO INSERT POLICY ON EITHER. See the header: an offline bill synced the next morning
-- carries yesterday's created_at, and its lines and payments must still be accepted.


-- ====================================================================================
-- SECTION 2 — base_salary STOPS BEING READABLE BY EVERY AUTHENTICATED SESSION
-- ====================================================================================
-- A table-level SELECT grant covers every column and cannot be narrowed by revoking one
-- column, so the grant is replaced wholesale by the explicit list. The list is not a guess:
-- each column below is read by named call sites.
--
--   id, user_id, org_id, role, is_active  the team list, the roster, WorkspaceSwitcher,
--                                          BranchesScreen, the stylist pickers
--   created_at                             "Joined" on the access screen
--   finance_scope, customer_scope          AuthContext's seat resolve, and the access screen
--
-- base_salary is the one column deliberately absent.

REVOKE SELECT ON public.memberships FROM authenticated;

GRANT SELECT (
    id, user_id, org_id, role, is_active, created_at, finance_scope, customer_scope
) ON public.memberships TO authenticated;

-- INSERT/UPDATE/DELETE are left exactly as they were and are already inert from a client:
-- `memberships` has RLS on and NO policy for any of those commands, so a client write matches
-- zero rows whatever the grant says. That is the hole migration 043's set_membership_access()
-- exists to fill, and narrowing these grants would change nothing while risking the
-- SECURITY DEFINER paths that legitimately write here (verify_and_accept_invite,
-- create_new_salon_v2, set_membership_access).

COMMENT ON COLUMN public.memberships.base_salary IS
    'VESTIGIAL — superseded by staff_salary_rules (migrations 028, 039). All 17 rows were '
    '0.00 with no references in app source, function bodies, policies or views when migration '
    '046 removed it from the `authenticated` SELECT grant, because Desk_Reads_Branch_Roster '
    'made it readable by a shared counter terminal for the whole branch roster. Do not start '
    'writing salary here: it is no longer selectable by the app, and pay belongs in '
    'staff_salary_rules. Drop it once you are confident nothing needs it.';


-- ====================================================================================
-- SECTION 3 — THE DISCOUNT CAP APPLIES TO LINE DISCOUNTS TOO
-- ====================================================================================
-- Reuse gate (AI_PROTOCOL.md §E), stated because a new function needs justifying:
--   Capability wanted: "the percentage a front desk may take off, in ONE place".
--   Searched: 03-functions.md and 10-reuse.md. `enforce_desk_discount_cap` holds the number
--     as a plpgsql CONSTANT inside its own body, which a trigger on another table cannot
--     read. `enforce_apprentice_invoice_limit` has the same shape for its own limit.
--   Why not extend: the constant is not addressable from outside the function. Two triggers
--     on two tables must agree on one number, and the way that goes wrong is somebody tuning
--     one of them. So the constant becomes the smallest possible function and BOTH call it.

CREATE OR REPLACE FUNCTION public.desk_discount_cap_percent()
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $fn$
    -- One number, two enforcement points: the bill total and each line. Promote to
    -- salon_settings the first time an owner actually asks for a different value — the same
    -- decision enforce_apprentice_invoice_limit records for its own constant.
    SELECT 10::numeric
$fn$;

COMMENT ON FUNCTION public.desk_discount_cap_percent() IS
    'The maximum percentage a RECEPTIONIST may discount, read by both '
    'enforce_desk_discount_cap (the bill) and enforce_desk_line_discount_cap (each line). A '
    'function rather than two plpgsql constants because the two triggers must agree and a '
    'constant inside a function body cannot be read from outside it. Migration 046.';

REVOKE ALL ON FUNCTION public.desk_discount_cap_percent() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.desk_discount_cap_percent() TO authenticated;


-- ── The new per-line cap ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.enforce_desk_line_discount_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_cap_percent NUMERIC := public.desk_discount_cap_percent();
    v_gross       NUMERIC;
    v_allowed     NUMERIC;
BEGIN
    -- Every other role passes straight through, and so does the service role. Shaped as an
    -- early return on inequality so a future role is never accidentally constrained.
    IF public.current_seat_role() IS DISTINCT FROM 'RECEPTIONIST'::public.user_role THEN
        RETURN NEW;
    END IF;

    IF COALESCE(NEW.line_discount_amount, 0) <= 0 THEN
        RETURN NEW;
    END IF;

    -- Gross for THIS line, before any discount — the number the cap is a percentage of. Using
    -- the discounted value would make the cap self-referential and always satisfiable.
    v_gross   := GREATEST(COALESCE(NEW.quantity, 1), 1) * COALESCE(NEW.unit_price, 0);
    v_allowed := round(v_gross * v_cap_percent / 100, 2);

    IF NEW.line_discount_amount > v_allowed THEN
        -- Same %-rendered-into-the-argument trick as the bill-level cap, for the same reason:
        -- `%%` in a RAISE format is an escaped percent that consumes no argument, so mixing
        -- it with placeholders miscounts them and the function fails to COMPILE.
        RAISE EXCEPTION
            'DISCOUNT TOO LARGE: this counter can take off up to % (₹%) on a ₹% line. '
            'For more than that, raise an approval request and a manager can release it.',
            v_cap_percent::text || '%', v_allowed, v_gross
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN NEW;
END;
$fn$;

COMMENT ON FUNCTION public.enforce_desk_line_discount_cap() IS
    'Caps line_discount_amount at desk_discount_cap_percent() of the line''s gross for a '
    'RECEPTIONIST-raised bill. Exists because enforce_desk_discount_cap inspects only the '
    'BILL discount, while create_walkin_bill computes subtotal as '
    'SUM(qty*price - line_discount_amount) — so a line discount landed before the cap and a '
    '₹1000 service could be sold for ₹100 with the bill-level cap reporting no discount at '
    'all. A trigger rather than a policy so it binds create_walkin_bill, which is SECURITY '
    'DEFINER and bypasses RLS but not triggers. Migration 046.';

-- UPDATE OF names only the three columns the cap depends on, so the reapportion triggers —
-- which UPDATE commission_earned and the tax columns on every line — do not re-enter this.
DROP TRIGGER IF EXISTS trg_desk_line_discount_cap ON public.invoice_line_items;
CREATE TRIGGER trg_desk_line_discount_cap
    BEFORE INSERT OR UPDATE OF line_discount_amount, unit_price, quantity
    ON public.invoice_line_items
    FOR EACH ROW
    EXECUTE FUNCTION public.enforce_desk_line_discount_cap();


-- ── And the bill-level cap now reads the shared constant ─────────────────────────────
-- Reproduced whole because CREATE OR REPLACE requires it. Byte-identical to what 043 left
-- live apart from the one line that was `v_cap_percent CONSTANT NUMERIC := 10;`.
CREATE OR REPLACE FUNCTION public.enforce_desk_discount_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_cap_percent NUMERIC := public.desk_discount_cap_percent();   -- migration 046: was `CONSTANT NUMERIC := 10`
    v_allowed     NUMERIC;
BEGIN
    IF public.current_seat_role() IS DISTINCT FROM 'RECEPTIONIST'::public.user_role THEN
        RETURN NEW;
    END IF;

    IF COALESCE(NEW.discount_amount, 0) <= 0 THEN
        RETURN NEW;
    END IF;

    v_allowed := round(COALESCE(NEW.subtotal_amount, 0) * v_cap_percent / 100, 2);

    IF NEW.discount_amount > v_allowed THEN
        -- The cap arrives with its sign already attached, rather than as a number followed by
        -- a literal `%` in the format string. In a RAISE format `%%` is an ESCAPED percent
        -- sign and consumes NO argument, so `'... up to %% (₹%) on a ₹% bill'` offers two
        -- placeholders for three arguments and plpgsql refuses to compile this function at
        -- all — "too many parameters specified for RAISE", at CREATE time, which takes the
        -- whole migration down with it. Nor can the order be rescued by spelling it `%%%`:
        -- the scanner consumes `%%` first and prints "%10" instead of "10%".
        RAISE EXCEPTION
            'DISCOUNT TOO LARGE: this counter can take off up to % (₹%) on a ₹% bill. '
            'For more than that, raise an approval request and a manager can release it.',
            v_cap_percent::text || '%', v_allowed, COALESCE(NEW.subtotal_amount, 0)
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN NEW;
END;
$fn$;


-- ====================================================================================
-- SECTION 4 — VERIFY
-- ====================================================================================

DO $$
DECLARE
    v_n     INT;
    v_cols  TEXT;
BEGIN
    -- ── Section 1: four new RESTRICTIVE policies, and they must be RESTRICTIVE. A
    -- PERMISSIVE row here would GRANT write access instead of removing it.
    SELECT count(*) INTO v_n
      FROM pg_policies
     WHERE schemaname = 'public'
       AND policyname IN ('Desk_Update_Horizon_Lines', 'Desk_Delete_Horizon_Lines',
                          'Desk_Update_Horizon_Payments', 'Desk_Delete_Horizon_Payments')
       AND permissive = 'RESTRICTIVE';
    IF v_n <> 4 THEN
        RAISE EXCEPTION
            'Migration 046 FAILED: expected 4 RESTRICTIVE child-write horizon policies, found %', v_n;
    END IF;

    -- And still NO horizon policy on INSERT for the children — offline sync depends on it.
    IF EXISTS (
        SELECT 1 FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename IN ('invoice_line_items', 'invoice_payments')
           AND policyname LIKE 'Desk_%Horizon%' AND cmd = 'INSERT'
    ) THEN
        RAISE EXCEPTION
            'Migration 046 FAILED: a horizon policy covers INSERT on an invoice child table. '
            'An offline bill synced the next morning would be rejected at the counter.';
    END IF;

    -- 043's original four must survive untouched.
    SELECT count(*) INTO v_n
      FROM pg_policies
     WHERE schemaname = 'public'
       AND policyname IN ('Desk_Read_Horizon', 'Desk_Write_Horizon',
                          'Desk_Read_Horizon_Lines', 'Desk_Read_Horizon_Payments');
    IF v_n <> 4 THEN
        RAISE EXCEPTION 'Migration 046 FAILED: 043''s horizon policies are no longer all present (found %)', v_n;
    END IF;

    -- ── Section 2: base_salary must NOT be selectable by authenticated, and the eight
    -- columns the app reads must be.
    IF EXISTS (
        SELECT 1 FROM information_schema.column_privileges
         WHERE table_schema = 'public' AND table_name = 'memberships'
           AND grantee = 'authenticated' AND privilege_type = 'SELECT'
           AND column_name = 'base_salary'
    ) THEN
        RAISE EXCEPTION
            'Migration 046 FAILED: authenticated can still SELECT memberships.base_salary. A '
            'shared counter terminal reads the whole branch roster via '
            'Desk_Reads_Branch_Roster, so this column is every stylist''s pay.';
    END IF;

    SELECT string_agg(x, ', ') INTO v_cols
      FROM unnest(ARRAY['id','user_id','org_id','role','is_active','created_at',
                        'finance_scope','customer_scope']) AS x
     WHERE NOT EXISTS (
        SELECT 1 FROM information_schema.column_privileges
         WHERE table_schema = 'public' AND table_name = 'memberships'
           AND grantee = 'authenticated' AND privilege_type = 'SELECT'
           AND column_name = x);
    IF v_cols IS NOT NULL THEN
        RAISE EXCEPTION
            'Migration 046 FAILED: authenticated lost SELECT on memberships column(s): %. '
            'The team list, the stylist picker and the workspace resolve all read these.', v_cols;
    END IF;

    -- ── Section 3: both caps present, and both reading the SAME constant.
    IF public.desk_discount_cap_percent() IS NULL THEN
        RAISE EXCEPTION 'Migration 046 FAILED: desk_discount_cap_percent() returned NULL';
    END IF;
    IF pg_get_functiondef('public.enforce_desk_discount_cap()'::regprocedure)
       NOT LIKE '%desk_discount_cap_percent%' THEN
        RAISE EXCEPTION
            'Migration 046 FAILED: the bill-level cap still holds its own copy of the '
            'percentage. Two triggers that must agree on one number now disagree by edit.';
    END IF;
    IF pg_get_functiondef('public.enforce_desk_line_discount_cap()'::regprocedure)
       NOT LIKE '%desk_discount_cap_percent%' THEN
        RAISE EXCEPTION 'Migration 046 FAILED: the line-level cap does not read the shared constant.';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgname = 'trg_desk_line_discount_cap'
           AND tgrelid = 'public.invoice_line_items'::regclass
           AND NOT tgisinternal
    ) THEN
        RAISE EXCEPTION
            'Migration 046 FAILED: trg_desk_line_discount_cap is not attached to '
            'invoice_line_items. Migrations 033 and 039 both shipped a no-overlap trigger '
            'function whose trigger was never actually attached, and nothing noticed for '
            'months; this check exists so that cannot happen quietly again. (Phrased without '
            'the two-word DDL keyword on purpose — scripts/snapshot_db.py scans these files '
            'for that phrase to build 09-drift.md, and a mention in prose makes it report a '
            'trigger named "never" as missing.)';
    END IF;

    -- The bill cap's trigger must also still be attached.
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgname = 'trg_desk_discount_cap'
           AND tgrelid = 'public.invoices'::regclass
           AND NOT tgisinternal
    ) THEN
        RAISE EXCEPTION 'Migration 046 FAILED: 043''s trg_desk_discount_cap is no longer attached.';
    END IF;

    -- Fail-open sanity, same as 043: this session has no membership, so nothing here may
    -- restrict it.
    IF public.desk_history_horizon() IS NOT NULL THEN
        RAISE EXCEPTION
            'Migration 046 FAILED: desk_history_horizon() returned non-NULL for a session with '
            'no membership. Backend jobs are about to be silently restricted.';
    END IF;

    -- The percentage arrives pre-rendered with its sign, NOT as a number followed by `%%` in
    -- the format string. `%%` is an escaped percent that consumes no argument, so mixing the
    -- two miscounts the arguments and RAISE refuses to compile — which is precisely the bug
    -- that stopped migration 043 dead. Do not "simplify" this line.
    RAISE NOTICE 'Migration 046 OK — child writes bounded by the horizon (UPDATE+DELETE, not '
                 'INSERT), base_salary out of the authenticated grant, line discounts capped '
                 'at % of line gross via one shared constant.',
                 public.desk_discount_cap_percent()::text || '%';
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECKS (REAL SESSIONS ONLY — the SQL editor is superuser, bypasses RLS,
-- and can prove none of this)
-- ====================================================================================
-- 0) THE REGRESSION CHECK, and it is the important one. This file adds four restrictive
--    policies to the two busiest child tables in the schema and narrows a grant every screen
--    touches. As OWNER, then MANAGER, then STAFF:
--      * open the team list — names, roles and active/inactive all still render
--      * open Finance and a bill's detail — line items and payments still load
--      * ring up a walk-in, then edit it: change a line, change a payment, delete a line
--      * switch workspace, and switch branch
--    Any failure here is the column grant, and the fix is to add the missing column to
--    Section 2's GRANT list — not to restore the table-level grant.
--
-- 1) The child-write horizon actually binds. As a DRAWER-scoped desk, with a bill it raised
--    YESTERDAY (id noted while it was still visible):
--
--      DELETE FROM public.invoice_payments  WHERE invoice_id = '<yesterday''s bill>';
--      UPDATE public.invoice_line_items SET unit_price = 1 WHERE invoice_id = '<same>';
--      -- expect: 0 rows affected, both times. Before 046 both SUCCEEDED.
--
--    And today's bill must still be fully editable by that same desk:
--      UPDATE public.invoice_line_items SET quantity = 2 WHERE invoice_id = '<today''s bill>';
--      -- expect: 1 row
--
-- 2) Offline sync still works — the reason INSERT is untouched. With the device offline, ring
--    up a bill; bring it back online tomorrow and let it sync. The invoice, its lines and its
--    payments must all land, and the tax must be carved out correctly (that last part is the
--    SECURITY DEFINER reapportion triggers, which bypass these policies by design).
--
-- 3) base_salary is gone from the wire. As a desk seat, in the browser console:
--      await supabase.from('memberships').select('base_salary')
--      -- expect: an error mentioning permission for column base_salary, NOT a list of zeros
--      await supabase.from('memberships').select('user_id, role, is_active')
--      -- expect: the branch roster, exactly as before
--    Then confirm the stylist picker on both billing screens is still populated — that is the
--    check that matters, because an empty picker means the desk cannot bill at all.
--
-- 4) The line-discount cap, on BOTH billing paths, as a desk:
--      a ₹1000 line with ₹80  off  -> succeeds
--      a ₹1000 line with ₹300 off  -> DISCOUNT TOO LARGE ... on a ₹1000 line
--      a ₹1000 line with ₹900 off  -> DISCOUNT TOO LARGE   (this is the bypass 046 closes;
--                                     before 046 it succeeded and produced a ₹100 bill)
--    and the same three through create_walkin_bill on a Counter branch, which is where a
--    policy would have missed it entirely. As STAFF, ₹900 off must STILL succeed — the cap is
--    desk-only and this migration must not have made it everybody's.
--
-- 5) The 19% residual is real, and worth seeing once so nobody is surprised by it later:
--    as a desk, one ₹1000 line with ₹100 off AND ₹90 off the bill total both succeed, for
--    ₹190 off a ₹1000 service. That is the documented bound, not a hole — see the header.
--
-- 6) Re-run this whole file. It must succeed and change nothing.
-- ====================================================================================
