-- ====================================================================================
-- MIGRATION 038 — GIVE BACK A VOICE SESSION THAT NEVER STARTED
-- ====================================================================================
-- THE BUG
-- ====================================================================================
-- Tapping the mic spends a voice session from the daily allowance BEFORE the browser has
-- opened its WebSocket to Gemini. app/live.py:mint_live_token calls claim_session() first,
-- deliberately, so that a refused user never ends up holding a usable credential — that part
-- is right and stays.
--
-- What was missing is the other half. If the Live session then fails to start at all — Gemini
-- refuses the setup, the model in the locked constraints is not available to that key, the
-- microphone prompt is declined, the token's start window lapses — the ledger row stays. The
-- salon has been charged for a conversation that produced no audio, no answer and no Gemini
-- bill.
--
-- On the FULL plan that is six taps (AI_LIMIT_FULL_VOICE_DAY=6), so a voice feature that is
-- broken for any reason at all reads to the owner as "you have reached your limit" after four
-- or five attempts, on a feature they have never once heard speak. That is what was reported.
--
-- ====================================================================================
-- WHAT THIS ADDS
-- ====================================================================================
-- 1. claim_ai_usage now returns the ledger row's id. Same signature, same behaviour, one extra
--    key in the JSONB — so nothing that already calls it needs to change.
-- 2. release_ai_usage(kind, ledger_id) deletes exactly that row, and only if it belongs to the
--    caller and is recent.
--
-- The invariant being restored: a session that never reached `setupComplete` cost Google
-- nothing, so it must not cost the salon a slot.
--
-- ====================================================================================
-- THIS AMENDS A STATED RULE FROM 031. READ THAT FIRST.
-- ====================================================================================
-- Migration 031 says, above ai_usage_ledger's (deliberately absent) policies:
--
--     "Only the SECURITY DEFINER function below writes it, and nothing in the app reads it —
--      so a user cannot delete their own rows to reset their own allowance."
--
-- That is still the rule. The table still has RLS on and still has no policies, so no client can
-- touch it directly; the only thing that changes is that there is now a second SECURITY DEFINER
-- function, and it can delete. So the sentence needs one clause added: a user cannot delete their
-- own rows, EXCEPT one row they were just handed the id of, of the kind it was claimed as, inside
-- ten minutes.
--
-- That exception is what section 2's four extra predicates exist to bound, and the reason it is
-- worth having is below.
--
-- ====================================================================================
-- WHY RELEASE BY ID AND NOT "THE MOST RECENT ONE"
-- ====================================================================================
-- Because "undo my last session" is a quota reset with extra steps. A client — buggy or
-- otherwise — could hold three good sessions in five minutes and then call release three
-- times, and the ledger would have no way to tell those from three failed starts.
--
-- Keyed by id, a release can only ever remove the one row that the matching claim wrote, and
-- only once: the second call finds nothing and reports released=false. The id is handed to the
-- browser by /api/ai/live-token, which is the only party that could legitimately know a session
-- never started.
--
-- The 10-minute window is the belt to that braces. It stops a client from banking ids over a
-- day and cashing them in at closing time. Ten minutes is generous on purpose — the token lives
-- 2 minutes and a session is capped at 45 seconds, so a real release happens within about
-- three.
--
-- ====================================================================================
-- THE ONE RISK
-- ====================================================================================
-- A client that lies. Nothing here can verify that a session really failed; it can only bound
-- what a false claim is worth, which is one slot per real claim, inside ten minutes, for the
-- caller's own user id.
--
-- That is the same trust boundary voice already has and cannot escape: the browser holds a real
-- Live credential for two minutes, and the 45-second session cap is enforced by a setTimeout in
-- liveVoiceService.ts. Cost control here assumes a non-hostile client running our own bundle —
-- what the ledger defends against is a runaway loop and an unpayable bill, not a salon owner
-- reverse-engineering the WebSocket protocol.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Requires migration 031.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — CLAIM, NOW SAYING WHICH ROW IT WROTE
-- ====================================================================================
-- Byte-for-byte migration 031's function apart from `RETURNING id INTO v_ledger_id` and the
-- extra key on the success path. Refusals deliberately do NOT carry a ledger_id, because a
-- refusal writes no row — there is nothing to give back.

CREATE OR REPLACE FUNCTION public.claim_ai_usage(
    p_kind               TEXT,
    p_user_daily_limit   INTEGER,
    p_org_monthly_limit  INTEGER,
    p_est_cost_paise     INTEGER DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_uid        UUID := auth.uid();
    v_org        UUID := public.current_org_id();
    v_branch     UUID := public.current_branch_id();
    v_tz         TEXT;
    v_day_start  TIMESTAMPTZ;
    v_month_start TIMESTAMPTZ;
    v_user_used  INTEGER;
    v_org_used   INTEGER;
    v_ledger_id  UUID;
BEGIN
    IF v_uid IS NULL OR v_org IS NULL THEN
        RAISE EXCEPTION 'NO CONTEXT: call set_user_context() first.';
    END IF;
    IF p_kind NOT IN ('chat', 'voice_session', 'image') THEN
        RAISE EXCEPTION 'Unknown usage kind %.', p_kind;
    END IF;

    -- Lock on the ORG, not the user. See migration 031 for why.
    PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text, 0));

    v_tz := public.org_timezone(v_org, v_branch);
    v_day_start   := (date_trunc('day',   NOW() AT TIME ZONE v_tz)) AT TIME ZONE v_tz;
    v_month_start := (date_trunc('month', NOW() AT TIME ZONE v_tz)) AT TIME ZONE v_tz;

    SELECT count(*)::int INTO v_user_used
      FROM public.ai_usage_ledger l
     WHERE l.user_id = v_uid AND l.kind = p_kind AND l.created_at >= v_day_start;

    SELECT count(*)::int INTO v_org_used
      FROM public.ai_usage_ledger l
     WHERE l.org_id = v_org AND l.kind = p_kind AND l.created_at >= v_month_start;

    IF p_user_daily_limit >= 0 AND v_user_used >= p_user_daily_limit THEN
        RETURN jsonb_build_object(
            'allowed', false, 'reason', 'user_daily',
            'user_used', v_user_used, 'user_limit', p_user_daily_limit,
            'org_used', v_org_used,  'org_limit', p_org_monthly_limit
        );
    END IF;

    IF p_org_monthly_limit >= 0 AND v_org_used >= p_org_monthly_limit THEN
        RETURN jsonb_build_object(
            'allowed', false, 'reason', 'org_monthly',
            'user_used', v_user_used, 'user_limit', p_user_daily_limit,
            'org_used', v_org_used,  'org_limit', p_org_monthly_limit
        );
    END IF;

    INSERT INTO public.ai_usage_ledger (org_id, branch_id, user_id, kind, units, est_cost_paise)
    VALUES (v_org, v_branch, v_uid, p_kind, 1, GREATEST(COALESCE(p_est_cost_paise, 0), 0))
    RETURNING id INTO v_ledger_id;

    RETURN jsonb_build_object(
        'allowed', true, 'reason', 'ok',
        'user_used', v_user_used + 1, 'user_limit', p_user_daily_limit,
        'org_used', v_org_used + 1,   'org_limit', p_org_monthly_limit,
        -- Handed to the caller so a claim for something that then never happened can be undone
        -- by id rather than by recency. See section 2.
        'ledger_id', v_ledger_id
    );
END;
$fn$;

COMMENT ON FUNCTION public.claim_ai_usage(TEXT, INTEGER, INTEGER, INTEGER) IS
    'Atomically checks a per-user-daily and a per-org-monthly ceiling for one AI action and '
    'records it, returning the ledger row id so an action that never happened can be released. '
    'Behind an org-level advisory lock because the monthly ceiling is shared. Limits are passed '
    'in from app/ratelimit.py, not stored here. Migration 031, amended by 038.';

REVOKE ALL ON FUNCTION public.claim_ai_usage(TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_ai_usage(TEXT, INTEGER, INTEGER, INTEGER) TO authenticated;


-- ====================================================================================
-- SECTION 2 — RELEASE
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.release_ai_usage(
    p_kind      TEXT,
    p_ledger_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_uid     UUID := auth.uid();
    v_org     UUID := public.current_org_id();
    v_deleted INTEGER;
BEGIN
    IF v_uid IS NULL OR v_org IS NULL THEN
        RAISE EXCEPTION 'NO CONTEXT: call set_user_context() first.';
    END IF;

    -- Same lock as the claim, so a release and a concurrent claim in the same salon serialise
    -- rather than reading each other's half-written counts.
    PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text, 0));

    -- Every predicate here is load-bearing:
    --   id       — one specific claim, so this can never be a general "undo my last N".
    --   user_id  — you can only release your own, even inside your own salon.
    --   org_id   — and only in the salon you are currently standing in.
    --   kind     — a voice release cannot quietly refund a chat turn or an image.
    --   recency  — ids cannot be banked and cashed in later.
    DELETE FROM public.ai_usage_ledger l
     WHERE l.id         = p_ledger_id
       AND l.user_id    = v_uid
       AND l.org_id     = v_org
       AND l.kind       = p_kind
       AND l.created_at >= NOW() - INTERVAL '10 minutes';

    GET DIAGNOSTICS v_deleted = ROW_COUNT;

    -- released=false is a normal answer, not an error: a second release for the same session,
    -- or one that arrives after the window, has nothing to do and should not fail a teardown
    -- path in the browser.
    RETURN jsonb_build_object('released', v_deleted > 0);
END;
$fn$;

COMMENT ON FUNCTION public.release_ai_usage(TEXT, UUID) IS
    'Removes one ai_usage_ledger row claimed for an action that then never happened — a voice '
    'session that never reached setupComplete. Restricted to the calling user, the current org, '
    'a matching kind, and the last 10 minutes. Migration 038.';

REVOKE ALL ON FUNCTION public.release_ai_usage(TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_ai_usage(TEXT, UUID) TO authenticated;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- Structural, safe to run as the SQL editor's service role:

DO $verify$
DECLARE
    v_claim   INTEGER;
    v_release INTEGER;
BEGIN
    SELECT count(*) INTO v_claim
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'claim_ai_usage';

    SELECT count(*) INTO v_release
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'release_ai_usage';

    IF v_claim <> 1 THEN
        RAISE EXCEPTION 'Expected exactly one claim_ai_usage, found %. A second overload would '
                        'mean PostgREST picks one at random.', v_claim;
    END IF;
    IF v_release <> 1 THEN
        RAISE EXCEPTION 'release_ai_usage was not created (found %).', v_release;
    END IF;

    RAISE NOTICE '038 OK: claim_ai_usage amended, release_ai_usage created.';
END;
$verify$;

-- ====================================================================================
-- POST-RUN SANITY CHECKS — as a SIGNED-IN session, not the service role
-- ====================================================================================
-- These read auth.uid(), so they only mean anything from the app or an authenticated client.
--
-- 1. A claim now says which row it wrote:
--
--      SELECT public.claim_ai_usage('voice_session', 6, 150, 13);
--      -- expect: allowed true, ledger_id <uuid>
--
-- 2. Releasing it gives the slot back, and only once:
--
--      SELECT public.release_ai_usage('voice_session', '<that uuid>');  -- released true
--      SELECT public.release_ai_usage('voice_session', '<that uuid>');  -- released false
--
-- 3. It refuses to refund the wrong kind. Claim a chat turn, then try to release it as voice:
--
--      SELECT public.claim_ai_usage('chat', 100, 2000, 12);
--      SELECT public.release_ai_usage('voice_session', '<the chat uuid>');  -- released false
--
-- 4. And the row is really gone rather than just uncounted (service role):
--
--      SELECT kind, count(*) FROM public.ai_usage_ledger
--       WHERE created_at > NOW() - INTERVAL '1 hour' GROUP BY kind;
-- ====================================================================================
