-- ====================================================================================
-- MIGRATION ai_03 — DERIVED CAPABILITIES: salon_capabilities, item_attributes,
--                    branch_ai_state
-- ====================================================================================
-- Reference: docs/architecture/09-data-contracts.md §9 (the capability strings a menu
--            query tests against: HAS_ADDON_CANDIDATE, HAS_MULTI_CATEGORY_CATALOG,
--            HAS_TIERED_CATALOG, HAS_APPOINTMENTS, HAS_RETAIL, HAS_LOYALTY, ...),
--            08-opportunity-finder.md §3 (regularity_index), §6 (the menu query reads
--            branch_ai_state.maturity_stage and branch.pricing_tier),
--            IMPLEMENTATION_PLAN.md §4 track S row S3,
--            opportunities/README.md §2 (Finder.requires_maturity).
--
-- WHY THIS IS A SEPARATE FILE FROM ai_02's RULEBOOK
-- ------------------------------------------------------------------------------------
-- ai.salon_rulebook (ai_02) is OWNER-AUTHORED POLICY -- the model, and the nightly
-- recompute, can never write it (doc 03 §4: "the model may write T3, the model may
-- never write T4"). Everything in THIS file is MEASURED, nightly, by pure SQL, and an
-- owner never edits it directly -- doc 09 §10's "NOT owner-editable" table is explicit
-- that an owner-editable maturity_stage/pricing_tier/regularity_index would be a
-- self-granted permission. Putting measured facts and owner policy in the same table
-- would make "can the owner write this column" a per-column question instead of a
-- per-table one, and per-column exceptions are exactly the kind of rule that erodes
-- silently under later edits.
--
-- THREE TABLES, EACH ANSWERING A DIFFERENT "CAN THIS SALON DO X" QUESTION
-- ------------------------------------------------------------------------------------
--   branch_ai_state    — one row per branch. The three measured numbers that gate
--                         everything else: maturity_stage (S0's STAGE_0_MANUAL_ONLY
--                         gate and every finder's requires_maturity check),
--                         pricing_tier (D-054's tier_viability gate), regularity_index
--                         (the salon-adaptivity coefficient, doc 08 §3 and every
--                         finder-specific doc's "measured, not judged" section).
--   salon_capabilities — one row per branch, a TEXT[] of derived HAS_* flags. Doc 09
--                         §9: "All 7 Stage-1 offers run on derived capabilities alone
--                         ... The engine works before the owner answers anything."
--   item_attributes    — one row per catalog_item, the per-item facts a capability
--                         flag aggregates from (e.g. HAS_ADDON_CANDIDATE is TRUE iff at
--                         least one item_attributes row for the branch has
--                         is_addon_eligible). Kept as its own table rather than
--                         computing capabilities from catalog_items directly in one
--                         giant query, because several capabilities need a durable
--                         per-item classification (is_addon_eligible, price_tier_rank)
--                         that isn't derivable from catalog_items' own columns alone.
--
-- ALL THREE ARE MEASURED, NEVER OWNER-WRITTEN. A human never PUTs to these tables; they
-- are refreshed only by the nightly recompute (ai_11's cron job invoking
-- app/opportunities' lifecycle/capability stage) and, for capabilities and
-- item_attributes, additionally on demand the first time a branch's engine run needs
-- them and finds no row yet (cold start).
--
-- HOW TO RUN: whole file, one execution. Idempotent throughout.
-- ====================================================================================

-- ------------------------------------------------------------------------------------
-- SECTION 1 — ai.branch_ai_state
-- ------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ai.branch_ai_state (
    branch_id   UUID PRIMARY KEY REFERENCES public.branches(id) ON DELETE CASCADE,
    org_id      UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,

    -- S0's STAGE_0_MANUAL_ONLY gate (doc 08 §3): "maturity_stage = 0" halts every run.
    -- Every finder declares requires_maturity = 1 today (opportunities/README.md §1
    -- table), so a freshly onboarded branch starts at 0 and must earn its way to 1 --
    -- "a 30-customer salon doesn't need an offer engine; it needs the recall call
    -- list... and it accumulates the data that unlocks Stage 1" (doc 08 §3).
    maturity_stage      SMALLINT NOT NULL DEFAULT 0 CHECK (maturity_stage BETWEEN 0 AND 3),

    -- D-054's tier gate: `tier_viability ->> branch.pricing_tier <> 'UNVIABLE'`.
    -- Inferred from AOV; NULL until the nightly recompute has enough data to infer it,
    -- which S0 must treat the same as "not yet promotable past Stage 0" rather than
    -- defaulting to a guessed tier.
    pricing_tier        TEXT CHECK (pricing_tier IS NULL OR pricing_tier IN ('BUDGET','MID','LUXURY')),

    -- doc 08 §3 / every finder doc's "measured, not judged" section:
    -- regularity_index(branch) = median over customers of (IQR(own gaps) / median(own gaps)).
    -- Low -> clockwork clientele, select more / filter less. High -> drifters, filter
    -- harder. NULL until enough gap observations exist anywhere for the branch.
    regularity_index    NUMERIC(6,4),

    -- doc 08 §3: "If dow_index_ready = FALSE (under 8 weeks of data), skip the
    -- occupancy gate entirely and force MARGIN_PROTECT." Under 8 weeks, a day-of-week
    -- occupancy index is noise, not signal, and treating it as signal would let a
    -- Monday with two bookings read as "always empty on Mondays."
    dow_index_ready      BOOLEAN NOT NULL DEFAULT FALSE,

    computed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE ai.branch_ai_state IS
    'Measured, never owner-written (doc 09 §10: an owner-editable maturity stage is a '
    'self-granted permission). Refreshed by the nightly recompute. maturity_stage=0 is '
    'S0''s hard STAGE_0_MANUAL_ONLY gate -- see docs/architecture/08-opportunity-finder.md §3.';

ALTER TABLE ai.branch_ai_state ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.branch_ai_state TO ai_worker;
DROP POLICY IF EXISTS "branch_ai_state_worker_all" ON ai.branch_ai_state;
CREATE POLICY "branch_ai_state_worker_all" ON ai.branch_ai_state
    FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.branch_ai_state TO authenticated;
DROP POLICY IF EXISTS "branch_ai_state_owner_read" ON ai.branch_ai_state;
CREATE POLICY "branch_ai_state_owner_read" ON ai.branch_ai_state
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- ------------------------------------------------------------------------------------
-- SECTION 2 — ai.salon_capabilities
-- ------------------------------------------------------------------------------------
-- One row per branch. `capabilities` is the TEXT[] the menu-construction query (doc 08
-- §6) tests with `requires_salon_capabilities <@ branch_capabilities`. Doc 09 §9 names
-- the Stage-1 derived set explicitly (HAS_ADDON_CANDIDATE, HAS_MULTI_CATEGORY_CATALOG,
-- HAS_TIERED_CATALOG, HAS_APPOINTMENTS) and the never-true-in-Phase-1 set
-- (HAS_RETAIL, HAS_NPS, HAS_LOYALTY, HAS_PREPAID, HAS_GIFT_CARDS,
-- HAS_REFERRAL_TRACKING, HAS_SUBSCRIPTION, HAS_STAFF_ROSTER) -- this table can hold any
-- of those strings, but the SQL that populates it (app/opportunities' capability
-- recompute, not this migration) simply never inserts the never-true ones, because the
-- underlying data they'd test for does not exist in migrations 001-024. A capability
-- absent from the array reads as FALSE to `<@`, so there is no need for an explicit
-- FALSE row -- absence IS the false value.
--
-- Deliberately NOT a bitmask or a fixed set of boolean columns: the whole point (per
-- doc 09 §9's framing) is that the menu query needs no special case as new
-- capabilities are added later -- a new HAS_* string is a data change, not a migration.

CREATE TABLE IF NOT EXISTS ai.salon_capabilities (
    branch_id     UUID PRIMARY KEY REFERENCES public.branches(id) ON DELETE CASCADE,
    org_id        UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    capabilities  TEXT[] NOT NULL DEFAULT '{}',
    computed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE ai.salon_capabilities IS
    'Derived HAS_* flags the S4 menu query tests via requires_salon_capabilities <@ '
    'capabilities. Absence of a flag IS false -- never store an explicit FALSE row. '
    'See docs/architecture/09-data-contracts.md §9 "Phase 1 live menu".';

ALTER TABLE ai.salon_capabilities ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.salon_capabilities TO ai_worker;
DROP POLICY IF EXISTS "salon_capabilities_worker_all" ON ai.salon_capabilities;
CREATE POLICY "salon_capabilities_worker_all" ON ai.salon_capabilities
    FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.salon_capabilities TO authenticated;
DROP POLICY IF EXISTS "salon_capabilities_owner_read" ON ai.salon_capabilities;
CREATE POLICY "salon_capabilities_owner_read" ON ai.salon_capabilities
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- ------------------------------------------------------------------------------------
-- SECTION 3 — ai.item_attributes
-- ------------------------------------------------------------------------------------
-- One row per catalog_item. The per-item facts salon_capabilities' recompute
-- aggregates from -- e.g. HAS_ADDON_CANDIDATE is TRUE for a branch iff at least one of
-- its item_attributes rows has is_addon_eligible = TRUE. Separate from
-- ai.service_cadence (ai_02): cadence classifies a service's TIMING (how often someone
-- returns for it); this classifies its ROLE in an offer (can it be a free add-on, is
-- it priced low enough to be a threshold-bundle filler). Two different questions about
-- the same row, so two tables rather than one growing an unrelated second purpose.

CREATE TABLE IF NOT EXISTS ai.item_attributes (
    catalog_item_id     UUID PRIMARY KEY REFERENCES public.catalog_items(id) ON DELETE CASCADE,
    org_id              UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id           UUID REFERENCES public.branches(id) ON DELETE CASCADE,  -- NULL = org-wide item, mirrors catalog_items.branch_id
    -- Short/cheap enough to give away free alongside a paid primary service (doc 08 §6
    -- "HAS_ADDON_CANDIDATE") -- e.g. a 5-minute head massage, not a full keratin.
    is_addon_eligible    BOOLEAN NOT NULL DEFAULT FALSE,
    -- Feeds HAS_TIERED_CATALOG: at least 3 price points spanning a meaningful range,
    -- which is what makes UPGRADE_DIFFERENTIAL ("upgrade to the ₹200-more version")
    -- coherent rather than arbitrary.
    price_tier_rank      SMALLINT,
    computed_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE ai.item_attributes IS
    'Per-catalog_item facts (addon eligibility, price tier rank) that '
    'ai.salon_capabilities'' recompute aggregates into branch-level HAS_* flags. '
    'Distinct from ai.service_cadence, which classifies TIMING not OFFER ROLE.';

ALTER TABLE ai.item_attributes ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.item_attributes TO ai_worker;
DROP POLICY IF EXISTS "item_attributes_worker_all" ON ai.item_attributes;
CREATE POLICY "item_attributes_worker_all" ON ai.item_attributes
    FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.item_attributes TO authenticated;
DROP POLICY IF EXISTS "item_attributes_owner_read" ON ai.item_attributes;
CREATE POLICY "item_attributes_owner_read" ON ai.item_attributes
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

CREATE INDEX IF NOT EXISTS idx_ai_item_attributes_branch ON ai.item_attributes (branch_id);

-- ------------------------------------------------------------------------------------
-- VERIFICATION
-- ------------------------------------------------------------------------------------
-- 1) RLS + policy presence on all three tables:
--      SELECT relname, relrowsecurity FROM pg_class
--       WHERE relnamespace = 'ai'::regnamespace
--         AND relname IN ('branch_ai_state','salon_capabilities','item_attributes');
--      SELECT tablename, count(*) FROM pg_policies WHERE schemaname='ai'
--       AND tablename IN ('branch_ai_state','salon_capabilities','item_attributes')
--       GROUP BY tablename;   -- expect 2 each
--
-- 2) maturity_stage defaults to 0 (Stage-0 halt) on a fresh row:
--      INSERT INTO ai.branch_ai_state (branch_id, org_id) VALUES ('<a branch>','<its org>');
--      SELECT maturity_stage FROM ai.branch_ai_state WHERE branch_id = '<a branch>';
--      -- EXPECTED: 0
--
-- 3) an out-of-range maturity_stage is rejected:
--      UPDATE ai.branch_ai_state SET maturity_stage = 9 WHERE branch_id = '<a branch>';
--      -- EXPECTED: violates check constraint "branch_ai_state_maturity_stage_check"
-- ====================================================================================
