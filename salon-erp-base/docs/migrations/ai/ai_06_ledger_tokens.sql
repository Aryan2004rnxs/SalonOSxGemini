-- ====================================================================================
-- MIGRATION ai_06 — CONTACT LEDGER, OFFER TOKENS, RANKING FEATURES, OUTCOME LEDGER
-- ====================================================================================
-- Reference: docs/architecture/08-opportunity-finder.md §5 (contact budget, ledger),
--            §11 (S11 attribution, the six-stage funnel),
--            docs/architecture/DECISIONS.md D-013 (contact cooldown), D-014 (manual
--            sends write the ledger too), D-016 (ranking_features built now, model
--            later), D-045 (/o/{token}, mirroring resolve_receipt_token),
--            docs/architecture/opportunities/03-churned.md §2 (winback_attempts
--            counted from this ledger, all time, no window),
--            docs/architecture/opportunities/05-regular-due.md §7 (feedback edges).
--
-- WHY contact_ledger IS THE SOURCE OF TRUTH FOR BOTH THE COOLDOWN AND winback_attempts
-- ------------------------------------------------------------------------------------
-- D-013's contact cooldown (21-day floor, 2/60d, 8/365d) and 03-churned's
-- winback_attempts counter (D-035: two failed win-backs -> DEAD) are two different
-- QUERIES over the SAME ledger, not two tables. One write path, `ai.log_contact()`
-- (ai_08_functions.sql), so every read site agrees on what "was contacted" means.
--
-- D-014 IS WHY was_manual EXISTS: "if manual sends are invisible to the ledger, the
-- ledger lies, and every automated decision built on it is wrong." A manual WhatsApp
-- blast from CustomersPage.tsx must write this table too, even though it is never
-- BLOCKED by the cooldown -- it must still be VISIBLE to it.
--
-- WHY offer_tokens IS A SEPARATE TABLE FROM proposal_targets, NOT A COLUMN ON IT
-- ------------------------------------------------------------------------------------
-- proposal_targets (ai_05) is per-customer-per-play, created at DRAFT time. A token is
-- minted only at APPROVAL (S10), one per target, and its lifecycle (opened, resolved,
-- expired) is orthogonal to the proposal's own status transitions. D-045: mirrors
-- resolve_receipt_token exactly, including the Crockford base32 alphabet minus
-- I/L/O/U -- tokens get read aloud and typed from WhatsApp.
--
-- ranking_features (D-016): "build ai.ranking_features NOW; do not build the model."
-- ~48 positive labels/month means a trainable model is 5-18 months away; the table
-- exists so features are captured AS THEY WERE AT SEND TIME, which cannot be
-- reconstructed retroactively -- that is the one thing a later model cannot recover.
--
-- HOW TO RUN: whole file, one execution. Idempotent throughout.
-- ====================================================================================

-- ------------------------------------------------------------------------------------
-- SECTION 1 — ai.contact_ledger
-- ------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ai.contact_ledger (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id          UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id       UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    customer_id     UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
    -- Which finder sent this, or 'MANUAL' for a human-initiated blast (D-014). Not a
    -- FK to any finder registry table -- the registry lives in Python
    -- (opportunities/registry.py), asserted against the filesystem by a test, not
    -- mirrored into SQL.
    workflow_code    TEXT NOT NULL,
    proposal_id       UUID REFERENCES ai.proposals(id) ON DELETE SET NULL,  -- NULL for MANUAL
    play_id             UUID REFERENCES ai.proposal_plays(id) ON DELETE SET NULL,
    offer_code           TEXT REFERENCES ai.offer_catalog(code),
    -- D-014: manual sends are NEVER BLOCKED by the cooldown but MUST be VISIBLE to it.
    was_manual             BOOLEAN NOT NULL DEFAULT FALSE,
    contacted_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE ai.contact_ledger IS
    'One row per send, automated or manual (D-014: manual sends are never blocked by '
    'the cooldown but must be visible to it). Source of truth for both D-013''s contact '
    'budget queries and churned''s winback_attempts count -- one ledger, many queries.';

-- D-013's cooldown queries: "how many times, and how recently, has this customer been
-- contacted" -- always scoped by customer and time window.
CREATE INDEX IF NOT EXISTS idx_ai_contact_ledger_customer_time
    ON ai.contact_ledger (customer_id, contacted_at DESC);
-- D-035's winback_attempts count: "all time, no window", scoped additionally by
-- workflow_code = 'churned'.
CREATE INDEX IF NOT EXISTS idx_ai_contact_ledger_customer_workflow
    ON ai.contact_ledger (customer_id, workflow_code);

ALTER TABLE ai.contact_ledger ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.contact_ledger TO ai_worker;
DROP POLICY IF EXISTS "contact_ledger_worker_all" ON ai.contact_ledger;
CREATE POLICY "contact_ledger_worker_all" ON ai.contact_ledger FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.contact_ledger TO authenticated;
DROP POLICY IF EXISTS "contact_ledger_owner_read" ON ai.contact_ledger;
CREATE POLICY "contact_ledger_owner_read" ON ai.contact_ledger
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- ------------------------------------------------------------------------------------
-- SECTION 2 — ai.offer_tokens
-- ------------------------------------------------------------------------------------
-- D-045: per-recipient links for /o/{token}, mirroring 015_receipt_tokens.sql's
-- resolve_receipt_token pattern exactly -- Crockford base32 minus I/L/O/U (tokens get
-- read aloud and typed from WhatsApp), SECURITY DEFINER resolver granted to anon,
-- generator revoked from everyone (ai_08_functions.sql holds both).
--
-- first_opened_at is doc 08 §11's "the missing link today" -- T9's button suffix is
-- currently the salon slug, identical for every recipient, so nobody can tell who
-- clicked. This column is what OPENED in the six-stage attribution funnel resolves to.

CREATE TABLE IF NOT EXISTS ai.offer_tokens (
    token           TEXT PRIMARY KEY,   -- Crockford base32 minus I/L/O/U, generated by ai.resolve_offer_token's generator
    org_id          UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    proposal_target_id UUID NOT NULL UNIQUE REFERENCES ai.proposal_targets(id) ON DELETE CASCADE,
    customer_id      UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
    -- Minted at S10 approval, never at draft time -- a token is a capability, and a
    -- DRAFT proposal's targets aren't real recipients yet (D-047).
    minted_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    first_opened_at    TIMESTAMPTZ,     -- the OPENED stage; NULL until GET /o/{token} first resolves it
    expires_at           TIMESTAMPTZ NOT NULL
);

COMMENT ON TABLE ai.offer_tokens IS
    'Per-recipient /o/{token} links, D-045, mirroring resolve_receipt_token exactly. '
    'first_opened_at is the OPENED stage of doc 08 §11''s six-stage attribution funnel -- '
    'the missing link today, since T9''s button suffix is currently the salon slug.';

CREATE INDEX IF NOT EXISTS idx_ai_offer_tokens_customer ON ai.offer_tokens (customer_id);

ALTER TABLE ai.offer_tokens ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.offer_tokens TO ai_worker;
DROP POLICY IF EXISTS "offer_tokens_worker_all" ON ai.offer_tokens;
CREATE POLICY "offer_tokens_worker_all" ON ai.offer_tokens FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.offer_tokens TO authenticated;
DROP POLICY IF EXISTS "offer_tokens_owner_read" ON ai.offer_tokens;
CREATE POLICY "offer_tokens_owner_read" ON ai.offer_tokens
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- Mode C (doc 02 §3): the customer tapping the WhatsApp button has no session and
-- never will. anon needs to reach the RESOLVER function (ai_08), not this table
-- directly -- no GRANT to anon here, mirroring 015_receipt_tokens.sql's posture of
-- granting the function, never the table, to anon.

-- ------------------------------------------------------------------------------------
-- SECTION 3 — ai.ranking_features
-- ------------------------------------------------------------------------------------
-- D-016: built now, the model deferred. One row per (customer, service, send) --
-- everything regular_due's L4/L5 knew at the moment it decided to send, logged before
-- the outcome is known. NEVER read back into a running finder's decision (that would
-- be the exact "conversation transcript replayed as context" anti-pattern the older
-- plan's §6.1 forbids) -- this table is write-once-per-send, read only by the future
-- training job and by feedback-edge 1/2 (doc 05-regular-due §7).

CREATE TABLE IF NOT EXISTS ai.ranking_features (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id              UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id           UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    customer_id         UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
    catalog_item_id      UUID NOT NULL REFERENCES public.catalog_items(id) ON DELETE CASCADE,
    proposal_target_id     UUID REFERENCES ai.proposal_targets(id) ON DELETE SET NULL,
    -- The five features named in 05-regular-due.md §4 L4/D-016's framing, captured AT
    -- SEND TIME -- cannot be retroactively reconstructed once the customer's gap
    -- history has moved on.
    current_gap_days         NUMERIC(6,2) NOT NULL,
    position_in_window         NUMERIC(6,4) NOT NULL,
    dispersion                   NUMERIC(6,4),
    incrementality_score           NUMERIC(6,4) NOT NULL,
    net_score                        NUMERIC(12,2) NOT NULL,
    interval_basis                     TEXT NOT NULL,
    -- Populated later by the outcome/attribution job (doc 05-regular-due §7 edge 1) --
    -- NULL until the redemption window has closed for this send.
    redeemed                             BOOLEAN,
    sent_at                                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    outcome_measured_at                      TIMESTAMPTZ
);

COMMENT ON TABLE ai.ranking_features IS
    'D-016: build now, do not build the model. Features cannot be retroactively '
    'reconstructed as they were at send time -- the one thing a later model cannot '
    'recover. Write-once-per-send; never read back into a running finder''s decision.';

CREATE INDEX IF NOT EXISTS idx_ai_ranking_features_branch ON ai.ranking_features (branch_id, sent_at);

ALTER TABLE ai.ranking_features ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.ranking_features TO ai_worker;
DROP POLICY IF EXISTS "ranking_features_worker_all" ON ai.ranking_features;
CREATE POLICY "ranking_features_worker_all" ON ai.ranking_features FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.ranking_features TO authenticated;
DROP POLICY IF EXISTS "ranking_features_owner_read" ON ai.ranking_features;
CREATE POLICY "ranking_features_owner_read" ON ai.ranking_features
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- ------------------------------------------------------------------------------------
-- SECTION 4 — ai.outcome_ledger
-- ------------------------------------------------------------------------------------
-- Table created now, populated by a job in Phase 2 (per the older plan's §5.4, carried
-- forward unchanged -- this table's own consumption is out of scope for the engine
-- build, but its absence would block the holdback feedback loop the moment it's
-- needed). Aggregated numbers only, per the "episodic memory" tier's rule (the older
-- plan §6.2): "consumed as aggregated numbers... never as narrative episodes."

CREATE TABLE IF NOT EXISTS ai.outcome_ledger (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                  UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id               UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    play_id                   UUID REFERENCES ai.proposal_plays(id) ON DELETE SET NULL,
    offer_code                 TEXT NOT NULL,
    cohort_key                   TEXT NOT NULL,
    recency_band                   TEXT,
    targets_sent                     INTEGER NOT NULL DEFAULT 0,
    -- Doc 08 §8's holdback IS the control group this feeds -- targets_sent covers
    -- treated + held-back together only if the caller tags cohort_key accordingly;
    -- this table does not itself distinguish treated from held-back rows structurally,
    -- because that distinction is a property of ai.contact_ledger (was the send
    -- actually made) crossed with the holdback assignment (hash(customer_id, period_key)),
    -- not something outcome_ledger needs to re-derive.
    visits_within_window              INTEGER NOT NULL DEFAULT 0,
    revenue_attributed                  NUMERIC(12,2) NOT NULL DEFAULT 0,
    redemptions                           INTEGER NOT NULL DEFAULT 0,   -- via invoices.applied_campaign_offer_id
    measured_at                             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE ai.outcome_ledger IS
    'Created now, populated by a Phase 2 job. Aggregated numbers only (the episodic '
    'memory tier''s rule) -- never narrative episodes replayed into a prompt.';

CREATE INDEX IF NOT EXISTS idx_ai_outcome_ledger_offer_cohort
    ON ai.outcome_ledger (offer_code, cohort_key, recency_band);

ALTER TABLE ai.outcome_ledger ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.outcome_ledger TO ai_worker;
DROP POLICY IF EXISTS "outcome_ledger_worker_all" ON ai.outcome_ledger;
CREATE POLICY "outcome_ledger_worker_all" ON ai.outcome_ledger FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.outcome_ledger TO authenticated;
DROP POLICY IF EXISTS "outcome_ledger_owner_read" ON ai.outcome_ledger;
CREATE POLICY "outcome_ledger_owner_read" ON ai.outcome_ledger
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- ------------------------------------------------------------------------------------
-- VERIFICATION
-- ------------------------------------------------------------------------------------
-- 1) RLS + policy count on all four tables:
--      SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace='ai'::regnamespace
--       AND relname IN ('contact_ledger','offer_tokens','ranking_features','outcome_ledger');
--      SELECT tablename, count(*) FROM pg_policies WHERE schemaname='ai'
--       AND tablename IN ('contact_ledger','offer_tokens','ranking_features','outcome_ledger')
--       GROUP BY tablename;  -- expect 2 each
--
-- 2) winback_attempts-style count query returns the right shape:
--      SELECT count(*) FROM ai.contact_ledger
--       WHERE customer_id = '<c>' AND workflow_code = 'churned';
--
-- 3) A duplicate token cannot be minted twice for the same proposal_target_id:
--      INSERT INTO ai.offer_tokens (token, org_id, proposal_target_id, customer_id, expires_at)
--      VALUES ('AAAAAAAAAA', '<o>', '<pt>', '<c>', NOW() + interval '7 days');
--      INSERT INTO ai.offer_tokens (token, org_id, proposal_target_id, customer_id, expires_at)
--      VALUES ('BBBBBBBBBB', '<o>', '<pt>', '<c>', NOW() + interval '7 days');
--      -- EXPECTED: second insert violates unique constraint on proposal_target_id
-- ====================================================================================
