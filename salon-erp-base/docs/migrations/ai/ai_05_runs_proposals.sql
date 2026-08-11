-- ====================================================================================
-- MIGRATION ai_05 — RUNS, RUN STEPS, PROPOSALS, PLAYS, TARGETS
-- ====================================================================================
-- Reference: docs/architecture/03-state-management.md §7 (Concurrency -- the partial
--            unique index is the mechanism, not application-level check-then-insert),
--            docs/architecture/09-data-contracts.md §5 (Engine DTOs: Candidate, Play,
--            ProposalDraft) and §6 (reason codes) and §7 (HTTP surface),
--            docs/architecture/08-opportunity-finder.md §2 (stage sequence -- every
--            stage writes a run_steps row), §9 (S9: draft, never public before
--            approval -- D-047),
--            docs/architecture/DECISIONS.md D-047 (proposals never write
--            public.active_campaigns before approval).
--
-- WHY run_steps IS AN AUDIT LOG, NOT A CONTEXT SOURCE
-- ------------------------------------------------------------------------------------
-- "No run ever inherits another run's transcript... ai.run_steps is an audit log for
-- HUMANS, not an input to any future prompt" (the older plan §6.1, carried forward
-- unchanged by this session's docs). Every stage of doc 08 §2's sequence writes one row
-- here; a stage terminating NO_ACTION is a SUCCESS with a reason code, never a missing
-- row -- "a silent no-op is a bug" (doc 04 §6).
--
-- WHY THE PARTIAL UNIQUE INDEX, NOT "CHECK THEN INSERT"
-- ------------------------------------------------------------------------------------
-- doc 03 §7's concurrency table: two owners running the finder simultaneously, or a
-- scheduled scan overlapping an interactive run, must land on the SAME open proposal,
-- not two. "Application-level 'check then insert' loses the race. The index does not."
-- So uq_ai_proposals_open is a real UNIQUE INDEX with a WHERE clause over the open
-- statuses, not a query the caller runs before inserting.
--
-- WHY proposal_plays.offer_code REFERENCES ai.offer_catalog, NOT A COPY OF ITS FIELDS
-- ------------------------------------------------------------------------------------
-- The play's projected numbers (discount_type/value, projected_margin) are THIS RUN's
-- computed values, which is why they ARE stored here rather than joined live -- doc 09
-- §5's ProposalDraft DTO stores plays as a frozen dataclass precisely so re-reading a
-- proposal months later shows what was decided then, not what the catalog says now.
-- The FK to offer_catalog is for referential integrity on the code string, not to avoid
-- storing the computed numbers.
--
-- HOW TO RUN: whole file, one execution. Idempotent throughout.
-- ====================================================================================

DO $$ BEGIN
    CREATE TYPE ai.run_status AS ENUM ('QUEUED','RUNNING','SUCCEEDED','NO_ACTION','FAILED','CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    CREATE TYPE ai.run_trigger AS ENUM ('interactive','scheduled','manual','test');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    CREATE TYPE ai.proposal_status AS ENUM
        ('DRAFT','AWAITING_APPROVAL','APPROVED','DISPATCHING','DISPATCHED','DISPATCH_FAILED','REJECTED','EXPIRED','CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ------------------------------------------------------------------------------------
-- SECTION 1 — ai.runs
-- ------------------------------------------------------------------------------------
-- One row per invocation of app/opportunities/engine.py's run(). RunOptions.trigger
-- (doc 08 §1: "interactive" | "scheduled" | "manual" | "test") is stored verbatim so a
-- proposal's origin is auditable -- "a behavioural difference between the interactive
-- and weekly results is therefore impossible", and this column is how you'd notice if
-- it weren't.

CREATE TABLE IF NOT EXISTS ai.runs (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id         UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id      UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    period_key     TEXT NOT NULL,           -- ISO week in IST, e.g. '2026-W33'
    trigger        ai.run_trigger NOT NULL,
    triggered_by   UUID REFERENCES public.users(id) ON DELETE SET NULL,  -- NULL for scheduled
    status         ai.run_status NOT NULL DEFAULT 'QUEUED',
    context_mode   TEXT,                    -- FILL_CAPACITY | MARGIN_PROTECT | POST_FESTIVAL_RECOVERY
    no_action_reason TEXT,                  -- one of doc 09 §6's run-level NO_ACTION codes
    error_text     TEXT,
    -- ai.claim_runs() increments this at CLAIM time, not failure time (IMPLEMENTATION_
    -- PLAN.md §4 non-negotiables list): a SIGKILLed Cloud Run instance never runs
    -- failure code, so failure-time increments would let a crash-looping run retry
    -- forever.
    attempts       INTEGER NOT NULL DEFAULT 0,
    max_attempts   INTEGER NOT NULL DEFAULT 3,
    worker_id      TEXT,
    lease_expires_at TIMESTAMPTZ,
    run_after      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at     TIMESTAMPTZ,
    finished_at    TIMESTAMPTZ,
    input_tokens   INTEGER NOT NULL DEFAULT 0,
    output_tokens  INTEGER NOT NULL DEFAULT 0,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE ai.runs IS
    'One row per opportunities.engine.run() invocation. attempts increments at CLAIM '
    'time, never failure time -- a SIGKILLed run must not retry forever.';

-- Idempotency at the RUN level: a retried scheduled scan can never double-enqueue the
-- same branch/workflow/period. (This is distinct from the PROPOSAL-level index in
-- Section 3, which guards against two proposals for the same open window.)
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_runs_idem
    ON ai.runs (branch_id, period_key)
    WHERE trigger = 'scheduled';

CREATE INDEX IF NOT EXISTS idx_ai_runs_claimable
    ON ai.runs (run_after) WHERE status = 'QUEUED';

ALTER TABLE ai.runs ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.runs TO ai_worker;
DROP POLICY IF EXISTS "runs_worker_all" ON ai.runs;
CREATE POLICY "runs_worker_all" ON ai.runs FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.runs TO authenticated;
DROP POLICY IF EXISTS "runs_owner_read" ON ai.runs;
CREATE POLICY "runs_owner_read" ON ai.runs
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- ------------------------------------------------------------------------------------
-- SECTION 2 — ai.run_steps
-- ------------------------------------------------------------------------------------
-- Every stage of doc 08 §2's sequence (S0 preflight through S11 attribution) writes
-- one row here, success or NO_ACTION alike. detail is JSONB but NEVER a raw PII list
-- (doc 04 §7's structured-log rule about never logging a phone number or customer
-- name applies here too, since this table is read by humans debugging a funnel).

CREATE TABLE IF NOT EXISTS ai.run_steps (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id        UUID NOT NULL REFERENCES ai.runs(id) ON DELETE CASCADE,
    org_id        UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    stage         TEXT NOT NULL,             -- 'S0_PREFLIGHT', 'S4_ASSIGNMENT', ...
    outcome       TEXT NOT NULL CHECK (outcome IN ('OK','NO_ACTION','RETRY','FAIL')),
    reason_code   TEXT,                      -- doc 09 §6 closed enum, when outcome <> 'OK'
    detail        JSONB,                     -- decision inputs/outputs; NEVER a PII list
    model         TEXT,
    input_tokens  INTEGER,
    output_tokens INTEGER,
    latency_ms    INTEGER,
    prompt_sha256 TEXT,                      -- hash only, never the prompt text
    started_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at   TIMESTAMPTZ
);

COMMENT ON TABLE ai.run_steps IS
    'Audit log for humans, never replayed into a prompt (memory is compiled, not '
    'accumulated). Every stage writes a row, including NO_ACTION -- a silent no-op is '
    'a bug (doc 04 §6). detail is JSONB but never a raw customer/PII list.';

CREATE INDEX IF NOT EXISTS idx_ai_run_steps_run ON ai.run_steps (run_id, started_at);

ALTER TABLE ai.run_steps ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.run_steps TO ai_worker;
DROP POLICY IF EXISTS "run_steps_worker_all" ON ai.run_steps;
CREATE POLICY "run_steps_worker_all" ON ai.run_steps FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.run_steps TO authenticated;
DROP POLICY IF EXISTS "run_steps_owner_read" ON ai.run_steps;
CREATE POLICY "run_steps_owner_read" ON ai.run_steps
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- ------------------------------------------------------------------------------------
-- SECTION 3 — ai.proposals
-- ------------------------------------------------------------------------------------
-- D-047: status DRAFT on creation, never public.active_campaigns before approval.
-- context_snapshot (doc 09 §5's ProposalDraft.context_snapshot) freezes the rulebook +
-- briefing at decision time so "why did it propose that?" is answerable months later,
-- after the rulebook has been edited.

CREATE TABLE IF NOT EXISTS ai.proposals (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id                UUID NOT NULL REFERENCES ai.runs(id) ON DELETE CASCADE,
    org_id                UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id             UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    period_key            TEXT NOT NULL,
    status                ai.proposal_status NOT NULL DEFAULT 'DRAFT',
    context_mode          TEXT NOT NULL,
    total_targets          INTEGER NOT NULL DEFAULT 0,
    projected_visits        INTEGER NOT NULL DEFAULT 0,
    projected_revenue         NUMERIC(12,2) NOT NULL DEFAULT 0,
    projected_margin           NUMERIC(12,2) NOT NULL DEFAULT 0,
    message_cost_credits        INTEGER NOT NULL DEFAULT 0,
    -- Frozen at decision time -- doc 09 §5's context_snapshot. Read-only historical
    -- record; never updated after the proposal is created.
    rulebook_snapshot             JSONB NOT NULL,
    briefing_snapshot              JSONB NOT NULL,
    -- Per-suppression-reason counts (doc 04 §6: "248 customers -> 31 opted out -> 12
    -- have bookings..."). This IS the funnel the owner sees on opportunity_list.
    funnel_snapshot                  JSONB NOT NULL,
    no_action_reason                  TEXT,          -- set <=> plays is empty
    decided_by                          UUID REFERENCES public.users(id) ON DELETE SET NULL,
    decided_at                            TIMESTAMPTZ,
    -- Fixed enum only (D-039/doc 09 §6) -- never free text. The API layer enforces the
    -- enum membership; this column is TEXT rather than a dedicated ai.rejection_reason
    -- type so a new reason code is a doc + code change, not a migration, matching how
    -- every other closed-enum column in this schema (lifecycle_state, outcome, etc.)
    -- is handled -- CHECKed at the column, typed nowhere else.
    rejection_reason                        TEXT
        CHECK (rejection_reason IS NULL OR rejection_reason IN
            ('TOO_DISCOUNTED','WRONG_SERVICE','WRONG_CUSTOMERS','BAD_TIMING','MESSAGE_TONE','TOO_MANY_RECIPIENTS','OTHER')),
    expires_at                                TIMESTAMPTZ NOT NULL,
    dispatched_at                              TIMESTAMPTZ,
    created_at                                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT proposals_rulebook_snapshot_is_object CHECK (jsonb_typeof(rulebook_snapshot) = 'object'),
    CONSTRAINT proposals_briefing_snapshot_is_object CHECK (jsonb_typeof(briefing_snapshot) = 'object'),
    CONSTRAINT proposals_funnel_snapshot_is_object CHECK (jsonb_typeof(funnel_snapshot) = 'object')
);

COMMENT ON TABLE ai.proposals IS
    'D-047: status DRAFT on creation, never public.active_campaigns before approval. '
    'get_public_offers exposes an active campaign the instant a row exists there -- a '
    'draft written to public would be a discount a customer could claim before anyone '
    'approved it.';

-- doc 03 §7: idempotency via a partial unique index, not application-level
-- check-then-insert. Two owners running the finder simultaneously, or a scheduled scan
-- overlapping an interactive run, land on the SAME open proposal.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_proposals_open
    ON ai.proposals (branch_id, period_key)
    WHERE status IN ('DRAFT','AWAITING_APPROVAL','APPROVED','DISPATCHING');

CREATE INDEX IF NOT EXISTS idx_ai_proposals_branch_status ON ai.proposals (branch_id, status);

ALTER TABLE ai.proposals ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.proposals TO ai_worker;
DROP POLICY IF EXISTS "proposals_worker_all" ON ai.proposals;
CREATE POLICY "proposals_worker_all" ON ai.proposals FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

-- Mode A read: OWNER may SELECT. No INSERT/UPDATE policy for authenticated -- every
-- write goes through ai.create_proposal / ai.record_decision / ai.approve_and_promote
-- (ai_08_functions.sql), never a bare UPDATE from the API (doc 02 §5).
GRANT SELECT ON ai.proposals TO authenticated;
DROP POLICY IF EXISTS "proposals_owner_read" ON ai.proposals;
CREATE POLICY "proposals_owner_read" ON ai.proposals
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- ------------------------------------------------------------------------------------
-- SECTION 4 — ai.proposal_plays
-- ------------------------------------------------------------------------------------
-- doc 09 §5's Play DTO, persisted. offer_code REFERENCES ai.offer_catalog for
-- referential integrity; every other field is THIS RUN's computed value, frozen.

CREATE TABLE IF NOT EXISTS ai.proposal_plays (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    proposal_id         UUID NOT NULL REFERENCES ai.proposals(id) ON DELETE CASCADE,
    org_id              UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    play_order          INTEGER NOT NULL,
    offer_code          TEXT NOT NULL REFERENCES ai.offer_catalog(code),
    mechanism_class      TEXT NOT NULL,
    discount_type         TEXT NOT NULL CHECK (discount_type IN ('PERCENTAGE','FLAT','NONE')),
    discount_value          NUMERIC(10,2) NOT NULL DEFAULT 0,
    service_ids               UUID[] NOT NULL DEFAULT '{}',
    validity_days                INTEGER NOT NULL DEFAULT 7,
    rationale                      TEXT NOT NULL,       -- model's reason, shown to the owner
    template_vars                    JSONB NOT NULL,    -- Call B output, post-linter
    message_preview                    TEXT NOT NULL,   -- rendered, exactly what the customer sees
    target_count                         INTEGER NOT NULL DEFAULT 0,
    expected_uptake_pct                    NUMERIC(5,2) NOT NULL DEFAULT 0,
    projected_visits                         INTEGER NOT NULL DEFAULT 0,
    projected_revenue                          NUMERIC(12,2) NOT NULL DEFAULT 0,
    projected_margin                             NUMERIC(12,2) NOT NULL DEFAULT 0,
    -- D-054/doc 09 §9's margin honesty flag: TRUE whenever cost_price was NULL and the
    -- margin check fell back to assumed_service_margin_pct. Must be surfaced in the UI,
    -- never silently absorbed into projected_margin.
    used_assumed_cogs                              BOOLEAN NOT NULL DEFAULT FALSE,
    validation_log                                    JSONB NOT NULL DEFAULT '[]'::jsonb,
    was_edited_by_owner                                 BOOLEAN NOT NULL DEFAULT FALSE,
    -- Set only at approval (S10) -- the two narrow paths D-047 permits from ai to
    -- public. NULL for every play in a DRAFT/AWAITING_APPROVAL proposal.
    campaign_id                                           UUID REFERENCES public.active_campaigns(id) ON DELETE SET NULL,
    campaign_offer_id                                       UUID REFERENCES public.campaign_offers(id) ON DELETE SET NULL,
    created_at                                                TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT proposal_plays_template_vars_is_object CHECK (jsonb_typeof(template_vars) = 'object'),
    UNIQUE (proposal_id, play_order)
);

COMMENT ON TABLE ai.proposal_plays IS
    'doc 09 §5 Play DTO, persisted. campaign_id/campaign_offer_id are NULL until S10 '
    'approval -- the only two paths D-047 permits from ai into public.';

ALTER TABLE ai.proposal_plays ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.proposal_plays TO ai_worker;
DROP POLICY IF EXISTS "proposal_plays_worker_all" ON ai.proposal_plays;
CREATE POLICY "proposal_plays_worker_all" ON ai.proposal_plays FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.proposal_plays TO authenticated;
DROP POLICY IF EXISTS "proposal_plays_owner_read" ON ai.proposal_plays;
CREATE POLICY "proposal_plays_owner_read" ON ai.proposal_plays
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- ------------------------------------------------------------------------------------
-- SECTION 5 — ai.proposal_targets
-- ------------------------------------------------------------------------------------
-- One row per (customer, play) selected. idempotency_key guards the actual dispatch
-- call (S10) against a retried request sending twice.

CREATE TABLE IF NOT EXISTS ai.proposal_targets (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    proposal_id         UUID NOT NULL REFERENCES ai.proposals(id) ON DELETE CASCADE,
    play_id             UUID NOT NULL REFERENCES ai.proposal_plays(id) ON DELETE CASCADE,
    org_id              UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    customer_id         UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
    phone_normalized    TEXT NOT NULL,
    display_name        TEXT NOT NULL,
    -- Owner-facing prose the FINDER produced, never the model (opportunities/README.md
    -- §2 rule 5: "trigger_reason is owner-facing prose produced by the finder, never
    -- by a model").
    trigger_reason       TEXT NOT NULL,
    -- Habituation flag surfaced per-target (doc 08 §5): flagged, not excluded, routed
    -- to a "needs your call" section rather than auto-included in a send.
    needs_owner_call       BOOLEAN NOT NULL DEFAULT FALSE,
    is_included              BOOLEAN NOT NULL DEFAULT TRUE,
    send_status                TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (send_status IN ('PENDING','SENT','FAILED','SKIPPED','EXCLUDED_BY_OWNER')),
    send_error                    TEXT,
    sent_at                          TIMESTAMPTZ,
    -- sha256(proposal_id || customer_id) -- computed by the caller (draft.py), not by a
    -- generated column, because the exact hash input is an application contract
    -- (app/opportunities/draft.py) that this migration should not also encode.
    idempotency_key                    TEXT NOT NULL,
    created_at                           TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE (proposal_id, customer_id)
);

COMMENT ON TABLE ai.proposal_targets IS
    'One row per (customer, play). trigger_reason is finder-produced prose, never '
    'model-produced (opportunities/README.md §2 rule 5). idempotency_key guards S10''s '
    'dispatch call against a retried request sending twice.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_proposal_targets_idem ON ai.proposal_targets (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_ai_proposal_targets_needs_call
    ON ai.proposal_targets (proposal_id) WHERE needs_owner_call;

ALTER TABLE ai.proposal_targets ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.proposal_targets TO ai_worker;
DROP POLICY IF EXISTS "proposal_targets_worker_all" ON ai.proposal_targets;
CREATE POLICY "proposal_targets_worker_all" ON ai.proposal_targets FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

GRANT SELECT ON ai.proposal_targets TO authenticated;
DROP POLICY IF EXISTS "proposal_targets_owner_read" ON ai.proposal_targets;
CREATE POLICY "proposal_targets_owner_read" ON ai.proposal_targets
    FOR SELECT TO authenticated
    USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');

-- ------------------------------------------------------------------------------------
-- VERIFICATION
-- ------------------------------------------------------------------------------------
-- 1) RLS + policy count on all five tables:
--      SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace='ai'::regnamespace
--       AND relname IN ('runs','run_steps','proposals','proposal_plays','proposal_targets');
--      SELECT tablename, count(*) FROM pg_policies WHERE schemaname='ai'
--       AND tablename IN ('runs','run_steps','proposals','proposal_plays','proposal_targets')
--       GROUP BY tablename;  -- expect 2 each
--
-- 2) The open-proposal partial unique index actually blocks a second open proposal for
--    the same (branch_id, period_key):
--      INSERT INTO ai.proposals (run_id, org_id, branch_id, period_key, context_mode,
--        rulebook_snapshot, briefing_snapshot, funnel_snapshot, expires_at)
--      VALUES ('<run>','<org>','<branch>','2026-W33','FILL_CAPACITY','{}','{}','{}', NOW() + interval '1 day');
--      -- run it twice with the SAME branch_id/period_key and DRAFT status both times:
--      -- EXPECTED: second INSERT raises duplicate key violates unique constraint
--      -- "uq_ai_proposals_open"
--
-- 3) A rejection_reason outside the fixed enum is refused:
--      UPDATE ai.proposals SET rejection_reason = 'FREE TEXT NOT ALLOWED' WHERE id = '<p>';
--      -- EXPECTED: violates check constraint "proposals_rejection_reason_check"
-- ====================================================================================
