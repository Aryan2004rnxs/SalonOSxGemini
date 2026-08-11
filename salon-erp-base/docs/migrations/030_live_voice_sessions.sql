-- ====================================================================================
-- MIGRATION 030 — A REAL CAP ON LIVE VOICE SESSIONS
-- ====================================================================================
-- WHY THIS TABLE EXISTS
-- ====================================================================================
-- The Gemini Live API bills per second of audio in and out, and it is being handed to every
-- staff member in a salon paying ₹199/month. One stylist who leaves a session open, or who
-- enjoys talking to it, can cost more than the plan earns.
--
-- The obvious guard is a counter in the orchestrator process. That guard is decorative: Cloud
-- Run runs with min-instances 0 and scales horizontally, so an in-memory counter resets on
-- every cold start and is per-instance besides. A cap that resets when the container does is
-- not a cap, and shipping one is worse than shipping none — it reads as protection in code
-- review and provides none in production.
--
-- So the counter lives in Postgres, and the check and the increment happen in one transaction
-- behind a per-user advisory lock (see claim_live_voice_session below), which is what actually
-- makes two phones racing unable to both pass a cap of one. A count-then-insert without the
-- lock would not: at READ COMMITTED both callers see the same pre-insert count.
--
-- ====================================================================================
-- WHAT IS AND ISN'T RECORDED
-- ====================================================================================
-- One row per session STARTED — user, org, branch, timestamp. Deliberately not: the audio,
-- the transcript, or anything the person said. This table answers "how many" and nothing else,
-- because a voice log of staff asking about their own pay is a thing we should not hold.
--
-- Rows are never updated on session end. A session that starts and is abandoned still counts
-- against the cap, which is the correct incentive: the cost is incurred on connect.
--
-- HOW TO RUN: whole file, one execution. Idempotent.
-- ====================================================================================

CREATE TABLE IF NOT EXISTS public.ai_live_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES public.branches(id) ON DELETE SET NULL,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.ai_live_sessions IS
    'One row per Gemini Live voice session started, for rate limiting only. Holds no audio and '
    'no transcript. Migration 030.';

-- The only query shape: count this user's rows since a cutoff.
CREATE INDEX IF NOT EXISTS idx_live_sessions_user_started
    ON public.ai_live_sessions (user_id, started_at DESC);

ALTER TABLE public.ai_live_sessions ENABLE ROW LEVEL SECURITY;

-- No policies at all. Nothing reads or writes this table except the SECURITY DEFINER function
-- below, so RLS enabled with zero policies is exactly right: a client asking directly gets
-- nothing, and cannot delete its own rows to reset its own cap.


CREATE OR REPLACE FUNCTION public.claim_live_voice_session(p_max_per_day INTEGER)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_uid    UUID := auth.uid();
    v_org    UUID := public.current_org_id();
    v_branch UUID := public.current_branch_id();
    v_tz     TEXT;
    v_since  TIMESTAMPTZ;
    v_used   INTEGER;
BEGIN
    IF v_uid IS NULL OR v_org IS NULL THEN
        RAISE EXCEPTION 'NO CONTEXT: call set_user_context() first.';
    END IF;

    -- The salon's own day, not UTC's. A cap that resets at 05:30 IST would hand a fresh
    -- allowance to anyone still on the counter at the end of a late shift.
    v_tz := public.org_timezone(v_org, v_branch);
    v_since := (date_trunc('day', NOW() AT TIME ZONE v_tz)) AT TIME ZONE v_tz;

    -- Serialise per user for the rest of this transaction.
    --
    -- The count-and-insert CTE below is NOT sufficient on its own, and it is worth being
    -- explicit about why: at READ COMMITTED, two concurrent calls each take their snapshot
    -- before the other commits, so both see the same pre-insert count and both insert. A cap
    -- of one would admit two. The window is small, but "small" is not a guarantee and the thing
    -- being guarded is a bill.
    --
    -- The lock is keyed on the user id, so two different staff members never wait on each
    -- other, and it is released automatically at commit — no unlock path to forget.
    PERFORM pg_advisory_xact_lock(hashtextextended(v_uid::text, 0));

    -- Data-modifying CTEs always execute, even when nothing references them, so `ins` runs
    -- despite only `used` being selected from.
    WITH used AS (
        SELECT count(*)::int AS n
          FROM public.ai_live_sessions s
         WHERE s.user_id = v_uid
           AND s.started_at >= v_since
    ), ins AS (
        INSERT INTO public.ai_live_sessions (user_id, org_id, branch_id)
        SELECT v_uid, v_org, v_branch FROM used WHERE used.n < GREATEST(p_max_per_day, 0)
        RETURNING 1
    )
    SELECT used.n INTO v_used FROM used;

    IF v_used >= GREATEST(p_max_per_day, 0) THEN
        RETURN jsonb_build_object(
            'allowed', false,
            'used', v_used,
            'limit', p_max_per_day
        );
    END IF;

    RETURN jsonb_build_object(
        'allowed', true,
        'used', v_used + 1,
        'limit', p_max_per_day
    );
END;
$fn$;

COMMENT ON FUNCTION public.claim_live_voice_session(INTEGER) IS
    'Atomically checks and records one voice-session start for the caller against a per-salon-day '
    'cap. Returns {allowed, used, limit}. The cap must live here rather than in the orchestrator: '
    'Cloud Run min-instances 0 means an in-process counter resets on every cold start. Migration 030.';

REVOKE ALL ON FUNCTION public.claim_live_voice_session(INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_live_voice_session(INTEGER) TO authenticated;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- As a signed-in session (not the SQL editor's service role — this reads auth.uid()):
--
-- 1. The cap counts and then bites:
--
--      SELECT public.claim_live_voice_session(2);   -- {"allowed": true,  "used": 1, "limit": 2}
--      SELECT public.claim_live_voice_session(2);   -- {"allowed": true,  "used": 2, "limit": 2}
--      SELECT public.claim_live_voice_session(2);   -- {"allowed": false, "used": 2, "limit": 2}
--
--    Note the third call does NOT insert a row — a refused session must not consume allowance
--    it was never granted:
--
--      SELECT count(*) FROM public.ai_live_sessions WHERE user_id = auth.uid();  -- expect 2
--
-- 2. A cap of 0 refuses everything (this is how you kill the feature for one abusive user
--    without a deploy):
--
--      SELECT public.claim_live_voice_session(0);   -- {"allowed": false, ...}
--
-- 3. The table is unreachable directly, so nobody can reset their own allowance:
--
--      SELECT count(*) FROM public.ai_live_sessions;   -- expect 0 rows (RLS, no policies)
--      DELETE FROM public.ai_live_sessions;            -- expect DELETE 0
--
-- 4. Clean up after testing:
--
--      -- as service role
--      DELETE FROM public.ai_live_sessions WHERE started_at > NOW() - interval '1 hour';
-- ====================================================================================
