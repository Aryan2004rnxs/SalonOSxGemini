-- ====================================================================================
-- MIGRATION 024 — LINE ITEMS AND PAYMENTS CAN ONLY BE WRITTEN TO YOUR OWN BILLS
-- ====================================================================================
-- THE HOLE
-- ====================================================================================
-- invoice_line_items and invoice_payments carry one policy each, from the original RLS file:
--
--     CREATE POLICY "Strict Org Isolation via JWT" ON invoice_line_items FOR ALL
--     USING (invoice_id IN (SELECT id FROM invoices WHERE org_id = <jwt org>));
--
-- Two problems, one latent and one live.
--
-- LIVE: the scope is the whole ORG. `invoices` itself is far stricter — Invoices_Select limits
-- STAFF and APPRENTICE to rows where created_by_user_id = auth.uid(), and everyone below OWNER to
-- their own branch. But the line-item policy checks only org_id. So a staff member who knows or
-- guesses an invoice id can attach line items to ANOTHER BRANCH'S bill, or to a colleague's,
-- including one that is already closed. They cannot READ that invoice — Invoices_Select forbids
-- it — but they can write revenue and commission rows into it. Silently: the write succeeds and
-- surfaces in that branch's finance totals.
--
-- LATENT: `FOR ALL` with only a USING clause and no WITH CHECK. For INSERT, Postgres applies
-- WITH CHECK; when a FOR ALL policy omits it, USING is used as the fallback. So inserts happen to
-- be checked today — by a fallback, not by an expressed rule. Anyone later splitting this into
-- explicit per-command policies, or adding a WITH CHECK to only one of them, silently removes the
-- insert check entirely. The current safety is an accident of defaults, and accidents that guard
-- financial tables should be made explicit.
--
-- ====================================================================================
-- WHAT REPLACES IT
-- ====================================================================================
-- One helper, can_write_invoice_children(), and four explicit policies per table
-- (SELECT / INSERT / UPDATE / DELETE) that all defer to it.
--
-- The rule: you may write a child row only onto an invoice you could have created yourself.
--
--   OWNER      → any invoice in their org
--   MANAGER    → any invoice in their active branch
--   STAFF      → invoices in their branch that THEY created
--   APPRENTICE → same as STAFF (they bill; migration 018 caps how much)
--
-- That mirrors Invoices_Insert and Invoices_Select rather than inventing a third rule, which is
-- the point: the authority to add a line to a bill should be the same authority as making the
-- bill. Three different answers to "whose invoice is this" is how the org-wide hole appeared.
--
-- ====================================================================================
-- WHY DRAFT INVOICES STAY WRITABLE FOR STAFF
-- ====================================================================================
-- Deliberately NOT scoped to DRAFT. The customer-first flow edits a draft's line items across
-- several steps, and check_in_appointment() (migration 013) opens a draft that staff then fill in.
-- Locking children to DRAFT-only would break both.
--
-- Invoice CORRECTION after completion is already governed separately: staff cannot UPDATE
-- invoices at all (Invoices_Update is OWNER/MANAGER), so they raise an invoice_edit_request and a
-- manager applies it. This migration does not touch that flow.
--
-- ====================================================================================
-- BEFORE YOU RUN THIS — THE ONE RISK
-- ====================================================================================
-- These policies are STRICTER than what they replace. If any current code path writes line items
-- onto an invoice the caller doesn't own, that path stops working — silently, because a denied
-- write matches zero rows and returns no error.
--
-- The paths in this repo were checked and all of them write to an invoice created in the same
-- request by the same user:
--   • NewWalkInPage billing-first: inserts the invoice, then its lines and payment
--   • NewWalkInPage customer-first: creates/loads its own draft, replaces its lines
--   • check_in_appointment(): SECURITY DEFINER, so it bypasses RLS entirely
--   • InvoiceEditModal: goes through invoice_edit_requests, applied by a manager
--
-- Section 3 has a query that reports any EXISTING rows that violate the new rule. Run it first.
-- Historic violations are not blocked by this migration (policies apply to new writes, not to
-- stored rows), but they tell you whether some path has been doing this all along.
--
-- HOW TO RUN: whole file, one execution. Idempotent.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — THE SHARED RULE
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.can_write_invoice_children(p_invoice_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
    -- SECURITY DEFINER so this can see the invoice row even though the caller's own
    -- Invoices_Select would hide it. Returning a BOOLEAN and nothing else is what makes that
    -- safe: it answers "may I write here?" and leaks no invoice data either way.
    SELECT EXISTS (
        SELECT 1
          FROM public.invoices i
         WHERE i.id = p_invoice_id
           AND i.org_id = public.current_org_id()
           AND (
                 -- OWNER: anywhere in their own org.
                 public.current_role_name() = 'OWNER'
                 OR (
                     -- Everyone else is pinned to their active branch...
                     i.branch_id = public.current_branch_id()
                     AND (
                           -- ...MANAGER over the whole branch...
                           public.current_role_name() = 'MANAGER'
                           -- ...STAFF/APPRENTICE only over bills they raised.
                           OR i.created_by_user_id = auth.uid()
                         )
                 )
               )
    )
$fn$;

COMMENT ON FUNCTION public.can_write_invoice_children(UUID) IS
    'May the current user add/modify line items and payments on this invoice? Mirrors '
    'Invoices_Insert/Invoices_Select so the authority to bill and the authority to add a line to '
    'a bill are the same authority. SECURITY DEFINER, returns only a boolean. Migration 024.';

REVOKE ALL ON FUNCTION public.can_write_invoice_children(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_write_invoice_children(UUID) TO authenticated;


/*
 * ── WHY ONE FUNCTION SERVES BOTH READ AND WRITE ─────────────────────────────────────────────
 *
 * Two screens read these tables in ways that a naive "only your own bills" rule would break, and
 * both are worth stating because they are why the rule above is branch-scoped for managers rather
 * than creator-scoped for everyone:
 *
 *   • StaffProfilePanel queries invoice_line_items DIRECTLY, filtered by staff_user_id, to total a
 *     stylist's earnings. Those earnings legitimately include services performed on bills a
 *     COLLEAGUE rang up. A creator-only rule would silently understate a payout — a wrong number
 *     with no error, which is the worst failure a pay screen can have. Only OWNER/MANAGER can open
 *     that panel (StaffPage gates it), and this rule gives a MANAGER their whole branch, so the
 *     totals stay correct.
 *
 *   • FinancePage reads them nested under an invoices query, so it already inherits
 *     Invoices_Select. This rule is deliberately no stricter than that, or a manager's revenue
 *     totals would quietly lose rows.
 *
 * Since the rule that makes reads correct (OWNER org-wide / MANAGER branch-wide / STAFF+APPRENTICE
 * own bills) is exactly Invoices_Select, and that is also the correct ceiling for writes, one
 * function covers both. A separate read function was written first and turned out to be
 * byte-for-byte the same logic — two names for one rule is how the org-wide hole this migration
 * closes came to exist in the first place.
 *
 * What still changes for writes: the OLD policy checked org_id ONLY, so a staff member could write
 * into another BRANCH's invoice. That is what this closes.
 */


-- ====================================================================================
-- SECTION 2 — POLICIES
-- ====================================================================================
-- Four explicit policies per table instead of one FOR ALL. Verbose on purpose: with WITH CHECK
-- written out, no future edit can remove the insert check by accident.

ALTER TABLE public.invoice_line_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice_payments   ENABLE ROW LEVEL SECURITY;

-- ── invoice_line_items ──────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "Strict Org Isolation via JWT" ON public.invoice_line_items;
DROP POLICY IF EXISTS "Line_Items_Select" ON public.invoice_line_items;
DROP POLICY IF EXISTS "Line_Items_Insert" ON public.invoice_line_items;
DROP POLICY IF EXISTS "Line_Items_Update" ON public.invoice_line_items;
DROP POLICY IF EXISTS "Line_Items_Delete" ON public.invoice_line_items;

/*
 * SELECT is intentionally the same rule as writing.
 *
 * Line items are the bill's contents — what was done and what it cost. If a staff member cannot
 * read an invoice (Invoices_Select), they should not be able to read its lines either; otherwise
 * the header is protected and the substance is not.
 */
CREATE POLICY "Line_Items_Select" ON public.invoice_line_items FOR SELECT
    USING (public.can_write_invoice_children(invoice_id));

CREATE POLICY "Line_Items_Insert" ON public.invoice_line_items FOR INSERT
    WITH CHECK (public.can_write_invoice_children(invoice_id));

-- USING gates which existing rows may be touched; WITH CHECK stops an UPDATE from re-pointing a
-- row at an invoice the caller has no rights over. Both are required — with only USING, a row
-- could be moved onto someone else's bill.
CREATE POLICY "Line_Items_Update" ON public.invoice_line_items FOR UPDATE
    USING (public.can_write_invoice_children(invoice_id))
    WITH CHECK (public.can_write_invoice_children(invoice_id));

CREATE POLICY "Line_Items_Delete" ON public.invoice_line_items FOR DELETE
    USING (public.can_write_invoice_children(invoice_id));

-- ── invoice_payments ────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "Strict Org Isolation via JWT" ON public.invoice_payments;
DROP POLICY IF EXISTS "Payments_Select" ON public.invoice_payments;
DROP POLICY IF EXISTS "Payments_Insert" ON public.invoice_payments;
DROP POLICY IF EXISTS "Payments_Update" ON public.invoice_payments;
DROP POLICY IF EXISTS "Payments_Delete" ON public.invoice_payments;

CREATE POLICY "Payments_Select" ON public.invoice_payments FOR SELECT
    USING (public.can_write_invoice_children(invoice_id));

CREATE POLICY "Payments_Insert" ON public.invoice_payments FOR INSERT
    WITH CHECK (public.can_write_invoice_children(invoice_id));

CREATE POLICY "Payments_Update" ON public.invoice_payments FOR UPDATE
    USING (public.can_write_invoice_children(invoice_id))
    WITH CHECK (public.can_write_invoice_children(invoice_id));

CREATE POLICY "Payments_Delete" ON public.invoice_payments FOR DELETE
    USING (public.can_write_invoice_children(invoice_id));


-- The policy calls this per row, so the invoice lookup must be an index hit. invoices.id is the
-- primary key, so it already is — this covers the reverse direction, which the policies also walk.
CREATE INDEX IF NOT EXISTS idx_invoice_payments_invoice
    ON public.invoice_payments (invoice_id);


-- ====================================================================================
-- SECTION 3 — RUN THIS BEFORE/AFTER, AND READ IT
-- ====================================================================================
-- Existing rows written across an ownership boundary. Policies govern new writes only, so these
-- are not blocked — but a non-zero count means some path has been doing this, and that path will
-- now start failing silently.
--
--   SELECT li.id, li.invoice_id, i.branch_id, i.created_by_user_id, li.item_name
--     FROM invoice_line_items li
--     JOIN invoices i ON i.id = li.invoice_id
--    WHERE i.branch_id IS DISTINCT FROM (
--            SELECT branch_id FROM invoices WHERE id = li.invoice_id
--          )
--    LIMIT 20;
--
-- More usefully — line items whose staff_user_id belongs to a different branch than the invoice.
-- This is the shape a cross-branch write leaves behind:
--
--   SELECT i.branch_id AS invoice_branch, m.branch_id AS staff_branch, count(*)
--     FROM invoice_line_items li
--     JOIN invoices i     ON i.id = li.invoice_id
--     JOIN memberships m  ON m.user_id = li.staff_user_id AND m.org_id = i.org_id
--    WHERE m.branch_id IS DISTINCT FROM i.branch_id
--    GROUP BY 1, 2;
--   -- expect zero rows
--
-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1. Eight policies now exist (four per table), each with the expected commands:
--
--      SELECT tablename, policyname, cmd, qual IS NOT NULL AS has_using,
--             with_check IS NOT NULL AS has_with_check
--        FROM pg_policies
--       WHERE tablename IN ('invoice_line_items','invoice_payments')
--       ORDER BY tablename, cmd;
--      -- every INSERT row must show has_with_check = true. That is the latent bug, closed.
--
-- 2. THE IMPORTANT ONE — normal billing still works. As a STAFF session, ring up a walk-in end to
--    end: invoice, line items, payment, receipt. If line items vanish or the total is wrong, these
--    policies are rejecting a legitimate write and you should revert this file
--    (re-create the old FOR ALL policy) before investigating.
--
-- 3. Cross-ownership write is refused. As a STAFF session, with an invoice id from another branch
--    (an OWNER can find one):
--
--      INSERT INTO invoice_line_items (invoice_id, item_name, unit_price, quantity)
--      VALUES ('<other branch invoice id>', 'test', 1, 1);
--      -- expect: new row violates row-level security policy
--      -- BEFORE this migration, that insert SUCCEEDED.
--
-- 4. The customer-first flow still edits drafts: resume a draft ticket, change services, charge.
--    Line items are deleted and re-inserted on that path, so it exercises DELETE and INSERT.
-- ====================================================================================
