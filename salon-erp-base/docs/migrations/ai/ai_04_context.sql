-- ====================================================================================
-- MIGRATION ai_04 — CONTEXT: customer_lifecycle, customer_features, salon_briefing
-- ====================================================================================
-- Reference: docs/architecture/opportunities/03-churned.md §2 (lifecycle states,
--            derived from invoices never from customers.last_visit_date -- D-028),
--            docs/architecture/opportunities/05-regular-due.md §3 (per-service
--            lifecycle states, interval_basis vocabulary),
--            docs/architecture/DECISIONS.md D-034/D-035/D-036 (churn_min_visits,
--            DEAD promotion, INSUFFICIENT_RECENT_ACTIVITY),
--            plans/workflow/regular_offer_planning/IMPLEMENTATION_PLAN.md §5.3 (the
--            source shape this file adapts -- reused for column names, corrected for
--            per-service scoping and the D-050 audience/D-028 recency fixes),
--            IMPLEMENTATION_PLAN.md (this dir) §4 track S row S4.
--
-- LIFECYCLE IS PER (customer, service), NOT PER CUSTOMER -- THE CORRECTION THAT MATTERS
-- MOST (05-regular-due.md §3)
-- ------------------------------------------------------------------------------------
-- "A woman with a 5-week haircut cycle and a 10-week colour cycle is two rhythms in
-- one person. A per-customer median describes neither." So ai.customer_lifecycle is
-- keyed (branch_id, customer_id, catalog_item_id), not (branch_id, customer_id). The
-- older plan's single-row-per-customer shape is deliberately NOT reused here --
-- doc 05's per-service correction supersedes it, and this file follows doc 05 rather
-- than re-deriving a design the newer document already overrode (per this session's
-- own instructions: "where the two disagree on structure, [the new] file wins").
--
-- customer_lifecycle IS SHARED STATE, NOT regular_due's PRIVATE TABLE
-- ------------------------------------------------------------------------------------
-- churned and festival both read it (03-churned.md §2, 05-regular-due.md §2). It lives
-- in ai_04 (this file) rather than being scoped under a regular_due-specific migration,
-- because three consumers already exist before a single finder is written.
--
-- customer_features REMAINS PER CUSTOMER (NOT PER SERVICE) -- it holds facts that are
-- properties of the PERSON (phone, name, consent, habituation, birthday window), which
-- do not vary by service. Per-service facts (current_gap, interval_basis, NET) belong
-- to regular_due's own runtime computation in shrinkage.py/uplift.py, not to a
-- pre-materialised table -- they are recomputed fresh every run from customer_lifecycle
-- and gaps.py, not cached here, because "compressed visits land across ~target_gap,
-- not this week" (D-019) makes a stale per-service cache actively misleading.
--
-- salon_briefing IS ONE ROW PER BRANCH, THE MODEL-FACING COMPILED CONTEXT
-- ------------------------------------------------------------------------------------
-- Recomputed, never appended to (plans/.../IMPLEMENTATION_PLAN.md §6.1: "memory is
-- COMPILED, not ACCUMULATED... prompt size is a function of the number of cohorts and
-- menu entries, not of how long the salon has been a customer").
--
-- HOW TO RUN: whole file, one execution. Idempotent throughout.
-- ====================================================================================

-- ------------------------------------------------------------------------------------
-- SECTION 1 — ai.customer_lifecycle
-- ------------------------------------------------------------------------------------
-- Recomputed nightly by pure SQL (03-churned.md §4: "ai.customer_lifecycle, recomputed
-- nightly by pure SQL, already decided"). One row per (branch, customer, service) that
-- has ever had a COMPLETED invoice -- a customer with two services they visit for has
-- two rows here, independently stateful.

CREATE TABLE IF NOT EXISTS ai.customer_lifecycle (
    branch_id           UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    customer_id         UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
    catalog_item_id      UUID NOT NULL REFERENCES public.catalog_items(id) ON DELETE CASCADE,
    org_id               UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,

    -- 05-regular-due.md §3's routing gate, superset to cover churned's whole-customer
    -- states too (a customer with zero visits to a given service can still carry
    -- NEW/LAPSED/DORMANT/DEAD at the whole-person level via the aggregate view below).
    lifecycle_state      TEXT NOT NULL
        CHECK (lifecycle_state IN ('NEW','ACTIVE','DUE','OVERDUE','AT_RISK','LAPSED','DORMANT','DEAD')),

    days_since_last_visit  INTEGER,
    current_gap_days       NUMERIC(6,2),        -- shrunk median gap, L2's output
    -- Honesty label matching get_recall_context's vocabulary (05-regular-due.md §4 L2):
    -- which level of the shrinkage cascade actually backed this estimate.
    interval_basis         TEXT
        CHECK (interval_basis IS NULL OR interval_basis IN
            ('CUSTOMER_MEDIAN','SINGLE_GAP','BRANCH','SEGMENT','PLATFORM','CADENCE_SEED','NO_HISTORY')),
    visit_count            INTEGER NOT NULL DEFAULT 0,

    -- D-034/D-035: churned's own counters, whole-customer not per-service (a win-back
    -- attempt addresses the relationship, not one service) -- stored redundantly on
    -- every service row for this customer rather than a separate whole-customer table,
    -- because every read site already joins through (branch_id, customer_id) and a
    -- second table would just be a second join for the same key prefix. The nightly
    -- recompute keeps all of a customer's rows in sync.
    winback_attempts       SMALLINT NOT NULL DEFAULT 0,

    computed_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (branch_id, customer_id, catalog_item_id)
);

COMMENT ON TABLE ai.customer_lifecycle IS
    'Per (branch, customer, service) -- "a woman with a 5-week haircut cycle and a '
    '10-week colour cycle is two rhythms in one person" (05-regular-due.md §3). SHARED '
    'across churned, festival, and regular_due -- recomputed nightly, never written by '
    'a finder. Derived from invoices, never from customers.last_visit_date (D-028).';

ALTER TABLE ai.customer_lifecycle ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.customer_lifecycle TO ai_worker;
DROP POLICY IF EXISTS "customer_lifecycle_worker_all" ON ai.customer_lifecycle;
CREATE POLICY "customer_lifecycle_worker_all" ON ai.customer_lifecycle
    FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.customer_lifecycle TO authenticated;
DROP POLICY IF EXISTS "customer_lifecycle_owner_read" ON ai.customer_lifecycle;
CREATE POLICY "customer_lifecycle_owner_read" ON ai.customer_lifecycle
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

CREATE INDEX IF NOT EXISTS idx_ai_customer_lifecycle_state
    ON ai.customer_lifecycle (branch_id, lifecycle_state);
CREATE INDEX IF NOT EXISTS idx_ai_customer_lifecycle_customer
    ON ai.customer_lifecycle (customer_id);

-- ------------------------------------------------------------------------------------
-- SECTION 2 — ai.customer_features
-- ------------------------------------------------------------------------------------
-- One row per (branch, customer). Properties of the PERSON, not of a service:
-- contact eligibility, consent, habituation, birthday proximity. Populated by S1's
-- materialize-context stage every run (interactive or scheduled), scoped to the
-- customers a given run actually needs -- not a whole-org nightly job, because a run
-- only ever looks at one branch's candidate set.

CREATE TABLE IF NOT EXISTS ai.customer_features (
    branch_id             UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    customer_id           UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
    org_id                UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,

    phone_normalized       TEXT,                 -- bare 10 digits; NULL if not normalizable
    display_name           TEXT,
    visit_count             INTEGER NOT NULL DEFAULT 0,
    lifetime_spend          NUMERIC(12,2) NOT NULL DEFAULT 0,
    customer_aov             NUMERIC(10,2),
    -- DERIVED from invoices (D-028), NEVER customers.last_visit_date -- that column is
    -- a cache written only by upsert_walkin_customer when p_stamp_visit = TRUE
    -- (018:185-188), and any invoice path bypassing that RPC leaves it stale.
    last_visit_date          DATE,
    days_since_last_visit    INTEGER,

    accepts_marketing        BOOLEAN NOT NULL DEFAULT TRUE,
    has_future_booking        BOOLEAN NOT NULL DEFAULT FALSE,
    birthday_within_30d        BOOLEAN NOT NULL DEFAULT FALSE,

    -- Habituation flag (doc 08 §5): sends_last_90d and visits_without_preceding_send
    -- together decide is_habituated, which S2 routes to "needs your call" rather than
    -- excluding outright.
    sends_last_90d             INTEGER NOT NULL DEFAULT 0,
    visits_without_preceding_send INTEGER NOT NULL DEFAULT 0,
    is_habituated               BOOLEAN NOT NULL DEFAULT FALSE,

    -- D-050's audience-scope attribution (app/data/audience.py's BranchAttribution),
    -- cached here per run so S2's audience filter and this table's other consumers
    -- agree on the same computed value within one run rather than re-deriving it
    -- per-stage.
    attributed_branch_id        UUID REFERENCES public.branches(id) ON DELETE SET NULL,

    computed_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (branch_id, customer_id)
);

COMMENT ON TABLE ai.customer_features IS
    'Per (branch, customer) -- properties of the PERSON (consent, habituation, '
    'attribution), not of a service. last_visit_date is DERIVED from invoices, never '
    'customers.last_visit_date (D-028 -- that column is a stale cache).';

ALTER TABLE ai.customer_features ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.customer_features TO ai_worker;
DROP POLICY IF EXISTS "customer_features_worker_all" ON ai.customer_features;
CREATE POLICY "customer_features_worker_all" ON ai.customer_features
    FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.customer_features TO authenticated;
DROP POLICY IF EXISTS "customer_features_owner_read" ON ai.customer_features;
CREATE POLICY "customer_features_owner_read" ON ai.customer_features
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

CREATE INDEX IF NOT EXISTS idx_ai_customer_features_habituated
    ON ai.customer_features (branch_id) WHERE is_habituated;

-- ------------------------------------------------------------------------------------
-- SECTION 3 — ai.salon_briefing
-- ------------------------------------------------------------------------------------
-- One row per branch, upserted every run (never appended to). The compiled,
-- model-facing snapshot: gate inputs (occupancy, capacity) plus the numbers S4's
-- prompt block 3 reads. weather_signal is ALWAYS NULL in Phase 1 (§3.2 of the older
-- plan: "Does not exist. No integration, no column... do not add an API") -- the
-- column exists so a future session has somewhere to put it without a migration, not
-- because anything populates it today.

CREATE TABLE IF NOT EXISTS ai.salon_briefing (
    branch_id                UUID PRIMARY KEY REFERENCES public.branches(id) ON DELETE CASCADE,
    org_id                    UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    computed_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    timezone                    TEXT NOT NULL,

    -- Gate inputs -- first-class columns because deterministic SQL (S0/S3, doc 08 §3)
    -- reads them directly, not through the JSONB payload below.
    occupancy_next_3d_pct        NUMERIC(5,2),
    capacity_next_3d_slots        INTEGER,
    booked_next_3d_slots          INTEGER,
    aov                            NUMERIC(10,2),
    median_ticket                  NUMERIC(10,2),
    avg_dwell_minutes                NUMERIC(10,2),
    revenue_velocity                  NUMERIC(10,2),   -- aov / avg_dwell_minutes
    branch_median_gap_days             NUMERIC(6,2),
    revenue_last_30d                    NUMERIC(12,2),
    revenue_prev_30d                      NUMERIC(12,2),
    active_customer_count                  INTEGER,
    -- Proxy for salon age: MIN(invoices.created_at) for the branch. NOT organizations.
    -- created_at (that is the Hivance signup date, not when the salon started trading).
    trading_history_days                    INTEGER,
    data_maturity                             TEXT NOT NULL DEFAULT 'NONE'
        CHECK (data_maturity IN ('NONE','BASIC','ADVANCED')),
    message_wallet_balance                     INTEGER,

    -- The model-facing prose-ish payload (doc 05-master-agent prompt block 3 / the
    -- older plan's §6.2). JSONB rather than more first-class columns because its shape
    -- is a prompt-construction concern (labelled bands, not raw floats -- doc 08 §6:
    -- "the payload is prose with labelled bands, never raw floats"), which belongs to
    -- app/opportunities/copy.py and prompts.py, not to this table's DDL.
    payload                                      JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- ALWAYS NULL in Phase 1 -- do not populate. No weather integration exists or
    -- should be added; see plans/.../IMPLEMENTATION_PLAN.md §3.2.
    weather_signal                                JSONB,

    CONSTRAINT salon_briefing_payload_is_object CHECK (jsonb_typeof(payload) = 'object')
);

COMMENT ON TABLE ai.salon_briefing IS
    'One row per branch, upserted every run -- never appended to (memory is COMPILED, '
    'not ACCUMULATED). weather_signal is ALWAYS NULL in Phase 1; do not populate it.';

ALTER TABLE ai.salon_briefing ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.salon_briefing TO ai_worker;
DROP POLICY IF EXISTS "salon_briefing_worker_all" ON ai.salon_briefing;
CREATE POLICY "salon_briefing_worker_all" ON ai.salon_briefing
    FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.salon_briefing TO authenticated;
DROP POLICY IF EXISTS "salon_briefing_owner_read" ON ai.salon_briefing;
CREATE POLICY "salon_briefing_owner_read" ON ai.salon_briefing
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- ------------------------------------------------------------------------------------
-- VERIFICATION
-- ------------------------------------------------------------------------------------
-- 1) RLS + policy count on all three tables:
--      SELECT relname, relrowsecurity FROM pg_class
--       WHERE relnamespace='ai'::regnamespace
--         AND relname IN ('customer_lifecycle','customer_features','salon_briefing');
--      SELECT tablename, count(*) FROM pg_policies WHERE schemaname='ai'
--       AND tablename IN ('customer_lifecycle','customer_features','salon_briefing')
--       GROUP BY tablename;  -- expect 2 each
--
-- 2) An invalid lifecycle_state is rejected:
--      INSERT INTO ai.customer_lifecycle (branch_id, customer_id, catalog_item_id, org_id, lifecycle_state)
--      VALUES ('<b>','<c>','<i>','<o>','BOGUS');
--      -- EXPECTED: violates check constraint "customer_lifecycle_lifecycle_state_check"
--
-- 3) salon_briefing.payload must be a JSON object, not an array or scalar:
--      INSERT INTO ai.salon_briefing (branch_id, org_id, timezone, payload)
--      VALUES ('<b>','<o>','Asia/Kolkata', '[]'::jsonb);
--      -- EXPECTED: violates check constraint "salon_briefing_payload_is_object"
-- ====================================================================================
