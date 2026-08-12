-- ====================================================================================
-- MIGRATION 036 — A STYLIST CAN SEE THE PART OF A BILL THEY DID
-- ====================================================================================
-- THE BUG
-- ====================================================================================
-- Two stylists work one customer: Rio does the haircut, Sana does the colour, Sana rings
-- the bill up. Rio opens Finance and sees nothing. Not a partial row, not a greyed row —
-- the bill does not exist for him.
--
-- Why, exactly:
--
--   • FinancePage.tsx issues `from('invoices').select('..., invoice_line_items(...)')` with
--     NO staff predicate at all. Every bit of "whose bills are these" comes from RLS.
--   • `Invoices_Select` limits STAFF and APPRENTICE to `created_by_user_id = auth.uid()`.
--     Sana created it, so the PARENT row is invisible to Rio.
--   • A PostgREST embed is a lateral join off the parent. No parent row → no children.
--     `Line_Items_Select` (migration 024) would have hidden them anyway: it defers to
--     can_write_invoice_children(), which is also creator-scoped for STAFF.
--
-- So the omission happens twice, independently, and neither one errors. Rio's Finance page
-- is simply short by however much of the day he spent on other people's tickets.
--
-- Migration 028 already met this exact wall and said so, in get_staff_earnings' own comment:
-- "SECURITY DEFINER because migration 024 scopes STAFF reads of invoice_line_items to bills
-- they CREATED, which silently omits services performed on a colleague's bill and understates
-- pay." That fix was applied to the pay screen and never to the ledger, which is why "My pay"
-- has always been right while Finance has always been wrong — the two disagree today.
--
-- WHICH PLAN: BOTH, identically. Nothing here is plan-dependent.
--   • FinancePage is mounted twice: Dashboard.tsx:589 (Full) and PureBillingShell.tsx:74
--     (Counter). Same component, same query.
--   • Full's Finance tab is NOT role-gated (Dashboard.tsx:677) — every role sees it.
--   • capabilities.ts documents canSeeFinance as "a stylist checking their own day's takings
--     is the point". The intent was always own-takings; the implementation delivers
--     own-BILLINGS, which is a different set whenever two people share a ticket.
--
-- ====================================================================================
-- WHY THIS IS AN RPC AND NOT A WIDER POLICY
-- ====================================================================================
-- The obvious fix is to add "...OR I have a line on this bill" to `Invoices_Select`. Do not
-- do that. Three screens read `invoices` with no predicate and take their meaning entirely
-- from that policy:
--
--   • Dashboard.tsx:245 — `select('total_amount', {count:'exact'})`, unfiltered, labelled
--     "My Revenue" and "My Walk-ins" for a stylist (Dashboard.tsx:436). Widen the policy and
--     that stat silently starts counting the WHOLE value of every bill a stylist merely
--     touched. A stylist who did one ₹200 haircut on a ₹5,000 ticket would see ₹5,000 of
--     "My Revenue". Wrong money, no error, no way to notice.
--   • Dashboard.tsx:257 — "recent transactions", same shape.
--   • FinancePage's own snapshot, which sums `total_amount` per invoice (FinancePage.tsx:150).
--
-- Widening one policy to fix one screen would break three. So the read is ADDITIVE and
-- explicitly shaped instead: one SECURITY DEFINER function that returns exactly the feed the
-- staff view needs, with the caller's own share already computed. Every existing policy is
-- left byte-for-byte alone, so no screen changes meaning unless it opts in by calling this.
--
-- That is also why this is safe to ship on its own: applying this file changes nothing until
-- FinancePage calls it.
--
-- ====================================================================================
-- WHAT THE FUNCTION DELIBERATELY WILL NOT RETURN
-- ====================================================================================
-- On a bill the caller did NOT raise:
--   • only their OWN line items — not the colleague's services, prices or commission
--   • no payment rows — who paid how is the drawer-holder's business, and a payment cannot
--     be attributed to a line, so there is no honest per-person split of it
--   • no customer phone number
-- On a bill the caller DID raise, everything, because they already see all of it today.
--
-- And on BILLING_ONLY the customer name is nulled outright. This function is SECURITY
-- DEFINER, so it bypasses migration 027's RESTRICTIVE plan gate on `customers`; a definer
-- function that bypasses a gate has to re-assert it in its own body or the gate has a hole
-- shaped like this function. (In practice Counter bills carry customer_id = NULL —
-- migration 029:224 — so this is belt and braces, which is the right amount for a gate.)
--
-- ====================================================================================
-- HOW TO RUN: whole file, one execution. Idempotent. No table is altered, no policy is
-- touched, nothing is backfilled. Safe to run on a live database at any time.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — THE FEED
-- ====================================================================================

DROP FUNCTION IF EXISTS public.get_my_bill_feed(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, INT);

CREATE FUNCTION public.get_my_bill_feed(
    p_from   TIMESTAMPTZ,
    p_to     TIMESTAMPTZ,
    p_status TEXT DEFAULT NULL,
    p_limit  INT  DEFAULT 500
)
RETURNS TABLE (
    id              UUID,
    org_id          UUID,
    branch_id       UUID,
    created_at      TIMESTAMPTZ,
    status          TEXT,
    total_amount    NUMERIC,
    subtotal_amount NUMERIC,
    discount_amount NUMERIC,
    tax_amount      NUMERIC,
    is_edited       BOOLEAN,
    last_edited_at  TIMESTAMPTZ,
    customer_name   TEXT,
    customer_phone  TEXT,
    i_raised_it     BOOLEAN,
    my_share        NUMERIC,
    line_items      JSONB,
    payments        JSONB
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_uid    UUID := auth.uid();
    v_org    UUID := public.current_org_id();
    v_branch UUID := public.current_branch_id();
    v_plan   TEXT;
BEGIN
    -- Refuse rather than return an empty set. "You have no bills" and "you are not signed in"
    -- are different statements, and only one of them is ever true of a working session.
    IF v_uid IS NULL OR v_org IS NULL THEN
        RAISE EXCEPTION 'ACCESS DENIED: no active workspace on this session.';
    END IF;

    -- Read from the branch row, never the JWT claim: a token minted before an upgrade is
    -- valid for up to 48 hours and would otherwise carry the old plan with it.
    v_plan := public.current_plan_code();

    RETURN QUERY
    WITH mine AS (
        SELECT i.id, i.org_id, i.branch_id, i.customer_id, i.created_at,
               i.status, i.total_amount, i.subtotal_amount, i.discount_amount, i.tax_amount,
               i.is_edited, i.last_edited_at,
               (i.created_by_user_id = v_uid) AS raised
          FROM public.invoices i
         WHERE i.org_id = v_org
           -- Branch-scoped for everyone, matching what Invoices_Select does to every role
           -- below OWNER. An owner reading this function gets their active branch, which is
           -- what the header above them already says they are looking at.
           AND (v_branch IS NULL OR i.branch_id = v_branch)
           -- A draft is not a transaction. The nested query this replaces let drafts through
           -- when the status filter was "All", which is how a ₹0 row with no payment tag
           -- occasionally appeared in the ledger.
           AND i.status::TEXT <> 'DRAFT'
           AND i.created_at >= p_from
           AND i.created_at <= p_to
           AND (p_status IS NULL OR i.status::TEXT = p_status)
           AND (
                 i.created_by_user_id = v_uid
                 -- The whole point of this migration.
                 OR EXISTS (
                     SELECT 1 FROM public.invoice_line_items li
                      WHERE li.invoice_id = i.id
                        AND li.staff_user_id = v_uid
                 )
               )
         ORDER BY i.created_at DESC
         LIMIT GREATEST(COALESCE(p_limit, 500), 1)
    )
    SELECT
        m.id,
        m.org_id,
        m.branch_id,
        m.created_at,
        m.status::TEXT,
        m.total_amount,
        m.subtotal_amount,
        m.discount_amount,
        m.tax_amount,
        COALESCE(m.is_edited, FALSE),
        m.last_edited_at,
        -- See the header: this function bypasses 027's plan gate on customers, so it
        -- re-asserts it here.
        CASE WHEN v_plan = 'BILLING_ONLY' THEN NULL ELSE c.full_name END,
        CASE WHEN m.raised AND v_plan <> 'BILLING_ONLY' THEN c.phone_number ELSE NULL END,
        m.raised,
        COALESCE(li.my_value, 0),
        COALESCE(li.rows_json, '[]'::JSONB),
        COALESCE(pay.rows_json, '[]'::JSONB)
      FROM mine m
      LEFT JOIN public.customers c ON c.id = m.customer_id
      LEFT JOIN LATERAL (
          SELECT
              jsonb_agg(
                  jsonb_build_object(
                      'id',                   x.id,
                      'catalog_item_id',      x.catalog_item_id,
                      'item_name',            x.item_name,
                      'staff_user_id',        x.staff_user_id,
                      'staff_name',           x.staff_name,
                      'unit_price',           x.unit_price,
                      'quantity',             x.quantity,
                      'line_discount_amount', x.line_discount_amount,
                      'commission_earned',    x.commission_earned,
                      'is_mine',              x.is_mine
                  ) ORDER BY x.created_at
              )                                             AS rows_json,
              SUM(CASE WHEN x.is_mine THEN x.line_value ELSE 0 END) AS my_value
            FROM (
                SELECT
                    l.id, l.catalog_item_id, l.item_name, l.staff_user_id,
                    u.full_name                                  AS staff_name,
                    l.unit_price,
                    COALESCE(l.quantity, 1)                      AS quantity,
                    COALESCE(l.line_discount_amount, 0)          AS line_discount_amount,
                    COALESCE(l.commission_earned, 0)             AS commission_earned,
                    (l.staff_user_id = v_uid)                    AS is_mine,
                    l.created_at,
                    -- IDENTICAL to get_staff_earnings (028:378), stylist.py:61, services.py:21,
                    -- compiler.py:198 and salary.ts:127 — qty x price - line_discount, bill
                    -- discount not apportioned. That is deliberate and it is NOT the right
                    -- formula: migration 032's line_economics view is. It is written this way
                    -- so the figure in Finance and the figure on "My pay" agree TODAY. When the
                    -- 032 sweep repoints those six sites at line_economics.commission_base,
                    -- this is the seventh and must move in the same commit.
                    (COALESCE(l.quantity, 1) * l.unit_price
                        - COALESCE(l.line_discount_amount, 0))   AS line_value
                  FROM public.invoice_line_items l
                  LEFT JOIN public.users u ON u.id = l.staff_user_id
                 WHERE l.invoice_id = m.id
                   -- Their own work always; everyone else's only on a bill they raised.
                   AND (m.raised OR l.staff_user_id = v_uid)
            ) x
      ) li ON TRUE
      LEFT JOIN LATERAL (
          SELECT jsonb_agg(
                     jsonb_build_object('id', p.id, 'payment_method', p.payment_method, 'amount', p.amount)
                 ) AS rows_json
            FROM public.invoice_payments p
           WHERE p.invoice_id = m.id
      ) pay ON m.raised   -- not raised → no payment rows at all
     ORDER BY m.created_at DESC;
END;
$fn$;

COMMENT ON FUNCTION public.get_my_bill_feed(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, INT) IS
    'Bills the CALLER personally touched in a period — raised, or performed at least one line '
    'on — with their own share pre-computed. SECURITY DEFINER for the same reason as '
    'get_staff_earnings: migration 024 scopes STAFF reads of invoices and invoice_line_items to '
    'bills they CREATED, so a service done on a colleague''s ticket is invisible in Finance. '
    'On a bill they did not raise it returns only their own lines, no payments and no customer '
    'phone; on BILLING_ONLY it also nulls the customer name, re-asserting migration 027''s plan '
    'gate that SECURITY DEFINER bypasses. Additive: no policy was widened, because three '
    'screens read `invoices` unfiltered and rely on Invoices_Select to mean "mine". '
    'Migration 036.';

REVOKE ALL ON FUNCTION public.get_my_bill_feed(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_bill_feed(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, INT) TO authenticated;


-- ====================================================================================
-- SECTION 2 — INDEXES
-- ====================================================================================
-- The EXISTS probe walks invoice_line_items by staff_user_id. Migration 028 already added
-- idx_line_items_staff_created (staff_user_id, created_at) for get_staff_earnings; this is
-- the same access path, so nothing new is needed. Stated rather than assumed, because if
-- that index is ever dropped this function degrades to a sequential scan per page load.
--
--   SELECT indexname FROM pg_indexes
--    WHERE tablename = 'invoice_line_items' AND indexname = 'idx_line_items_staff_created';
--   -- expect one row


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1. The signature exists and is a definer:
--
--      SELECT proname, prosecdef, provolatile
--        FROM pg_proc WHERE proname = 'get_my_bill_feed';
--      -- expect prosecdef = true, provolatile = 's'
--
-- 2. THE ONE THAT MATTERS — the two-stylist bill. Needs two real sessions.
--    As Sana (STAFF), ring up one ticket with two lines: her colour, Rio's haircut.
--    Then as Rio (STAFF):
--
--      SELECT id, i_raised_it, my_share,
--             jsonb_array_length(line_items) AS lines_visible,
--             jsonb_array_length(payments)   AS payments_visible
--        FROM public.get_my_bill_feed(now() - interval '1 day', now());
--
--      -- expect: the bill IS listed; i_raised_it = false; my_share = the haircut only;
--      --         lines_visible = 1 (his line, not Sana's); payments_visible = 0.
--      -- BEFORE this migration the equivalent nested query returned ZERO ROWS for Rio.
--
--    And the same query as Sana: i_raised_it = true, lines_visible = 2, payments_visible >= 1.
--
-- 3. Nothing else moved. As Rio, the old path must still be creator-scoped:
--
--      SELECT count(*) FROM public.invoices;                 -- unchanged from before
--      SELECT count(*) FROM public.invoice_line_items;        -- unchanged from before
--      -- If either number grew, a policy was edited by mistake. Revert.
--
--    That is the assertion that protects Dashboard's "My Revenue".
--
-- 4. The plan gate held. As a Counter STAFF session:
--
--      SELECT count(*) FROM public.get_my_bill_feed(now() - interval '30 days', now())
--       WHERE customer_name IS NOT NULL;
--      -- expect 0
--
-- 5. Cross-org isolation. As a user in org B, with org A's date range: zero rows. There is no
--    org parameter to point elsewhere, so this is structural — the same property migration
--    028's RPCs have.
-- ====================================================================================
