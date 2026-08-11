-- ====================================================================================
-- MIGRATION ai_08 — THE FIVE NARROW WRITERS: create_proposal, record_decision,
--                    approve_and_promote, log_contact, resolve_offer_token
-- ====================================================================================
-- Reference: docs/architecture/02-identity-and-data-access.md §5 (the table naming
--            all five, and the rule they all follow: "tenant columns derived from
--            session context rather than parameters -- so a caller cannot stamp
--            another org's id even if they reach the function"),
--            docs/architecture/08-opportunity-finder.md §9 (S9 draft, D-047), §10
--            (S10 approve+dispatch), §11 (S11 attribution, D-045 token pattern),
--            docs/architecture/DECISIONS.md D-039 (fixed rejection enum), D-044
--            (dispatch happens with the owner's own JWT, not from inside this
--            function), D-045 (token generator mirrors 015_receipt_tokens.sql),
--            docs/architecture/09-data-contracts.md §6 (reason codes) and §7 (HTTP
--            surface -- every /api/ai/opportunities/* handler ALSO checks role in the
--            handler body; these functions are the second, independent control,
--            D-049's "two controls because they fail differently").
--
-- WHY MODE A NEVER GETS AN INSERT/UPDATE POLICY, AND WHAT THAT MEANS HERE
-- ------------------------------------------------------------------------------------
-- doc 02 §5: "Mode A never gets an INSERT or UPDATE policy on ai tables. Writes go
-- through SECURITY DEFINER functions with narrow signatures... every one: search_path
-- pinned, REVOKE ALL FROM PUBLIC then granted narrowly, and tenant columns derived
-- from session context rather than parameters." Concretely, that means every function
-- below reads org_id from public.current_org_id() (which reads auth.jwt() ->
-- 'app_metadata' ->> 'org_id' -- the SAME claim the gateway injected, see doc 02 §9),
-- NEVER from an argument -- a caller who somehow invoked create_proposal with someone
-- else's org_id as a parameter would still get THEIR OWN org_id stamped on the row,
-- because the function never looks at the parameter for that purpose. This is the
-- house style already established by public.require_branch_role
-- (002d_rls_hardening.sql) -- these five functions are that same pattern applied to
-- the ai schema, per this session's earlier instruction to match 002d's house style.
--
-- MODE A vs MODE B: WHO CALLS WHAT
-- ------------------------------------------------------------------------------------
-- create_proposal and log_contact are called from BOTH paths (doc 02 §3: Mode A is
-- the interactive finder sub-agent; Mode B is the scheduled scan). Under Mode B there
-- is no JWT and current_org_id() returns NULL, so these two functions accept an
-- EXPLICIT org_id/branch_id parameter for the Mode B case, but ONLY the gateway's own
-- role-switch (ai_worker, granted table-level ALL by ai_02/ai_05/ai_06's policies)
-- reaches them with SECURITY DEFINER authority bypassing that check -- the function
-- body still validates that under Mode A (authenticated role active), the parameter
-- MATCHES current_org_id(), so a Mode A caller cannot use the parameter to escalate.
-- record_decision, approve_and_promote and resolve_offer_token are Mode A / Mode C
-- only -- an owner decision and a customer's own token tap are inherently
-- human-triggered, so they always derive org_id from context (record_decision,
-- approve_and_promote) or need no tenant at all (resolve_offer_token, Mode C).
--
-- D-044: DISPATCH IS NOT IN THIS FILE. approve_and_promote writes public.
-- active_campaigns + campaign_offers + offer_services and mints tokens -- it does
-- NOT call the WhatsApp bridge. Dispatch happens in Python (app/opportunities/
-- approval.py, E19), using the owner's own JWT via httpx, because the bridge returns
-- 403 for SERVICE_KEY auth and that is the correct posture, not a gap to route
-- around from inside a SECURITY DEFINER function.
--
-- HOW TO RUN: whole file, one execution. Idempotent (CREATE OR REPLACE throughout).
-- ====================================================================================

-- ------------------------------------------------------------------------------------
-- SECTION 1 — ai.create_proposal
-- ------------------------------------------------------------------------------------
-- Creates proposal + plays + targets atomically (doc 02 §5). Called at the end of S9
-- (doc 08 §9) with everything the engine has already computed and validated -- this
-- function does NOT re-derive eligibility or re-run Take Step; it persists what
-- draft.py already decided, inside one transaction, so a proposal never exists with
-- some but not all of its plays/targets written.
--
-- p_plays and p_targets are JSONB arrays shaped like ai.proposal_plays /
-- ai.proposal_targets' own columns (minus id/proposal_id/created_at, which this
-- function fills in) -- a single JSONB parameter rather than one PL/pgSQL array
-- parameter per column, because the caller (Python) already has these as
-- dataclasses/dicts and serialising once is simpler than marshalling N positional
-- arrays that must stay in lockstep by ordinal position.
CREATE OR REPLACE FUNCTION ai.create_proposal(
    p_run_id           UUID,
    p_branch_id        UUID,
    p_context_mode     TEXT,
    p_rulebook_snapshot JSONB,
    p_briefing_snapshot JSONB,
    p_funnel_snapshot   JSONB,
    p_expires_at          TIMESTAMPTZ,
    p_plays                 JSONB,   -- array of play objects
    p_targets                 JSONB, -- array of target objects, each carrying a play_order to resolve its play_id after insert
    -- Mode B only: the enumerated org_id from server-side enumeration (doc 02 §3).
    -- Under Mode A this MUST be NULL -- current_org_id() is used instead, and passing
    -- a non-NULL value under Mode A is treated as a caller error (RAISE), not
    -- silently ignored, so a bug that started passing an org_id under Mode A is loud.
    p_service_org_id      UUID DEFAULT NULL
)
RETURNS UUID  -- the new proposal id
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, ai, pg_temp
AS $$
DECLARE
    v_org_id      UUID;
    v_proposal_id UUID;
    v_play        JSONB;
    v_target       JSONB;
    v_play_id       UUID;
    v_play_ids_by_order JSONB := '{}'::jsonb;  -- {play_order::text: play_id}
BEGIN
    v_org_id := public.current_org_id();

    IF v_org_id IS NOT NULL THEN
        -- Mode A: an authenticated caller. A non-NULL p_service_org_id here would be
        -- a caller trying to pass a tenant explicitly while ALSO holding a JWT --
        -- ambiguous and therefore refused, per I4 ("tenant authority never comes from
        -- model output or request input").
        IF p_service_org_id IS NOT NULL THEN
            RAISE EXCEPTION 'ai.create_proposal: p_service_org_id must be NULL under Mode A (an org_id claim is already present)'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSE
        -- Mode B: no JWT, so current_org_id() is NULL by construction. The caller
        -- (the scheduled scan's enumeration, never request input -- doc 02 §3 Mode B)
        -- must supply it explicitly.
        IF p_service_org_id IS NULL THEN
            RAISE EXCEPTION 'ai.create_proposal: no org_id available -- neither a JWT claim nor p_service_org_id was supplied'
                USING ERRCODE = 'insufficient_privilege';
        END IF;
        v_org_id := p_service_org_id;
    END IF;

    INSERT INTO ai.proposals (
        run_id, org_id, branch_id, period_key, status, context_mode,
        rulebook_snapshot, briefing_snapshot, funnel_snapshot, expires_at
    )
    SELECT p_run_id, v_org_id, p_branch_id, r.period_key, 'DRAFT', p_context_mode,
           p_rulebook_snapshot, p_briefing_snapshot, p_funnel_snapshot, p_expires_at
      FROM ai.runs r WHERE r.id = p_run_id
    RETURNING id INTO v_proposal_id;

    IF v_proposal_id IS NULL THEN
        RAISE EXCEPTION 'ai.create_proposal: run % not found', p_run_id USING ERRCODE = 'no_data_found';
    END IF;

    FOR v_play IN SELECT * FROM jsonb_array_elements(p_plays) LOOP
        INSERT INTO ai.proposal_plays (
            proposal_id, org_id, play_order, offer_code, mechanism_class, discount_type,
            discount_value, service_ids, validity_days, rationale, template_vars,
            message_preview, target_count, expected_uptake_pct, projected_visits,
            projected_revenue, projected_margin, used_assumed_cogs
        ) VALUES (
            v_proposal_id, v_org_id,
            (v_play->>'play_order')::int,
            v_play->>'offer_code',
            v_play->>'mechanism_class',
            v_play->>'discount_type',
            COALESCE((v_play->>'discount_value')::numeric, 0),
            COALESCE((SELECT array_agg(x::uuid) FROM jsonb_array_elements_text(v_play->'service_ids') x), '{}'::uuid[]),
            COALESCE((v_play->>'validity_days')::int, 7),
            v_play->>'rationale',
            COALESCE(v_play->'template_vars', '{}'::jsonb),
            v_play->>'message_preview',
            COALESCE((v_play->>'target_count')::int, 0),
            COALESCE((v_play->>'expected_uptake_pct')::numeric, 0),
            COALESCE((v_play->>'projected_visits')::int, 0),
            COALESCE((v_play->>'projected_revenue')::numeric, 0),
            COALESCE((v_play->>'projected_margin')::numeric, 0),
            COALESCE((v_play->>'used_assumed_cogs')::boolean, FALSE)
        )
        RETURNING id INTO v_play_id;

        v_play_ids_by_order := v_play_ids_by_order || jsonb_build_object(v_play->>'play_order', v_play_id::text);
    END LOOP;

    FOR v_target IN SELECT * FROM jsonb_array_elements(p_targets) LOOP
        INSERT INTO ai.proposal_targets (
            proposal_id, play_id, org_id, customer_id, phone_normalized, display_name,
            trigger_reason, needs_owner_call, idempotency_key
        ) VALUES (
            v_proposal_id,
            (v_play_ids_by_order ->> (v_target->>'play_order'))::uuid,
            v_org_id,
            (v_target->>'customer_id')::uuid,
            v_target->>'phone_normalized',
            v_target->>'display_name',
            v_target->>'trigger_reason',
            COALESCE((v_target->>'needs_owner_call')::boolean, FALSE),
            encode(sha256((v_proposal_id::text || (v_target->>'customer_id'))::bytea), 'hex')
        );
    END LOOP;

    RETURN v_proposal_id;
END;
$$;

COMMENT ON FUNCTION ai.create_proposal(UUID, UUID, TEXT, JSONB, JSONB, JSONB, TIMESTAMPTZ, JSONB, JSONB, UUID) IS
    'Creates proposal + plays + targets atomically. org_id from current_org_id() '
    '(Mode A) or p_service_org_id (Mode B enumeration only, never request input). '
    'Idempotency against a concurrent duplicate is the partial unique index on '
    'ai.proposals, not this function -- a second call for the same open window raises '
    'a unique-violation the caller catches and treats as "reuse the existing proposal."';

REVOKE ALL ON FUNCTION ai.create_proposal(UUID, UUID, TEXT, JSONB, JSONB, JSONB, TIMESTAMPTZ, JSONB, JSONB, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION ai.create_proposal(UUID, UUID, TEXT, JSONB, JSONB, JSONB, TIMESTAMPTZ, JSONB, JSONB, UUID) TO authenticated, ai_worker;

-- ------------------------------------------------------------------------------------
-- SECTION 2 — ai.record_decision
-- ------------------------------------------------------------------------------------
-- Owner accept/reject/edit. Status-guarded (doc 08 §10 step 2: "Status must be
-- AWAITING_APPROVAL and not expired. Status-guarded UPDATE -> a second concurrent
-- approver is a no-op returning 409, not a double send").
--
-- p_verdict is 'APPROVE' | 'REJECT' -- NOT the actual promotion. Approving here sets
-- status = 'APPROVED' and hands off to ai.approve_and_promote (Section 3) as a
-- SEPARATE call from the Python approval flow (E19), because promotion re-runs S5
-- validation on any edited play (doc 08 §10 step 3) and that validation logic already
-- lives in Python (services/rules/), not SQL -- record_decision's job ends at
-- recording the human's verdict, never at re-validating discount caps itself.
CREATE OR REPLACE FUNCTION ai.record_decision(
    p_proposal_id   UUID,
    p_verdict       TEXT,     -- 'APPROVE' | 'REJECT'
    p_reason_code   TEXT DEFAULT NULL,  -- required when p_verdict = 'REJECT'; D-039's fixed enum
    p_edits         JSONB DEFAULT NULL  -- optional per-play edits: [{"play_id":..., "discount_value":...}]
)
RETURNS TABLE (new_status ai.proposal_status)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, ai, pg_temp
AS $$
DECLARE
    v_org_id     UUID := public.current_org_id();
    v_role        TEXT := public.current_role_name();
    v_edit         JSONB;
    v_rows_updated  INT;
BEGIN
    IF v_org_id IS NULL OR v_role IS NULL THEN
        RAISE EXCEPTION 'ai.record_decision requires an authenticated Mode A caller'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_role <> 'OWNER' THEN
        RAISE EXCEPTION 'ai.record_decision: only OWNER may decide a proposal'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_verdict NOT IN ('APPROVE', 'REJECT') THEN
        RAISE EXCEPTION 'ai.record_decision: p_verdict must be APPROVE or REJECT, got %', p_verdict
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_verdict = 'REJECT' AND p_reason_code NOT IN
        ('TOO_DISCOUNTED','WRONG_SERVICE','WRONG_CUSTOMERS','BAD_TIMING','MESSAGE_TONE','TOO_MANY_RECIPIENTS','OTHER')
    THEN
        -- D-039: fixed enum only, never free text. A reason outside the seven codes
        -- is refused here rather than accepted and later misread by the feedback
        -- rules -- catching it at the writer is cheaper than catching it downstream.
        RAISE EXCEPTION 'ai.record_decision: p_reason_code must be one of the fixed D-039 codes, got %', p_reason_code
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF p_edits IS NOT NULL THEN
        FOR v_edit IN SELECT * FROM jsonb_array_elements(p_edits) LOOP
            -- Owner may LOWER a discount, never raise it above max_discount_pct (doc
            -- 08 §10 step 3) -- enforced properly by Python's S5 re-validation before
            -- approve_and_promote runs; this UPDATE just records the requested edit
            -- and flags was_edited_by_owner so the funnel is honest about provenance.
            UPDATE ai.proposal_plays
               SET discount_value = COALESCE((v_edit->>'discount_value')::numeric, discount_value),
                   was_edited_by_owner = TRUE
             WHERE id = (v_edit->>'play_id')::uuid
               AND proposal_id = p_proposal_id;
        END LOOP;
    END IF;

    UPDATE ai.proposals
       SET status = CASE p_verdict WHEN 'APPROVE' THEN 'APPROVED'::ai.proposal_status ELSE 'REJECTED'::ai.proposal_status END,
           decided_by = auth.uid(),
           decided_at = NOW(),
           rejection_reason = CASE WHEN p_verdict = 'REJECT' THEN p_reason_code ELSE NULL END
     WHERE id = p_proposal_id
       AND org_id = v_org_id
       AND status = 'AWAITING_APPROVAL'
       AND expires_at > NOW();

    GET DIAGNOSTICS v_rows_updated = ROW_COUNT;
    IF v_rows_updated = 0 THEN
        -- Doc 08 §10 step 2: a second concurrent approver, or an expired proposal, is
        -- a no-op the caller must read as 409/410 -- never a silent success and never
        -- a double send. Distinguishing "not found", "wrong org", "wrong status" and
        -- "expired" here would need four more queries for a caller that treats them
        -- identically (all four map to "this decision no longer applies"), so one
        -- RAISE covers all four causes.
        RAISE EXCEPTION 'ai.record_decision: proposal % is not AWAITING_APPROVAL (already decided, expired, or not yours)', p_proposal_id
            USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;

    RETURN QUERY SELECT p.status FROM ai.proposals p WHERE p.id = p_proposal_id;
END;
$$;

COMMENT ON FUNCTION ai.record_decision(UUID, TEXT, TEXT, JSONB) IS
    'Owner accept/reject/edit. Status-guarded UPDATE -- a second concurrent approver, '
    'or an expired proposal, raises rather than silently no-opping (doc 08 §10). '
    'p_reason_code is D-039''s fixed seven-code enum, checked here, never free text.';

REVOKE ALL ON FUNCTION ai.record_decision(UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION ai.record_decision(UUID, TEXT, TEXT, JSONB) TO authenticated;

-- ------------------------------------------------------------------------------------
-- SECTION 3 — ai.approve_and_promote
-- ------------------------------------------------------------------------------------
-- The only path that writes public.active_campaigns (D-047). Called by E19
-- (approval.py) AFTER Python has re-run S5 validation on any edited play and
-- re-checked the wallet (doc 08 §10 steps 3-4) -- this function trusts that the
-- caller already validated; it does NOT re-run margin/discount-cap checks itself,
-- because that logic lives in services/rules/ (Python), not duplicated into SQL,
-- per R2 ("one concept, one home"). What this function DOES enforce, because it is
-- the only thing standing between a bug and a real customer-visible campaign, is the
-- STATUS GUARD: it will not promote anything that isn't status = 'APPROVED'.
CREATE OR REPLACE FUNCTION ai.approve_and_promote(p_proposal_id UUID)
RETURNS UUID  -- the new public.active_campaigns.id
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, ai, pg_temp
AS $$
DECLARE
    v_org_id       UUID := public.current_org_id();
    v_role          TEXT := public.current_role_name();
    v_proposal       ai.proposals;
    v_campaign_id      UUID;
    v_play               ai.proposal_plays;
    v_campaign_offer_id    UUID;
BEGIN
    IF v_org_id IS NULL OR v_role <> 'OWNER' THEN
        RAISE EXCEPTION 'ai.approve_and_promote: only an authenticated OWNER may promote a proposal'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT * INTO v_proposal FROM ai.proposals
     WHERE id = p_proposal_id AND org_id = v_org_id AND status = 'APPROVED'
     FOR UPDATE;  -- lock the row for the duration of this promotion

    IF NOT FOUND THEN
        RAISE EXCEPTION 'ai.approve_and_promote: proposal % is not APPROVED (or not yours)', p_proposal_id
            USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;

    UPDATE ai.proposals SET status = 'DISPATCHING' WHERE id = p_proposal_id;

    INSERT INTO public.active_campaigns (org_id, branch_id, name, start_date, end_date, applies_to_all_customers)
    VALUES (
        v_org_id, v_proposal.branch_id,
        'AI: ' || v_proposal.context_mode || ' ' || v_proposal.period_key,
        CURRENT_DATE, CURRENT_DATE + (SELECT max(validity_days) FROM ai.proposal_plays WHERE proposal_id = p_proposal_id),
        FALSE  -- targeted, not all-customers -- target_customer_ids is set per play below
    )
    RETURNING id INTO v_campaign_id;

    FOR v_play IN SELECT * FROM ai.proposal_plays WHERE proposal_id = p_proposal_id ORDER BY play_order LOOP
        INSERT INTO public.campaign_offers (campaign_id, title, discount_type, discount_value, applies_to_all_services)
        VALUES (
            v_campaign_id, v_play.rationale,
            CASE v_play.discount_type WHEN 'PERCENTAGE' THEN 'PERCENTAGE' ELSE 'FLAT' END::offer_discount_type,
            v_play.discount_value,
            (v_play.service_ids = '{}')
        )
        RETURNING id INTO v_campaign_offer_id;

        IF v_play.service_ids <> '{}' THEN
            INSERT INTO public.offer_services (offer_id, catalog_item_id)
            SELECT v_campaign_offer_id, s FROM unnest(v_play.service_ids) s;
        END IF;

        UPDATE ai.proposal_plays SET campaign_id = v_campaign_id, campaign_offer_id = v_campaign_offer_id
         WHERE id = v_play.id;

        -- Mint one offer_token per target of this play (D-045, Mode C pattern).
        -- Generation happens inline here (not via a separate ai.resolve_offer_token
        -- call) because minting and resolving are different operations on the same
        -- table -- Section 5 below defines the generator this INSERT calls.
        INSERT INTO ai.offer_tokens (token, org_id, proposal_target_id, customer_id, expires_at)
        SELECT ai.generate_offer_token(), v_org_id, pt.id, pt.customer_id,
               NOW() + make_interval(days => v_play.validity_days)
          FROM ai.proposal_targets pt
         WHERE pt.play_id = v_play.id AND pt.is_included;
    END LOOP;

    -- active_campaigns is targeted (applies_to_all_customers = FALSE above), so it
    -- needs its own target_customer_ids -- the union of every included target across
    -- every play in this proposal, since public.active_campaigns has one array for
    -- the whole campaign while ai.proposal_targets is per-play.
    UPDATE public.active_campaigns
       SET target_customer_ids = (
           SELECT COALESCE(array_agg(DISTINCT pt.customer_id), '{}')
             FROM ai.proposal_targets pt
             JOIN ai.proposal_plays pp ON pp.id = pt.play_id
            WHERE pp.proposal_id = p_proposal_id AND pt.is_included
       )
     WHERE id = v_campaign_id;

    RETURN v_campaign_id;
END;
$$;

COMMENT ON FUNCTION ai.approve_and_promote(UUID) IS
    'D-047: the ONLY path that writes public.active_campaigns. Trusts that the caller '
    '(app/opportunities/approval.py, E19) already re-ran S5 validation and the wallet '
    'check -- this function''s own enforcement is the status guard (must be APPROVED), '
    'not a duplicate of Python''s margin/discount-cap logic (R2). Sets status = '
    'DISPATCHING; the caller sets DISPATCHED after the bridge call succeeds, using '
    'the owner''s own JWT (D-044) -- this function never calls the bridge itself.';

REVOKE ALL ON FUNCTION ai.approve_and_promote(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION ai.approve_and_promote(UUID) TO authenticated;

-- ------------------------------------------------------------------------------------
-- SECTION 4 — ai.log_contact
-- ------------------------------------------------------------------------------------
-- Appends to the contact ledger (doc 02 §5). Called from BOTH Mode A (a manual send
-- from CustomersPage.tsx, D-014) and Mode B (the automated dispatch path writing one
-- row per sent target) -- same org_id derivation split as create_proposal.
CREATE OR REPLACE FUNCTION ai.log_contact(
    p_branch_id     UUID,
    p_customer_id   UUID,
    p_workflow_code TEXT,
    p_was_manual    BOOLEAN DEFAULT FALSE,
    p_proposal_id   UUID DEFAULT NULL,
    p_play_id       UUID DEFAULT NULL,
    p_offer_code    TEXT DEFAULT NULL,
    p_service_org_id UUID DEFAULT NULL   -- Mode B enumeration only; see Section 1's note
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, ai, pg_temp
AS $$
DECLARE
    v_org_id UUID;
    v_id     UUID;
BEGIN
    v_org_id := public.current_org_id();
    IF v_org_id IS NOT NULL THEN
        IF p_service_org_id IS NOT NULL THEN
            RAISE EXCEPTION 'ai.log_contact: p_service_org_id must be NULL under Mode A'
                USING ERRCODE = 'invalid_parameter_value';
        END IF;
    ELSE
        IF p_service_org_id IS NULL THEN
            RAISE EXCEPTION 'ai.log_contact: no org_id available -- neither a JWT claim nor p_service_org_id was supplied'
                USING ERRCODE = 'insufficient_privilege';
        END IF;
        v_org_id := p_service_org_id;
    END IF;

    INSERT INTO ai.contact_ledger (org_id, branch_id, customer_id, workflow_code, proposal_id, play_id, offer_code, was_manual)
    VALUES (v_org_id, p_branch_id, p_customer_id, p_workflow_code, p_proposal_id, p_play_id, p_offer_code, p_was_manual)
    RETURNING id INTO v_id;

    RETURN v_id;
END;
$$;

COMMENT ON FUNCTION ai.log_contact(UUID, UUID, TEXT, BOOLEAN, UUID, UUID, TEXT, UUID) IS
    'Appends to the contact ledger. D-014: manual sends set was_manual=TRUE but write '
    'here too -- otherwise the ledger lies about what has actually been sent.';

REVOKE ALL ON FUNCTION ai.log_contact(UUID, UUID, TEXT, BOOLEAN, UUID, UUID, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION ai.log_contact(UUID, UUID, TEXT, BOOLEAN, UUID, UUID, TEXT, UUID) TO authenticated, ai_worker;

-- ------------------------------------------------------------------------------------
-- SECTION 5 — Token generator + ai.resolve_offer_token (Mode C)
-- ------------------------------------------------------------------------------------
-- D-045: mirrors 015_receipt_tokens.sql EXACTLY -- same Crockford base32 alphabet
-- minus I/L/O/U (tokens get read aloud and typed from WhatsApp), same
-- collision-retry-not-gamble posture, same anon-callable-resolver /
-- generator-stays-internal split.

CREATE OR REPLACE FUNCTION ai.generate_offer_token()
RETURNS TEXT
LANGUAGE plpgsql
VOLATILE
SET search_path = ai, extensions, pg_temp
AS $$
DECLARE
    v_alphabet CONSTANT TEXT := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    v_token TEXT;
    v_byte INT;
    i INT;
BEGIN
    LOOP
        v_token := '';
        FOR i IN 1..10 LOOP
            v_byte := get_byte(extensions.gen_random_bytes(1), 0);
            v_token := v_token || substr(v_alphabet, (v_byte % 32) + 1, 1);
        END LOOP;
        EXIT WHEN NOT EXISTS (SELECT 1 FROM ai.offer_tokens WHERE token = v_token);
    END LOOP;
    RETURN v_token;
END;
$$;

COMMENT ON FUNCTION ai.generate_offer_token() IS
    'D-045: mirrors public.generate_receipt_token() exactly (015_receipt_tokens.sql). '
    'The generator mints capabilities, so it stays server-side only -- see the REVOKE below.';

REVOKE ALL ON FUNCTION ai.generate_offer_token() FROM PUBLIC, anon, authenticated;

-- GET /o/{token} — the customer tapping the WhatsApp button has no session and never
-- will (Mode C, doc 02 §3). The token IS the authorisation. Returns just enough to
-- render the offer landing page and to let the billing screen's "Apply to this bill"
-- resolve back to a campaign_offer (D-046).
CREATE OR REPLACE FUNCTION ai.resolve_offer_token(p_token TEXT)
RETURNS TABLE (
    customer_id         UUID,
    campaign_offer_id    UUID,
    offer_title           TEXT,
    display_name             TEXT,
    expires_at                  TIMESTAMPTZ,
    already_opened                BOOLEAN
)
LANGUAGE plpgsql
-- VOLATILE, not STABLE: this function WRITES (it stamps first_opened_at below), and
-- Postgres refuses an UPDATE inside a non-volatile function -- "UPDATE is not allowed
-- in a non-volatile function", raised at call time, not at definition time, which is
-- why this was caught by running it as anon rather than by reading it.
-- public.resolve_receipt_token (015) is STABLE precisely because it only reads; the
-- OPENED-stage stamp is what makes this one different, so the volatility marker
-- differs too. Do not "align" it back to STABLE for symmetry with 015.
VOLATILE
SECURITY DEFINER
SET search_path = public, ai, pg_temp
AS $$
DECLARE
    v_row ai.offer_tokens;
BEGIN
    SELECT * INTO v_row FROM ai.offer_tokens t WHERE t.token = p_token AND t.expires_at > NOW();
    IF NOT FOUND THEN
        RETURN;  -- empty result set; no row and no error -- an expired/unknown token
                 -- reads as "nothing to show", never a stack trace to an anonymous caller
    END IF;

    -- doc 08 §11: first_opened_at is the OPENED stage of the six-stage attribution
    -- funnel -- stamped on FIRST resolve only, never overwritten on a repeat tap.
    UPDATE ai.offer_tokens SET first_opened_at = COALESCE(first_opened_at, NOW())
     WHERE token = p_token;

    RETURN QUERY
    SELECT pt.customer_id, pp.campaign_offer_id, pp.rationale, pt.display_name,
           v_row.expires_at, (v_row.first_opened_at IS NOT NULL)
      FROM ai.proposal_targets pt
      JOIN ai.proposal_plays pp ON pp.id = pt.play_id
     WHERE pt.id = v_row.proposal_target_id;
END;
$$;

COMMENT ON FUNCTION ai.resolve_offer_token(TEXT) IS
    'Mode C. The token IS the authorisation -- no session exists or ever will for the '
    'caller. Stamps first_opened_at on first resolve only (doc 08 §11''s OPENED stage). '
    'An unknown/expired token returns an empty result set, never an error.';

REVOKE ALL ON FUNCTION ai.resolve_offer_token(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai.resolve_offer_token(TEXT) TO anon, authenticated;

-- MEASURED, NOT ASSUMED: without USAGE on schema ai, the EXECUTE grant above is
-- unusable -- `SET LOCAL ROLE anon; SELECT ai.resolve_offer_token('...')` fails with
-- "permission denied for schema ai" before the function body is ever entered. Mode C
-- (doc 02 §3) is therefore dead without this line, and the failure is a hard error at
-- the first real customer tap, not something a test of the function-as-owner would
-- catch.
--
-- ai_01 says "deliberately NOT granted: PUBLIC, anon" about schema ai, and that
-- statement is narrowed -- not reversed -- here. What anon gains is name resolution
-- ONLY: it holds zero table privileges in ai (ai_01 grants tables to ai_worker and
-- authenticated exclusively, and RLS is enabled on every table besides), so the sole
-- capability reachable through this USAGE is the one SECURITY DEFINER function granted
-- immediately above. The "unreachable from a browser" property of doc 02 §2 is
-- unaffected, because that property comes from `ai` being absent from Supabase's
-- Exposed-schemas list -- PostgREST will not serve this schema to anyone, with or
-- without this grant.
--
-- The alternative was defining the resolver as public.resolve_offer_token, which would
-- need no ai grant at all and would mirror 015_receipt_tokens.sql's placement even more
-- literally. Rejected because doc 02 §5's function table names `ai.resolve_offer_token`
-- specifically, and an explicit spec beats a stylistic symmetry. Worth re-examining if
-- a future reviewer would rather keep anon entirely out of the ai namespace -- the
-- function body would move unchanged.
GRANT USAGE ON SCHEMA ai TO anon;

-- ------------------------------------------------------------------------------------
-- SECTION 6 — GRANT HYGIENE SWEEP
-- ------------------------------------------------------------------------------------
-- Postgres grants EXECUTE on every new function to PUBLIC by default. ai_01 sets
-- `ALTER DEFAULT PRIVILEGES IN SCHEMA ai REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` as a
-- backstop, but that was MEASURED NOT TO TAKE EFFECT on this database: after ai_02 ran,
-- ai.touch_salon_rulebook still held PUBLIC EXECUTE and pg_default_acl held no row for
-- schema ai at all. (ALTER DEFAULT PRIVILEGES applies per-creating-role and only to
-- objects created afterwards; the exact reason it no-opped here is less important than
-- the fact that relying on it left a real hole.)
--
-- So this sweep is the actual control, not the default-privileges statement. It mirrors
-- 002d_rls_hardening.sql SECTION 4's own "this sweep catches any that were missed and
-- is a no-op where it is already correct" pattern -- the house style this schema was
-- told to match. It runs LAST in the last function-defining migration, so every
-- function in `ai` created by S1-S8 is covered, including the two trigger functions
-- from ai_02 that nothing else revokes.
--
-- ai.resolve_offer_token is re-granted to anon immediately afterwards, because Mode C
-- genuinely needs it (doc 02 §3) and this sweep would otherwise strip the one grant
-- that is supposed to be there.
DO $$
DECLARE
    fn RECORD;
    revoked INT := 0;
BEGIN
    FOR fn IN
        SELECT p.oid::regprocedure AS sig, p.proname
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'ai'
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', fn.sig);
        revoked := revoked + 1;
    END LOOP;
    RAISE NOTICE 'revoked PUBLIC/anon EXECUTE on % function(s) in schema ai', revoked;
END $$;

-- Re-grant the one function that MUST reach an unauthenticated caller (Mode C).
GRANT EXECUTE ON FUNCTION ai.resolve_offer_token(TEXT) TO anon, authenticated;

-- And keep the two-caller functions reachable by their intended roles, since the sweep
-- above revoked from PUBLIC/anon only -- these grants are unchanged by it and are
-- restated here so the file's final grant state is readable in one place rather than
-- inferred by diffing a sweep against five earlier GRANT lines.
GRANT EXECUTE ON FUNCTION ai.create_proposal(UUID, UUID, TEXT, JSONB, JSONB, JSONB, TIMESTAMPTZ, JSONB, JSONB, UUID) TO authenticated, ai_worker;
GRANT EXECUTE ON FUNCTION ai.record_decision(UUID, TEXT, TEXT, JSONB)                                                TO authenticated;
GRANT EXECUTE ON FUNCTION ai.approve_and_promote(UUID)                                                                TO authenticated;
GRANT EXECUTE ON FUNCTION ai.log_contact(UUID, UUID, TEXT, BOOLEAN, UUID, UUID, TEXT, UUID)                           TO authenticated, ai_worker;

-- The trigger functions are called BY the trigger, under the table owner's authority --
-- no role needs EXECUTE on them directly, so they keep nothing after the sweep. That is
-- the correct end state, and it is what the sweep exists to produce.

-- ------------------------------------------------------------------------------------
-- VERIFICATION
-- ------------------------------------------------------------------------------------
-- 1) Every SECURITY DEFINER function here pins search_path -- expect 0 rows:
--      SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--       WHERE n.nspname = 'ai' AND p.prosecdef
--         AND (p.proconfig IS NULL OR NOT EXISTS (
--               SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'));
--
-- 2) None are executable by PUBLIC or anon except resolve_offer_token -- expect 0 rows:
--      SELECT routine_name, grantee FROM information_schema.role_routine_grants
--       WHERE routine_schema='ai' AND grantee IN ('PUBLIC','anon')
--         AND routine_name <> 'resolve_offer_token';
--
-- 3) record_decision refuses a non-owner, refuses a bad verdict, refuses a bad
--    rejection reason, and refuses to re-decide an already-decided proposal -- all
--    four exercised as an OWNER via claims injection, not as the SQL-editor superuser
--    (which bypasses RLS/current_role_name() entirely and would prove nothing).
--
-- 4) approve_and_promote leaves zero rows in public.active_campaigns for any proposal
--    that never reached status = 'APPROVED' -- this is D-047's own test, restated
--    against this specific function.
-- ====================================================================================
