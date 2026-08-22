-- ====================================================================================
-- MIGRATION 045 — THE TWO INDEXES invoices HAS NEVER HAD
-- ====================================================================================
-- ⚠️  DO NOT RUN THIS FILE AS ONE EXECUTION. Read "HOW TO RUN" at the bottom first.
--     Every other migration in this repo is whole-file; this one cannot be, and running
--     it the usual way fails with
--         ERROR: CREATE INDEX CONCURRENTLY cannot run inside a transaction block
--
-- ====================================================================================
-- THIS IS NOT REALLY A RECEPTIONIST MIGRATION
-- ====================================================================================
-- It is sequenced with the receptionist work because the drawer summary made it obvious,
-- but the finding is much older and it affects every role.
--
-- `public.invoices` carries four indexes: the primary key, two on `public_token`, and
-- `(customer_id, created_at DESC) WHERE customer_id IS NOT NULL`.
--
-- Now look at what actually filters that table. `Invoices_Select`:
--
--     org_id = <claim>
--     AND ( role = 'OWNER'
--           OR (branch_id = <claim> AND (role = 'MANAGER' OR created_by_user_id = auth.uid())) )
--
-- Three columns — org_id, branch_id, created_by_user_id — and NOT ONE of them is indexed.
-- Every Finance page load, every Dashboard "Today's Revenue", every staff bill feed and
-- every AI analyst query is a sequential scan over the whole invoice table, filtered
-- afterwards. It works, and it gets linearly slower for the rest of the product's life. On
-- the busiest table in the schema.
--
-- So this is a straight win for OWNER, MANAGER, STAFF and APPRENTICE, and the receptionist
-- horizon (043) simply happens to want the same two indexes.
--
-- ====================================================================================
-- WHY THESE TWO, IN THIS COLUMN ORDER
-- ====================================================================================
-- 1. (branch_id, created_at DESC)
--    Everything a manager, an owner-at-a-branch, or the Dashboard asks is "this shop's
--    bills, most recent first, since <time>". Equality column first, range column second,
--    which is the order btree can actually use for both at once. Serves the
--    Desk_Read_Horizon policy's `created_at >= horizon` too.
--
-- 2. (created_by_user_id, created_at DESC)
--    The staff and desk path: `created_by_user_id = auth.uid()` is the whole of
--    Invoices_Select for those roles, and get_my_bill_feed and get_desk_drawer_summary both
--    then narrow by created_at. This is the index the drawer summary lives on.
--
-- NOT adding an org_id index. Every query that filters org_id also filters branch_id or
-- created_by_user_id — index (1) or (2) will already have cut the rows down to a handful
-- before org_id is checked, and a third index is three more writes on every bill for no
-- read that needs it. If a genuinely org-wide, branch-less query appears later, measure it
-- and add one then.
--
-- No partial-index WHERE clauses either: unlike customer_id, both of these columns are NOT
-- NULL on every row, so a predicate would exclude nothing and only narrow which queries
-- the planner is allowed to use it for.
--
-- ====================================================================================
-- WHY CONCURRENTLY, AND WHAT IT COSTS
-- ====================================================================================
-- A plain CREATE INDEX takes an ACCESS EXCLUSIVE lock on invoices for the whole build.
-- On a live system that is a till that cannot ring up a sale — and it is the one table
-- where a lock is felt immediately by a paying customer standing at a counter.
--
-- CONCURRENTLY takes no blocking lock. The costs, all acceptable here:
--   * it cannot run inside a transaction block, hence this file's unusual instructions;
--   * it does two table passes, so it is slower;
--   * if it FAILS it leaves an INVALID index behind that is never used but is still
--     maintained on every write. Recovery is in the section at the bottom. Check for it.
--
-- ====================================================================================
-- BEFORE YOU RUN THIS
-- ====================================================================================
-- Nothing here changes behaviour. No policy, no function, no column, no data. The only
-- observable effects are that reads get faster and writes get very slightly slower (two
-- more btree insertions per bill). It is safe to apply at any time, independently of 041 to
-- 044, and safe to skip if you want the receptionist work in front of a customer first.
--
-- Take a `before` measurement or the claim in this header is just a claim:
--
--     EXPLAIN (ANALYZE, BUFFERS)
--     SELECT id, total_amount, created_at FROM public.invoices
--      WHERE branch_id = '<a busy branch>'
--        AND created_at >= now() - interval '1 day'
--      ORDER BY created_at DESC;
--     -- expect today: Seq Scan on invoices
-- ====================================================================================


-- ── STATEMENT 1 ──────────────────────────────────────────────────────────────────────
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoices_branch_created
    ON public.invoices (branch_id, created_at DESC);


-- ── STATEMENT 2 ──────────────────────────────────────────────────────────────────────
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoices_creator_created
    ON public.invoices (created_by_user_id, created_at DESC);


-- ── STATEMENT 3 — comments, and these ARE transaction-safe ───────────────────────────
COMMENT ON INDEX public.idx_invoices_branch_created IS
    'The branch-and-recency path: Invoices_Select''s branch_id term plus the created_at '
    'ordering every finance screen uses. Before this, invoices had no index on any column '
    'RLS filters by, so every Finance read was a sequential scan. Migration 045.';

COMMENT ON INDEX public.idx_invoices_creator_created IS
    'The own-bills path: Invoices_Select reduces to created_by_user_id = auth.uid() for '
    'STAFF, APPRENTICE and RECEPTIONIST, and get_my_bill_feed / get_desk_drawer_summary '
    'then narrow by created_at. Migration 045.';


-- ====================================================================================
-- VERIFY — run this after both statements have finished
-- ====================================================================================

DO $$
DECLARE
    v_invalid TEXT;
    v_missing TEXT;
BEGIN
    -- Both present?
    SELECT string_agg(x, ', ') INTO v_missing
      FROM unnest(ARRAY['idx_invoices_branch_created', 'idx_invoices_creator_created']) AS x
     WHERE NOT EXISTS (
        SELECT 1 FROM pg_indexes
         WHERE schemaname = 'public' AND tablename = 'invoices' AND indexname = x);

    IF v_missing IS NOT NULL THEN
        RAISE EXCEPTION 'Migration 045 FAILED: missing index(es): %', v_missing;
    END IF;

    -- THE CHECK THAT MATTERS. A CONCURRENTLY build that failed leaves an index that is
    -- never used for reads but IS maintained on every write — the worst of both. It is
    -- invisible unless you look for indisvalid.
    SELECT string_agg(c.relname, ', ') INTO v_invalid
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_class t ON t.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND t.relname = 'invoices' AND NOT i.indisvalid;

    IF v_invalid IS NOT NULL THEN
        RAISE EXCEPTION
            'Migration 045 FAILED: INVALID index(es) on invoices: %. A CONCURRENTLY build '
            'did not complete. DROP INDEX CONCURRENTLY each one and re-run its statement.',
            v_invalid;
    END IF;

    RAISE NOTICE 'Migration 045 OK — both indexes present and valid.';
END $$;


-- ====================================================================================
-- HOW TO RUN — DIFFERENT FROM EVERY OTHER MIGRATION IN THIS FOLDER
-- ====================================================================================
-- CREATE INDEX CONCURRENTLY cannot run inside a transaction block, and both the Supabase
-- SQL editor and `psql -f` wrap a multi-statement script in one. So:
--
--   OPTION A — Supabase SQL editor (fine for two statements)
--     Paste and run STATEMENT 1 on its own. Wait for it to finish.
--     Paste and run STATEMENT 2 on its own. Wait for it to finish.
--     Then paste and run STATEMENT 3 and the VERIFY block together.
--
--   OPTION B — psql, using -c so each statement is its own implicit transaction
--     psql "$CONNECTION_STRING" -c "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoices_branch_created ON public.invoices (branch_id, created_at DESC);"
--     psql "$CONNECTION_STRING" -c "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoices_creator_created ON public.invoices (created_by_user_id, created_at DESC);"
--     then run STATEMENT 3 + VERIFY however you like.
--
-- Do NOT wrap either statement in BEGIN/COMMIT, and do not run them in parallel with each
-- other — two concurrent builds on the same table will simply make both slower.
--
-- ====================================================================================
-- POST-RUN — prove it did something
-- ====================================================================================
-- 1) The same EXPLAIN from the header, again:
--
--      EXPLAIN (ANALYZE, BUFFERS)
--      SELECT id, total_amount, created_at FROM public.invoices
--       WHERE branch_id = '<the same busy branch>'
--         AND created_at >= now() - interval '1 day'
--       ORDER BY created_at DESC;
--      -- expect now: Index Scan using idx_invoices_branch_created
--
--    On a small table the planner may still prefer a sequential scan and be right to. That
--    is not a failure; check again when the table is larger.
--
-- 2) The own-bills path, as a real STAFF session (not the SQL editor — RLS is the point):
--
--      EXPLAIN (ANALYZE) SELECT count(*) FROM public.invoices;
--      -- expect idx_invoices_creator_created to appear
--
-- 3) Billing still works. Ring up one bill. Two extra btree insertions per invoice is the
--    entire write cost of this migration, but confirm it rather than assume it.
--
-- 4) Confirm no invalid indexes crept in later — worth re-running the VERIFY block once a
--    day or two of real traffic has gone through.
-- ====================================================================================
