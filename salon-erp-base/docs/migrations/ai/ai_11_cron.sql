-- ====================================================================================
-- MIGRATION ai_11 — SCHEDULED MAINTENANCE: lifecycle recompute, proposal expiry,
--                    festival runway alarm, log pruning
-- ====================================================================================
-- Reference: docs/architecture/IMPLEMENTATION_PLAN.md §4 track S row S11 ("Pure SQL
--            only -- pg_net is absent"),
--            docs/architecture/opportunities/03-churned.md §2/§4 (lifecycle recomputed
--            nightly by pure SQL; D-035's DEAD promotion; the state boundaries),
--            docs/architecture/opportunities/05-regular-due.md §3 (the state table and
--            the interval_basis vocabulary; D-018's median-parity requirement),
--            docs/architecture/opportunities/04-festival.md §7 (TWO staleness guards --
--            the 120-day runway alarm is guard 1; guard 2 lives inside the consuming
--            gate in Python, not here, and matters more),
--            docs/architecture/DECISIONS.md D-018, D-025, D-034, D-035.
--
-- PURE SQL ONLY -- pg_net IS NOT INSTALLED, AND THAT IS A CONSTRAINT, NOT AN OVERSIGHT
-- ------------------------------------------------------------------------------------
-- Verified on this database: pg_net is available but NOT installed, so Postgres cannot
-- make an HTTP call. Every job below is therefore pure SQL over local tables. In
-- particular, **pg_cron must never trigger the offer pipeline** -- the pipeline needs
-- an LLM and the WhatsApp bridge, so its scheduler is Cloud Scheduler hitting
-- POST /internal/ai/scan over OIDC (doc 08 §1, track D3), not a cron job in here.
-- If a future session installs pg_net, that does NOT make scheduling the pipeline from
-- SQL correct: it would bypass the OIDC boundary, the chunking, and I4's server-side
-- enumeration all at once.
--
-- pg_cron QUEUES OVERLAPPING RUNS RATHER THAN SKIPPING THEM, so every job here must
-- stay fast and must be safe to run twice. All four are idempotent by construction
-- (they compute a state from source data, or delete rows past a cutoff).
--
-- cron.timezone DEFAULTS TO GMT. The nightly recompute is scheduled at 20:10 UTC =
-- 01:40 IST, deliberately inside the salon dead zone rather than at a "tidy" 00:00 UTC
-- (05:30 IST), which is when early-opening salons are already billing. IST has no DST,
-- so this offset is stable forever (the same reasoning D3 records for the weekly scan).
--
-- WHY THE LIFECYCLE RECOMPUTE IS SQL AND NOT PYTHON
-- ------------------------------------------------------------------------------------
-- 03-churned.md §4 states it directly: "ai.customer_lifecycle, recomputed nightly by
-- pure SQL, already decided." Three finders read it (churned, festival, regular_due),
-- so it must exist before any of them runs and must not depend on the engine being
-- invoked. What is NOT here is the L2 hierarchical shrinkage cascade -- that stays in
-- regular_due's Python (R1/R2). The relationship is deliberate and worth stating so a
-- later session does not "unify" them:
--
--     this job writes  current_gap_days = the customer's OWN median gap
--                      interval_basis   = CUSTOMER_MEDIAN | SINGLE_GAP | NO_HISTORY
--     regular_due then blends that toward branch/segment/platform priors (L2),
--                      producing a SHRUNK gap and a richer interval_basis
--
-- So this is not a second definition of current_gap -- it is the CUSTOMER_MEDIAN level
-- of the same cascade, computed once, nightly, for the consumers that only need
-- absolute-threshold states. D-018's median definition is used verbatim
-- (percentile_cont(0.5) over gaps between DISTINCT branch-local visit days), so it
-- agrees with public.get_recall_context by construction rather than by luck.
--
-- HOW TO RUN: whole file, one execution, AFTER ai_04 and ai_05. Idempotent. If pg_cron
-- is not enabled the functions still install and the file reports how to schedule them
-- -- a migration that hard-fails on a missing extension is a migration nobody can run
-- (the house pattern from 012_appointment_lifecycle.sql SECTION 9).
-- ====================================================================================

-- ------------------------------------------------------------------------------------
-- SECTION 1 — ai.recompute_customer_lifecycle
-- ------------------------------------------------------------------------------------
-- Rebuilds ai.customer_lifecycle for every active branch, per (branch, customer,
-- service). Runs as SECURITY DEFINER because it must see every tenant's rows -- it is
-- a platform maintenance job with no caller identity, exactly like
-- public.sweep_overdue_appointments (012). It is REVOKEd from everyone except
-- ai_worker below, so nothing user-facing can invoke it.
CREATE OR REPLACE FUNCTION ai.recompute_customer_lifecycle(p_branch_id UUID DEFAULT NULL)
RETURNS INTEGER   -- rows written
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, ai, pg_temp
AS $$
DECLARE
    v_rows INTEGER;
BEGIN
    -- One statement, not a loop over branches: 1500 branches x a per-branch query is
    -- 1500 round trips inside a job that pg_cron will queue rather than skip if it
    -- overruns. p_branch_id is for targeted recomputation from a test or a manual
    -- backfill, NULL meaning "every active branch".
    WITH visit_days AS (
        -- Distinct branch-local visit DAYS per (customer, service). Distinct days, not
        -- invoices: two bills on one afternoon are one visit, and counting them twice
        -- would halve every gap. Same grouping as get_recall_context's own CTE (D-018).
        SELECT i.branch_id,
               i.customer_id,
               li.catalog_item_id,
               i.org_id,
               (i.created_at AT TIME ZONE public.org_timezone(i.org_id, i.branch_id))::date AS visit_date
          FROM public.invoices i
          JOIN public.invoice_line_items li ON li.invoice_id = i.id
          JOIN public.branches b            ON b.id = i.branch_id
          JOIN public.organizations o       ON o.id = i.org_id
         WHERE i.status = 'COMPLETED'          -- every revenue/visit query filters this (R5)
           AND i.customer_id IS NOT NULL
           AND li.catalog_item_id IS NOT NULL
           AND b.is_active
           AND o.is_active
           AND (p_branch_id IS NULL OR i.branch_id = p_branch_id)
         GROUP BY i.branch_id, i.customer_id, li.catalog_item_id, i.org_id,
                  (i.created_at AT TIME ZONE public.org_timezone(i.org_id, i.branch_id))::date
    ),
    gaps AS (
        SELECT branch_id, customer_id, catalog_item_id, org_id, visit_date,
               visit_date - LAG(visit_date) OVER (
                   PARTITION BY branch_id, customer_id, catalog_item_id ORDER BY visit_date
               ) AS gap_days
          FROM visit_days
    ),
    per_service AS (
        SELECT branch_id, customer_id, catalog_item_id, org_id,
               count(*)                                              AS visit_count,
               max(visit_date)                                        AS last_visit_date,
               -- Discard NULL (the first visit has no preceding gap) and <= 0 gaps.
               percentile_cont(0.5) WITHIN GROUP (
                   ORDER BY gap_days
               ) FILTER (WHERE gap_days IS NOT NULL AND gap_days > 0) AS median_gap_days,
               count(gap_days) FILTER (WHERE gap_days IS NOT NULL AND gap_days > 0) AS gap_count
          FROM gaps
         GROUP BY branch_id, customer_id, catalog_item_id, org_id
    ),
    branch_median AS (
        -- Fallback prior for customers with too few gaps of their own. This is the
        -- BRANCH level of the cascade, and recording it via interval_basis is what
        -- keeps the honesty label meaningful downstream.
        SELECT branch_id, catalog_item_id,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY median_gap_days)
                   FILTER (WHERE median_gap_days IS NOT NULL) AS branch_median_gap
          FROM per_service
         GROUP BY branch_id, catalog_item_id
    ),
    winbacks AS (
        -- D-035: counted from the contact ledger, all time, no window.
        SELECT customer_id, count(*) AS attempts
          FROM ai.contact_ledger
         WHERE workflow_code = 'churned'
         GROUP BY customer_id
    ),
    resolved AS (
        SELECT ps.branch_id, ps.customer_id, ps.catalog_item_id, ps.org_id,
               ps.visit_count,
               (CURRENT_DATE - ps.last_visit_date)::int AS days_since,
               COALESCE(ps.median_gap_days, bm.branch_median_gap) AS gap_days,
               CASE
                   WHEN ps.gap_count >= 2 THEN 'CUSTOMER_MEDIAN'
                   WHEN ps.gap_count = 1  THEN 'SINGLE_GAP'
                   WHEN bm.branch_median_gap IS NOT NULL THEN 'BRANCH'
                   ELSE 'NO_HISTORY'
               END AS interval_basis,
               COALESCE(w.attempts, 0)::smallint AS winback_attempts
          FROM per_service ps
          LEFT JOIN branch_median bm
                 ON bm.branch_id = ps.branch_id AND bm.catalog_item_id = ps.catalog_item_id
          LEFT JOIN winbacks w ON w.customer_id = ps.customer_id
    ),
    classified AS (
        SELECT r.*,
               -- NULLIF guards the division: a zero median gap is impossible after
               -- distinct-day grouping, but 05-regular-due.md §8 requires the guard
               -- anyway, because a zero here divides into position_in_window and
               -- produces infinity.
               (r.days_since / NULLIF(r.gap_days, 0)) AS position_in_window,
               CASE
                   -- Absolute-threshold states first: these are what churned and
                   -- festival read, and they must not depend on a gap estimate that
                   -- may be NULL for a one-visit customer.
                   WHEN r.winback_attempts >= 2 OR r.days_since > 540 THEN 'DEAD'
                   WHEN r.days_since > 365                             THEN 'DORMANT'
                   WHEN r.days_since >= 180                            THEN 'LAPSED'
                   -- NEW: one visit, inside 45 days (05-regular-due.md §3). Checked
                   -- after the lapse ladder so a single-visit customer who vanished for
                   -- a year reads DORMANT, not NEW.
                   WHEN r.visit_count = 1 AND r.days_since < 45        THEN 'NEW'
                   -- Relative states need a gap estimate. With none, the customer is
                   -- not classifiable into the cycle-relative band; AT_RISK's absolute
                   -- 100-180 day arm still applies.
                   WHEN r.gap_days IS NULL THEN
                       CASE WHEN r.days_since >= 100 THEN 'AT_RISK' ELSE 'ACTIVE' END
                   WHEN r.days_since >= 100 AND r.days_since < 180     THEN 'AT_RISK'
                   WHEN (r.days_since / NULLIF(r.gap_days, 0)) >= 2.0  THEN 'AT_RISK'
                   WHEN (r.days_since / NULLIF(r.gap_days, 0)) >= 1.3  THEN 'OVERDUE'
                   WHEN (r.days_since / NULLIF(r.gap_days, 0)) >= 1.0  THEN 'DUE'
                   ELSE 'ACTIVE'
               END AS lifecycle_state
          FROM resolved r
    )
    INSERT INTO ai.customer_lifecycle (
        branch_id, customer_id, catalog_item_id, org_id, lifecycle_state,
        days_since_last_visit, current_gap_days, interval_basis, visit_count,
        winback_attempts, computed_at
    )
    SELECT branch_id, customer_id, catalog_item_id, org_id, lifecycle_state,
           days_since, gap_days, interval_basis, visit_count, winback_attempts, NOW()
      FROM classified
    ON CONFLICT (branch_id, customer_id, catalog_item_id) DO UPDATE SET
        lifecycle_state        = EXCLUDED.lifecycle_state,
        days_since_last_visit  = EXCLUDED.days_since_last_visit,
        current_gap_days       = EXCLUDED.current_gap_days,
        interval_basis         = EXCLUDED.interval_basis,
        visit_count            = EXCLUDED.visit_count,
        winback_attempts       = EXCLUDED.winback_attempts,
        computed_at            = EXCLUDED.computed_at;

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows;
END;
$$;

COMMENT ON FUNCTION ai.recompute_customer_lifecycle(UUID) IS
    'Nightly, pure SQL (03-churned.md §4). Writes the CUSTOMER_MEDIAN level of the gap '
    'cascade; regular_due''s L2 shrinkage blends it toward priors on top -- not a second '
    'definition of current_gap. Median per D-018 so it agrees with get_recall_context. '
    'A returning DEAD customer becomes ACTIVE again automatically, because the state is '
    'recomputed from invoices rather than latched (D-035).';

REVOKE ALL ON FUNCTION ai.recompute_customer_lifecycle(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ai.recompute_customer_lifecycle(UUID) TO ai_worker;

-- ------------------------------------------------------------------------------------
-- SECTION 2 — ai.expire_stale_proposals
-- ------------------------------------------------------------------------------------
-- AWAITING_APPROVAL past expires_at -> EXPIRED. Doc 04 §10's owner-actions row: an
-- approve after expires_at is a 409/410, and this job is what makes the status honest
-- rather than leaving a stale proposal that looks actionable on the owner's dashboard.
CREATE OR REPLACE FUNCTION ai.expire_stale_proposals()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, ai, pg_temp
AS $$
DECLARE
    v_rows INTEGER;
BEGIN
    UPDATE ai.proposals
       SET status = 'EXPIRED'
     WHERE status IN ('DRAFT','AWAITING_APPROVAL')
       AND expires_at <= NOW();
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows;
END;
$$;

COMMENT ON FUNCTION ai.expire_stale_proposals() IS
    'DRAFT/AWAITING_APPROVAL past expires_at -> EXPIRED. Also releases the partial '
    'unique index uq_ai_proposals_open, so next period''s run can create a fresh '
    'proposal for the same branch instead of colliding with an abandoned one.';

REVOKE ALL ON FUNCTION ai.expire_stale_proposals() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ai.expire_stale_proposals() TO ai_worker;

-- ------------------------------------------------------------------------------------
-- SECTION 3 — ai.check_festival_runway
-- ------------------------------------------------------------------------------------
-- 04-festival.md §7 guard 1: if max(festival_date) < CURRENT_DATE + 120, notify.
--
-- THIS IS THE WEAKER OF THE TWO GUARDS, AND THE DOC SAYS SO. "Guard 2 matters more" --
-- the staleness check INSIDE the consuming gate, which sets FESTIVAL_CALENDAR_STALE on
-- the proposal at the 60-day mark. That one lives in Python (app/services/rules/
-- festival_overlap.py, E9) because "alarms get muted, and the consuming code is where
-- the wrong answer is produced." An empty calendar fails OPEN -- no future rows means
-- every overlap check passes and the engine discounts straight through Diwali -- so
-- this alarm existing must never be mistaken for the problem being handled.
--
-- Returns the shortfall in days (0 when healthy) rather than writing a notification
-- row: public.app_notifications requires a user_id and has no broadcast row, so
-- "notify" here means "surface a number a human or a monitor can read", not "insert a
-- per-owner alert about platform seed data the owner cannot fix anyway".
CREATE OR REPLACE FUNCTION ai.check_festival_runway()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, ai, pg_temp
AS $$
DECLARE
    v_max_date DATE;
    v_floor    DATE := CURRENT_DATE + 120;
    v_short    INTEGER;
BEGIN
    SELECT max(festival_date) INTO v_max_date FROM ai.festival_calendar;

    IF v_max_date IS NULL THEN
        RAISE WARNING 'ai.check_festival_runway: festival calendar is EMPTY -- every '
                      'festival gate now fails OPEN. Run scripts/build_festival_seed.mjs.';
        RETURN 999999;
    END IF;

    v_short := GREATEST(0, (v_floor - v_max_date)::int);

    IF v_short > 0 THEN
        RAISE WARNING 'ai.check_festival_runway: calendar ends % (% day(s) short of the '
                      '120-day floor). Add next year''s docs/data/festival_calendar_<year>.csv '
                      'and re-run scripts/build_festival_seed.mjs.', v_max_date, v_short;
    END IF;

    RETURN v_short;
END;
$$;

COMMENT ON FUNCTION ai.check_festival_runway() IS
    '04-festival.md §7 guard 1 (the 120-day runway alarm). Guard 2 -- the 60-day '
    'staleness check INSIDE the consuming gate -- matters more and lives in Python, '
    'because an empty calendar fails OPEN and alarms get muted. Returns days short, 0 = healthy.';

REVOKE ALL ON FUNCTION ai.check_festival_runway() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ai.check_festival_runway() TO ai_worker;

-- ------------------------------------------------------------------------------------
-- SECTION 4 — ai.prune_run_logs
-- ------------------------------------------------------------------------------------
-- ai.run_steps is an audit log for humans, never replayed into a prompt, so it has no
-- value once nobody is debugging that run. 90 days per the older plan's §5.6.
-- ai.runs itself is NOT pruned here: proposals reference it, and a proposal's
-- provenance ("which run produced this, and with what rulebook snapshot") is the thing
-- that makes "why did it propose that?" answerable months later.
CREATE OR REPLACE FUNCTION ai.prune_run_logs(p_keep_days INTEGER DEFAULT 90)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, ai, pg_temp
AS $$
DECLARE
    v_rows INTEGER;
BEGIN
    DELETE FROM ai.run_steps WHERE started_at < NOW() - make_interval(days => p_keep_days);
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows;
END;
$$;

COMMENT ON FUNCTION ai.prune_run_logs(INTEGER) IS
    'Deletes ai.run_steps older than p_keep_days (default 90). ai.runs is deliberately '
    'NOT pruned -- proposals reference it, and run provenance is what makes a months-old '
    '"why did it propose that?" answerable.';

REVOKE ALL ON FUNCTION ai.prune_run_logs(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ai.prune_run_logs(INTEGER) TO ai_worker;

-- ------------------------------------------------------------------------------------
-- SECTION 5 — SCHEDULE (pg_cron), GUARDED
-- ------------------------------------------------------------------------------------
-- Guarded rather than assumed, exactly as 012_appointment_lifecycle.sql SECTION 9 does
-- it: pg_cron is available on Supabase but must be enabled, and a migration that
-- hard-fails on a missing extension is a migration nobody can run. If it is absent,
-- everything above still installs and this block reports the four commands to run.
--
-- Schedules, and why each time:
--   20:10 UTC daily  = 01:40 IST -- lifecycle recompute, inside the salon dead zone.
--                      Not 00:00 UTC (05:30 IST), when early salons are already billing.
--   :17 hourly       -- proposal expiry. Hourly because proposal_ttl_hours defaults to
--                      72 and an owner opening a just-expired proposal should see
--                      EXPIRED, not a stale actionable card. :17 to avoid the
--                      top-of-hour crowd.
--   03:40 UTC Sunday -- log pruning. Weekly is enough for a 90-day window.
--   05:00 UTC Monday = 10:30 IST Monday -- runway alarm, during working hours so
--                      whoever reads the warning can act on it that day.
--
-- pg_cron QUEUES overlapping runs rather than skipping them, so all four are fast and
-- safe to run twice.
-- NOTE the $sched$ tag on this block rather than $$: the RAISE NOTICE strings below
-- contain literal $$ (they print the exact cron.schedule commands a human should run),
-- and PostgreSQL does not parse string literals inside a dollar-quoted body -- it just
-- scans for the closing tag. With DO $$ the first $$ inside a notice would terminate the
-- block early, which fails as "syntax error at or near SELECT". Measured, not guessed:
-- that is precisely how this file failed on its first apply.
DO $sched$
DECLARE
    v_has_cron BOOLEAN;
BEGIN
    SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') INTO v_has_cron;

    IF NOT v_has_cron THEN
        RAISE NOTICE '---------------------------------------------------------------';
        RAISE NOTICE 'pg_cron is not enabled, so ai_11''s four jobs have no scheduler.';
        RAISE NOTICE 'All four FUNCTIONS are installed and callable; only the schedule';
        RAISE NOTICE 'is missing. Enable pg_cron (Dashboard > Database > Extensions),';
        RAISE NOTICE 'then run:';
        RAISE NOTICE '  SELECT cron.schedule(''ai-lifecycle-recompute'', ''10 20 * * *'',';
        RAISE NOTICE '                       $$SELECT ai.recompute_customer_lifecycle()$$);';
        RAISE NOTICE '  SELECT cron.schedule(''ai-expire-proposals'', ''17 * * * *'',';
        RAISE NOTICE '                       $$SELECT ai.expire_stale_proposals()$$);';
        RAISE NOTICE '  SELECT cron.schedule(''ai-prune-run-steps'', ''40 3 * * 0'',';
        RAISE NOTICE '                       $$SELECT ai.prune_run_logs(90)$$);';
        RAISE NOTICE '  SELECT cron.schedule(''ai-festival-runway'', ''0 5 * * 1'',';
        RAISE NOTICE '                       $$SELECT ai.check_festival_runway()$$);';
        RAISE NOTICE '---------------------------------------------------------------';
        RAISE NOTICE 'REMINDER: pg_cron must NEVER schedule the offer pipeline itself.';
        RAISE NOTICE 'That needs an LLM and the WhatsApp bridge; pg_net is not installed';
        RAISE NOTICE 'and Cloud Scheduler + OIDC owns that path (doc 08 §1, track D3).';
        RAISE NOTICE '---------------------------------------------------------------';
        RETURN;
    END IF;

    -- Unschedule first: cron.schedule() on an existing name updates in place on newer
    -- pg_cron but errors on older ones, and this file must stay re-runnable.
    BEGIN PERFORM cron.unschedule('ai-lifecycle-recompute'); EXCEPTION WHEN OTHERS THEN NULL; END;
    BEGIN PERFORM cron.unschedule('ai-expire-proposals');    EXCEPTION WHEN OTHERS THEN NULL; END;
    BEGIN PERFORM cron.unschedule('ai-prune-run-steps');     EXCEPTION WHEN OTHERS THEN NULL; END;
    BEGIN PERFORM cron.unschedule('ai-festival-runway');     EXCEPTION WHEN OTHERS THEN NULL; END;

    PERFORM cron.schedule('ai-lifecycle-recompute', '10 20 * * *',
        $job$SELECT ai.recompute_customer_lifecycle()$job$);
    PERFORM cron.schedule('ai-expire-proposals', '17 * * * *',
        $job$SELECT ai.expire_stale_proposals()$job$);
    PERFORM cron.schedule('ai-prune-run-steps', '40 3 * * 0',
        $job$SELECT ai.prune_run_logs(90)$job$);
    PERFORM cron.schedule('ai-festival-runway', '0 5 * * 1',
        $job$SELECT ai.check_festival_runway()$job$);

    RAISE NOTICE 'Scheduled 4 ai jobs: lifecycle 01:40 IST daily, expiry hourly, '
                 'prune Sun 09:10 IST, runway Mon 10:30 IST.';
END $sched$;

-- ------------------------------------------------------------------------------------
-- VERIFICATION
-- ------------------------------------------------------------------------------------
-- 1) All four functions exist, are SECURITY DEFINER, and pin search_path -- expect 4
--    rows, all prosecdef = true:
--      SELECT proname, prosecdef, proconfig FROM pg_proc
--       WHERE pronamespace = 'ai'::regnamespace
--         AND proname IN ('recompute_customer_lifecycle','expire_stale_proposals',
--                         'check_festival_runway','prune_run_logs');
--
-- 2) None is callable by anyone but ai_worker -- expect 0 rows:
--      SELECT routine_name, grantee FROM information_schema.role_routine_grants
--       WHERE routine_schema = 'ai' AND grantee IN ('PUBLIC','anon','authenticated')
--         AND routine_name IN ('recompute_customer_lifecycle','expire_stale_proposals',
--                              'check_festival_runway','prune_run_logs');
--
-- 3) The runway alarm reports healthy against the seeded calendar (which runs to
--    2028-03-27) -- expect 0:
--      SELECT ai.check_festival_runway();
--
-- 4) The lifecycle recompute runs and is idempotent -- run twice, compare:
--      SELECT ai.recompute_customer_lifecycle();
--      SELECT lifecycle_state, count(*) FROM ai.customer_lifecycle GROUP BY 1 ORDER BY 1;
--      SELECT ai.recompute_customer_lifecycle();   -- same distribution, updated computed_at
--
-- 5) If pg_cron IS enabled, the four jobs are registered:
--      SELECT jobname, schedule, active FROM cron.job WHERE jobname LIKE 'ai-%';
-- ====================================================================================
