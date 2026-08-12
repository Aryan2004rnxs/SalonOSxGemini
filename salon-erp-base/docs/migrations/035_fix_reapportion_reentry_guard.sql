-- ====================================================================================
-- MIGRATION 035 — FIX: THE REAPPORTION GUARD WAS TOO BROAD
-- ====================================================================================
-- THE BUG
-- ====================================================================================
-- 032's reapportion triggers stop themselves recursing with:
--
--     IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
--
-- That is correct for the case it was written for — reapportion_invoice() UPDATEs
-- invoice_line_items, which re-enters the very trigger that called it. But
-- `pg_trigger_depth()` cannot tell "my own echo" from "somebody else's trigger", and it
-- suppresses BOTH.
--
-- `auto_apply_approved_invoice_edit()` IS a trigger (02_apply_approved_invoice_changes, BEFORE ROW
-- on invoice_edit_requests). Every write it makes therefore runs at depth 2, so an approved invoice
-- edit skipped reapportionment entirely. Measured, not theorised:
--
--     shares BEFORE                                    75.00   (= the bill discount)
--     after a TOP-LEVEL delete + reinsert              75.00   OK
--     after a NESTED (in-trigger) delete + reinsert     0.00   BROKEN
--
-- Because the edit path deletes and re-inserts every line, the reinserted rows take
-- bill_discount_share's DEFAULT 0 and nothing puts the apportionment back. The invoice then has
-- `discount_amount = 75` and `SUM(bill_discount_share) = 0`.
--
-- ====================================================================================
-- WHAT IT ACTUALLY COST, AND WHY IT STILL HAD TO BE FIXED NOW
-- ====================================================================================
-- Nothing crashed, and no figure anybody has seen was wrong:
--
--   * `invoices.total_amount` is untouched, so Finance, the dashboard, customer LTV, receipts and
--     WhatsApp templates were all unaffected.
--   * With `discount_policy = 'SALON_ABSORBS'` — the default, and every salon today —
--     `commission_base` is the rate card and does not read the share, so PAY was correct.
--
-- It becomes a money bug the moment either of two switches is flipped:
--
--   * `PRO_RATA`: commission_base is `taxable_value`, which is a GENERATED column reading
--     bill_discount_share. A missing share makes it too HIGH, so the salon overpays commission on
--     money it discounted away.
--   * `tax_enabled`: tax is carved out of `taxable_value`, so the same inflation overstates the
--     tax carved on an edited bill.
--
-- Both switches now exist in the UI. Shipping a latent defect behind a toggle somebody will find
-- is worse than shipping the toggle late.
--
-- ====================================================================================
-- THE FIX
-- ====================================================================================
-- Guard on identity, not on depth. The trigger sets a transaction-local flag before calling
-- reapportion_invoice() and clears it after; reapportion's own writes see the flag and return.
-- Anything arriving from a DIFFERENT trigger sees no flag and proceeds, at any nesting depth.
--
-- The flag is transaction-local (`set_config(..., is_local => true)`), so it cannot leak onto the
-- next request through a pooled connection — the same reason 032's gateway work insists on SET
-- LOCAL. If reapportion raises, the flag is left set, which is harmless: the transaction is
-- aborting anyway and the flag dies with it.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Replaces two functions from 032 and nothing
-- else — no schema change, no data change.
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.tg_reapportion_invoice_lines()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_id UUID;
BEGIN
    -- Our own echo: reapportion_invoice() below UPDATEs invoice_line_items, which re-enters here.
    IF COALESCE(current_setting('hivance.reapportioning', true), '') = 'on' THEN
        RETURN NULL;
    END IF;

    PERFORM set_config('hivance.reapportioning', 'on', true);

    FOR v_id IN
        SELECT DISTINCT invoice_id FROM changed_lines WHERE invoice_id IS NOT NULL
    LOOP
        PERFORM public.reapportion_invoice(v_id);
    END LOOP;

    -- Cleared so a LATER statement in the same transaction still reapportions. An invoice edit is
    -- exactly that shape: DELETE the lines, then INSERT them — two statements, two triggers, and
    -- the second one must run.
    PERFORM set_config('hivance.reapportioning', 'off', true);
    RETURN NULL;
END;
$fn$;

COMMENT ON FUNCTION public.tg_reapportion_invoice_lines() IS
    'Reapportions the bill discount and tax after any line write. Re-entry is blocked by a '
    'transaction-local flag rather than pg_trigger_depth(), which also suppressed writes made from '
    'OTHER triggers — notably auto_apply_approved_invoice_edit, so approved invoice edits silently '
    'lost their apportionment. Migrations 032, 035.';


CREATE OR REPLACE FUNCTION public.tg_reapportion_invoice_header()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN
    IF COALESCE(current_setting('hivance.reapportioning', true), '') = 'on' THEN
        RETURN NULL;
    END IF;
    PERFORM set_config('hivance.reapportioning', 'on', true);
    PERFORM public.reapportion_invoice(NEW.id);
    PERFORM set_config('hivance.reapportioning', 'off', true);
    RETURN NULL;
END;
$fn$;

COMMENT ON FUNCTION public.tg_reapportion_invoice_header() IS
    'Reapportions when the bill-level discount changes. Same identity-based re-entry guard as '
    'tg_reapportion_invoice_lines. Migrations 032, 035.';


-- ====================================================================================
-- BACKFILL — invoices whose apportionment the bug may already have wiped
-- ====================================================================================
-- Any invoice that was edited since 032 went live would have been left with a discount and no
-- shares. Recomputing every discounted invoice is cheap (14 of them) and idempotent, so it runs
-- unconditionally rather than trying to identify which ones were affected.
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
-- VERIFICATION — scripts/probe_invoice_edit_path.py, which measures both paths:
--
--   shares after a TOP-LEVEL delete + reinsert   -> must equal the bill discount
--   shares after a NESTED  delete + reinsert     -> must ALSO equal it (this is what 035 fixes)
--
-- And the invariant across every invoice:
--
--   SELECT count(*) FROM (
--     SELECT i.id FROM public.invoices i
--       JOIN public.invoice_line_items li ON li.invoice_id = i.id
--      GROUP BY i.id, i.discount_amount
--     HAVING round(SUM(li.bill_discount_share),2) <> round(COALESCE(i.discount_amount,0),2)) t;
--   -- expect 0
-- ====================================================================================
