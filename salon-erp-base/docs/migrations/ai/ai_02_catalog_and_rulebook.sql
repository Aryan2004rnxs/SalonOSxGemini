-- ====================================================================================
-- MIGRATION ai_02 — THE OFFER CATALOG, THE PER-SALON RULEBOOK, AND SERVICE CADENCE
-- ====================================================================================
-- Reference: docs/architecture/09-data-contracts.md §9 (offer_catalog, full spec),
--            §10 (salon_rulebook, full spec, split by when it is asked),
--            docs/architecture/DECISIONS.md D-050 (audience_scope), D-053 (festival
--            sensitivity fields live in ai_07, not here), D-054 (brand/tier gates),
--            D-055 (wallet-dependent codes ship disabled),
--            docs/architecture/opportunities/05-regular-due.md §4 L2 (service_cadence).
--
-- THREE TABLES, THREE DIFFERENT AUTHORS
-- ------------------------------------------------------------------------------------
--   offer_catalog    — GLOBAL. 24 rows, one per mechanism, for the whole platform.
--                       Author: us. Changes: never, in practice. Holds PHYSICS -- "a
--                       percentage discount erodes price perception" is true in Pune
--                       and in Nashik. Seeded by ai_09, not here (this file is
--                       structure only, per the plan's file split).
--   salon_rulebook   — PER BRANCH. Author: the owner, through a settings screen; the
--                       model can never write it (doc 03 §4: "the model may write T3,
--                       the model may never write T4"). Holds POLICY -- "this salon
--                       will not use them."
--   service_cadence  — GLOBAL, per catalog item classification (cadence_class,
--                       margin_band). Author: one LLM classification per new catalog
--                       item, validated monthly by SQL, confirmed by the owner (D-020 --
--                       this REPLACES an earlier embeddings+HDBSCAN design that solved a
--                       clustering problem this schema doesn't have, since
--                       invoice_line_items.catalog_item_id is already a normalising FK).
--
-- WHY offer_catalog IS GLOBAL, NOT PER-BRANCH (D-053 in the doc's numbering scheme;
-- this file's docstring calls it D-053 sub-decision, cross-referenced in DECISIONS.md
-- as D-053 for the catalog table) -- the alternative is 24 rows x 1500 branches =
-- 36,000 rows and no way to fix a mistake once: discovering MYSTERY_OFFER damages
-- luxury brands would mean 1500 UPDATEs. Per-salon BEHAVIOUR comes from the JOIN
-- against salon_rulebook (4 business_goal x 3 brand_posture x 3 pricing_tier x
-- 3 context_mode = 108 behaviours from 24 global rows), never from forked data.
--
-- THERE IS NO DISCOUNT VALUE ANYWHERE IN offer_catalog, AND THAT IS THE POINT. The
-- catalog says WHETHER a mechanism cuts price and WHETHER doing so damages the brand.
-- The NUMBER is computed per customer per run by four independent constraints (the
-- rulebook ceiling, the margin veto, depth non-escalation, NET > 0) with the MINIMUM
-- winning -- see doc 09 §9. That arithmetic lives in app/opportunities/takestep.py, not
-- in this schema.
--
-- HOW TO RUN: whole file, one execution. Idempotent: every table is IF NOT EXISTS,
-- every constraint and policy is dropped-then-recreated, every function is OR REPLACE.
-- ====================================================================================

-- ------------------------------------------------------------------------------------
-- SECTION 1 — ai.offer_catalog
-- ------------------------------------------------------------------------------------
-- Global. No org_id, no branch_id -- one row per mechanism for the whole platform.
-- Column set and all 24 rows are specified in doc 09 §9; the 24 rows are inserted by
-- ai_09_seed_offer_catalog.sql, not here (S9 depends on this file's DDL).

CREATE TABLE IF NOT EXISTS ai.offer_catalog (
    code                        TEXT PRIMARY KEY,
    display_name                TEXT        NOT NULL,
    -- Diversity key for S6 (doc 08 §8): the last mechanism_class sent to a customer is
    -- forbidden for their next send, so habituation on one mechanism doesn't repeat.
    mechanism_class              TEXT        NOT NULL,
    requires_salon_capabilities  TEXT[]      NOT NULL DEFAULT '{}',
    requires_customer_traits     TEXT[]      NOT NULL DEFAULT '{}',
    forbidden_customer_traits    TEXT[]      NOT NULL DEFAULT '{}',
    min_data_maturity            SMALLINT    NOT NULL DEFAULT 1,
    margin_risk                  TEXT        NOT NULL
        CHECK (margin_risk IN ('MINIMAL','VERY_LOW','LOW','MEDIUM','HIGH')),
    brand_risk                   TEXT        NOT NULL
        CHECK (brand_risk IN ('VERY_LOW','LOW','MEDIUM','HIGH')),
    erodes_price_perception      BOOLEAN     NOT NULL,
    requires_price_cut           BOOLEAN     NOT NULL,
    -- {"BUDGET": "HIGH"|"MEDIUM"|"LOW"|"UNVIABLE", "MID": ..., "LUXURY": ...} -- D-054's
    -- tier gate reads this via `tier_viability ->> branch.pricing_tier <> 'UNVIABLE'`.
    tier_viability                JSONB       NOT NULL,
    -- 'birthday' | 'churned' | NULL. NULL = regular_due (and any future finder) may use
    -- it. A non-NULL value means this code is reserved to that workflow's own catalog
    -- entry point and must not appear in another finder's S4 menu.
    owned_by_workflow             TEXT
        CHECK (owned_by_workflow IS NULL OR owned_by_workflow IN ('birthday','churned')),
    -- Which APPROVED WhatsApp template expresses this mechanism's copy. Not a FK to a
    -- table -- templates are Meta-approved artefacts tracked in
    -- WHATSAPP_MESSAGE_DESIGN.md, not database rows.
    template_code                 TEXT        NOT NULL,
    is_enabled_globally           BOOLEAN     NOT NULL DEFAULT TRUE,
    -- Required (enforced below) when is_enabled_globally = FALSE, so a future session
    -- can tell "deliberately off" from "forgotten" (doc 09 §9 "Phase 1 live menu").
    disabled_reason               TEXT,
    created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT offer_catalog_disabled_reason_required
        CHECK (is_enabled_globally OR disabled_reason IS NOT NULL)
);

COMMENT ON TABLE ai.offer_catalog IS
    'Global mechanism catalog -- 24 rows, no org_id. Holds physics (can this mechanism '
    'ever be used, and does it cost margin or brand), never a discount number. Per-salon '
    'behaviour is the JOIN against ai.salon_rulebook. Seeded by ai_09. D-054.';

ALTER TABLE ai.offer_catalog ENABLE ROW LEVEL SECURITY;

-- Mode B (the engine, scheduled or interactive-via-claims-injection) reads/writes
-- everything -- but in practice this table is written only by ai_09's seed, never by a
-- running finder. FOR ALL is granted for operational consistency with every other ai
-- table's worker policy shape rather than because a write path exists today.
GRANT SELECT, INSERT, UPDATE, DELETE ON ai.offer_catalog TO ai_worker;
DROP POLICY IF EXISTS "offer_catalog_worker_all" ON ai.offer_catalog;
CREATE POLICY "offer_catalog_worker_all" ON ai.offer_catalog
    FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

-- Global table, no org_id: every authenticated user may read the mechanism menu (it
-- contains no salon-specific or customer-specific data), not just OWNERs. No
-- INSERT/UPDATE policy for authenticated -- writes are Mode B / seed only.
GRANT SELECT ON ai.offer_catalog TO authenticated;
DROP POLICY IF EXISTS "offer_catalog_read_all" ON ai.offer_catalog;
CREATE POLICY "offer_catalog_read_all" ON ai.offer_catalog
    FOR SELECT TO authenticated USING (TRUE);

-- ------------------------------------------------------------------------------------
-- SECTION 2 — ai.salon_rulebook
-- ------------------------------------------------------------------------------------
-- One row per branch. Column set is the full doc 09 §10 spec, split into the three
-- tiers that document defines: Tier 1 (blocking -- RULEBOOK_INCOMPLETE halts every run
-- until these six exist), Tier 2 (policy with safe defaults), and the "NOT
-- owner-editable" fields, which per that section ARE NOT COLUMNS ON THIS TABLE AT ALL
-- (min_margin_floor_pct, the contact caps, occupancy thresholds) -- they are platform
-- floors enforced in code (services/rules/), never something an owner's row can
-- override. Their absence here is deliberate, not an oversight.

CREATE TABLE IF NOT EXISTS ai.salon_rulebook (
    branch_id   UUID PRIMARY KEY REFERENCES public.branches(id) ON DELETE CASCADE,
    org_id      UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    version     INTEGER NOT NULL DEFAULT 1,

    -- ---- Tier 1: blocking. Six fields, one screen (OfferRulesScreen.tsx). ----------
    business_goal   TEXT NOT NULL DEFAULT 'GROW_REGULARS'
        CHECK (business_goal IN ('FILL_CHAIRS','PROTECT_MARGIN','GROW_REGULARS','REVIVE_LAPSED')),
    -- Defaults NULL (not a hardcoded value) because it is DERIVED from pricing_tier at
    -- write time by the settings-screen code (LUXURY -> PREMIUM_PROTECTED), then shown
    -- to the owner as a suggestion carrying its evidence, per doc 09 §10. The column
    -- itself carries no default expression -- deriving it is application logic, not a
    -- schema-level DEFAULT, because the evidence sentence ("we estimated LUXURY from
    -- your ₹2,400 median ticket") is not something a DEFAULT clause can produce.
    brand_posture   TEXT
        CHECK (brand_posture IS NULL OR brand_posture IN ('VOLUME_LED','BALANCED','PREMIUM_PROTECTED')),
    max_discount_pct       SMALLINT NOT NULL DEFAULT 20 CHECK (max_discount_pct BETWEEN 0 AND 40),
    max_recipients_per_run SMALLINT NOT NULL DEFAULT 40 CHECK (max_recipients_per_run BETWEEN 1 AND 100),
    festival_greeting_opt_in BOOLEAN NOT NULL DEFAULT TRUE,
    -- D-050: BRANCH_ONLY default -- the safe direction of error (a missed opportunity,
    -- not a customer contacted by the wrong branch of their own salon).
    audience_scope  TEXT NOT NULL DEFAULT 'BRANCH_ONLY'
        CHECK (audience_scope IN ('BRANCH_ONLY','ORG_WIDE')),

    -- ---- Tier 2: policy with safe defaults. Same screen, "Advanced". ----------------
    min_days_between_campaigns INTEGER  NOT NULL DEFAULT 7,
    validity_days               INTEGER  NOT NULL DEFAULT 7,
    proposal_ttl_hours          INTEGER  NOT NULL DEFAULT 72,
    min_total_targets           INTEGER  NOT NULL DEFAULT 5,
    default_uptake_pct          NUMERIC(5,2) NOT NULL DEFAULT 12,
    max_brand_risk               TEXT     NOT NULL DEFAULT 'MEDIUM'
        CHECK (max_brand_risk IN ('VERY_LOW','LOW','MEDIUM','HIGH')),
    forbidden_offer_codes        TEXT[]   NOT NULL DEFAULT '{}',
    never_discount_categories    TEXT[]   NOT NULL DEFAULT '{}',
    -- The ONLY free-text channel into any prompt (D-039). Capped at 1000 chars, and it
    -- sits in the semi-stable prompt block, never appended to the constant (I8).
    owner_notes                  TEXT,

    -- pricing_tier, maturity_stage and regularity_index are measured nightly and
    -- owner-editable = a self-granted permission (doc 09 §10) -- but they live on
    -- ai.branch_ai_state (ai_03_capabilities.sql), NOT on this table. IMPLEMENTATION_
    -- PLAN.md's S3 row and the Finder protocol (opportunities/README.md §2:
    -- "requires_maturity: int # minimum ai.branch_ai_state.maturity_stage") and doc 08
    -- §6's menu query ("min_data_maturity <= branch_ai_state.maturity_stage") all name
    -- that table specifically. Do not add them here even though the menu-construction
    -- join in doc 08 §6 reads salon_rulebook and branch_ai_state together -- one extra
    -- join is a cheaper mistake than a second table nobody reads.

    -- Rulebook completeness (S0's RULEBOOK_INCOMPLETE gate, doc 08 §3) is "is_complete
    -- IS TRUE", computed from the Tier-1 fields by the trigger below rather than stored
    -- redundantly as an owner-writable flag -- an owner-writable completeness flag
    -- could be set TRUE without the fields actually being filled in, silently
    -- defeating the gate it exists to enforce.
    is_complete BOOLEAN NOT NULL DEFAULT FALSE,

    updated_by  UUID REFERENCES public.users(id) ON DELETE SET NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT salon_rulebook_owner_notes_len CHECK (owner_notes IS NULL OR length(owner_notes) <= 1000)
);

COMMENT ON TABLE ai.salon_rulebook IS
    'One row per branch, owner-authored policy (T4 in doc 03''s state tiers -- the model '
    'may never write this table). min_margin_floor_pct and the contact caps are '
    'DELIBERATELY ABSENT: platform safety floors, not owner preferences, enforced in '
    'services/rules/ instead. Full column spec: docs/architecture/09-data-contracts.md §10.';

-- Recomputes is_complete on every INSERT and UPDATE (an owner-writable completeness
-- flag could be set TRUE without the Tier-1 fields actually being filled in, silently
-- defeating the S0 gate it exists to enforce), and bumps version + updated_at on
-- UPDATE only (there is nothing to bump on the row's first INSERT).
CREATE OR REPLACE FUNCTION ai.touch_salon_rulebook()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        NEW.version = OLD.version + 1;
        NEW.updated_at = NOW();
    END IF;
    NEW.is_complete = (
        NEW.business_goal IS NOT NULL
        AND NEW.brand_posture IS NOT NULL
        AND NEW.max_discount_pct IS NOT NULL
        AND NEW.max_recipients_per_run IS NOT NULL
        AND NEW.audience_scope IS NOT NULL
    );
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_touch_salon_rulebook ON ai.salon_rulebook;
CREATE TRIGGER trg_touch_salon_rulebook
    BEFORE INSERT OR UPDATE ON ai.salon_rulebook
    FOR EACH ROW EXECUTE FUNCTION ai.touch_salon_rulebook();

ALTER TABLE ai.salon_rulebook ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.salon_rulebook TO ai_worker;
DROP POLICY IF EXISTS "salon_rulebook_worker_all" ON ai.salon_rulebook;
CREATE POLICY "salon_rulebook_worker_all" ON ai.salon_rulebook
    FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

-- Mode A: OWNER of the owning org may read their branch's rulebook. No INSERT/UPDATE
-- policy for authenticated -- per doc 02 §5, writes go through a narrow SECURITY
-- DEFINER function (ai_08) so every write is validated and versioned in one place,
-- never a bare UPDATE the API forwards unchecked.
GRANT SELECT ON ai.salon_rulebook TO authenticated;
DROP POLICY IF EXISTS "salon_rulebook_owner_read" ON ai.salon_rulebook;
CREATE POLICY "salon_rulebook_owner_read" ON ai.salon_rulebook
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- ------------------------------------------------------------------------------------
-- SECTION 3 — ai.service_cadence
-- ------------------------------------------------------------------------------------
-- Global, per catalog item. D-020: one LLM classification per NEW catalog item into
-- cadence_class / margin_band, validated monthly by SQL, confirmed by the owner -- NOT
-- embeddings + HDBSCAN clustering, which solves a problem this schema doesn't have
-- (invoice_line_items.catalog_item_id is already a normalising FK; a salon has 30-80
-- catalog items, far too few for stable density-based clustering, and clusters would
-- reshuffle every monthly run, silently moving every customer's current_gap).
--
-- Keyed on catalog_item_id (not branch_id + item name) because the classification is a
-- property of the SERVICE TYPE, not of which branch offers it -- a keratin treatment
-- has the same cadence class in Kothrud and in Baner. Rows are per catalog_item_id
-- because catalog_items themselves are per-org/per-branch entities (no shared global
-- service-type table exists in `public`), so this classification is attached to each
-- concrete row rather than to a service-name string that would need fuzzy matching.

CREATE TABLE IF NOT EXISTS ai.service_cadence (
    catalog_item_id     UUID PRIMARY KEY REFERENCES public.catalog_items(id) ON DELETE CASCADE,
    org_id              UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    -- Seeds the L2 shrinkage cascade's platform-level prior (05-regular-due §4 L2:
    -- "customer -> branch -> segment -> platform -> ai.service_cadence.typical_cycle_days").
    typical_cycle_days  NUMERIC(6,2) NOT NULL,
    cadence_class       TEXT NOT NULL CHECK (cadence_class IN ('RAPID','REGULAR','SLOW','RARE')),
    margin_band         TEXT NOT NULL CHECK (margin_band IN ('LOW','MEDIUM','HIGH')),
    -- L3's service_floor_days is "per cadence class, not global" (05-regular-due §4:
    -- "a 35-day haircut cannot compress below 25... wrong for facials (21) and keratin
    -- (90)"). Stored per item, not derived solely from cadence_class, because a floor
    -- genuinely varies within a class (two RAPID services can have different floors).
    compression_floor_days SMALLINT NOT NULL,
    classified_by        TEXT NOT NULL DEFAULT 'LLM' CHECK (classified_by IN ('LLM','OWNER_CONFIRMED')),
    confirmed_by          UUID REFERENCES public.users(id) ON DELETE SET NULL,
    confirmed_at          TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE ai.service_cadence IS
    'One LLM classification per catalog item into cadence_class/margin_band, validated '
    'monthly by SQL, confirmed by the owner. NOT embeddings+clustering -- D-020. Seeds '
    'the L2 shrinkage cascade''s platform-level prior for regular_due.';

ALTER TABLE ai.service_cadence ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.service_cadence TO ai_worker;
DROP POLICY IF EXISTS "service_cadence_worker_all" ON ai.service_cadence;
CREATE POLICY "service_cadence_worker_all" ON ai.service_cadence
    FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.service_cadence TO authenticated;
DROP POLICY IF EXISTS "service_cadence_owner_read" ON ai.service_cadence;
CREATE POLICY "service_cadence_owner_read" ON ai.service_cadence
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

CREATE INDEX IF NOT EXISTS idx_ai_service_cadence_org ON ai.service_cadence (org_id);

-- ------------------------------------------------------------------------------------
-- VERIFICATION
-- ------------------------------------------------------------------------------------
-- 1) All three tables have RLS enabled -- expect all TRUE:
--      SELECT relname, relrowsecurity FROM pg_class
--       WHERE relnamespace = 'ai'::regnamespace
--         AND relname IN ('offer_catalog','salon_rulebook','service_cadence');
--
-- 2) Every table has at least one policy -- expect >=2 rows each:
--      SELECT tablename, count(*) FROM pg_policies WHERE schemaname='ai'
--       GROUP BY tablename;
--
-- 3) A disabled offer_catalog row without disabled_reason is rejected:
--      INSERT INTO ai.offer_catalog (code, display_name, mechanism_class, margin_risk,
--        brand_risk, erodes_price_perception, requires_price_cut, tier_viability,
--        template_code, is_enabled_globally)
--      VALUES ('TEST_BAD','x','OTHER','LOW','LOW',FALSE,FALSE,'{}'::jsonb,'x',FALSE);
--      -- EXPECTED: violates check constraint "offer_catalog_disabled_reason_required"
--
-- 4) Rulebook completeness flips correctly:
--      INSERT INTO ai.salon_rulebook (branch_id, org_id) VALUES ('<a branch>','<its org>');
--      SELECT is_complete FROM ai.salon_rulebook WHERE branch_id = '<a branch>';
--      -- EXPECTED: FALSE (brand_posture is NULL by default)
--      UPDATE ai.salon_rulebook SET brand_posture = 'BALANCED' WHERE branch_id = '<a branch>';
--      SELECT is_complete, version FROM ai.salon_rulebook WHERE branch_id = '<a branch>';
--      -- EXPECTED: TRUE, version = 2
-- ====================================================================================
