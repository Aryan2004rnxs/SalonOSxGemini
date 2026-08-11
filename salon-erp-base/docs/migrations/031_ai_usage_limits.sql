-- ====================================================================================
-- MIGRATION 031 — AI USAGE LIMITS (and it supersedes 030)
-- ====================================================================================
-- THE EXPOSURE THIS CLOSES
-- ====================================================================================
-- /api/ai/chat has no limit of any kind today. Any holder of a valid token can loop it, and
-- every iteration runs a real model turn: roughly ₹0.12 of Gemini per call at current rates,
-- and one of only twenty Cloud Run concurrency slots for its duration. So an unattended script
-- is simultaneously a bill and an outage — real users get timeouts while it runs.
--
-- Image generation is likewise uncapped at about ₹3.40 per image.
--
-- Voice is worse, because Live bills per second of audio AND re-bills the entire conversation
-- on every turn ("the Session Context Window includes new tokens plus all accumulated tokens
-- from previous turns"). Cost therefore grows with roughly the square of session length.
--
-- ====================================================================================
-- WHY THIS REPLACES MIGRATION 030
-- ====================================================================================
-- 030 built ai_live_sessions + claim_live_voice_session for voice alone. Two overlapping
-- counters is one too many: the second one anybody adds will disagree with the first, and the
-- interesting question is never "how much voice" but "how much has this salon cost us".
--
-- So this migration generalises it to a single ledger covering chat, voice and images, and
-- section 4 drops 030's table and function. **You do not need to run 030.** If you already did,
-- run this one and it cleans up after it.
--
-- ====================================================================================
-- TWO CEILINGS, AND WHY BOTH
-- ====================================================================================
-- A per-user daily cap alone is not a budget. It multiplies by headcount — a salon with six
-- staff can cost six times what you modelled, and you would only find out from the Google bill.
-- A per-org monthly ceiling is the number that actually bounds what a ₹199 subscription can
-- cost you, so both are checked and the tighter one wins.
--
-- The limits themselves are passed in by the caller rather than stored here. They belong in
-- app/ratelimit.py where they sit next to the per-plan table and can be tuned with an env var
-- instead of a migration — model prices move, and re-deploying SQL to change a number is how a
-- limit ends up permanently wrong.
--
-- ====================================================================================
-- WHAT IS RECORDED
-- ====================================================================================
-- Who, what kind, how many units, and an estimated cost in paise. Deliberately NOT recorded:
-- the prompt, the reply, the transcript, or anything a person said. This table answers "how
-- much" and nothing else.
--
-- est_cost_paise is an estimate written by the caller, not a real invoice. It exists so you can
-- ask "which salons are unprofitable" before the bill arrives rather than after.
--
-- HOW TO RUN: whole file, one execution. Idempotent.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — THE LEDGER
-- ====================================================================================

CREATE TABLE IF NOT EXISTS public.ai_usage_ledger (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES public.branches(id) ON DELETE SET NULL,
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,

    -- 'chat' | 'voice_session' | 'image'. Text, not an enum, on purpose: adding a fourth kind
    -- should be a code change, not a migration on a live table.
    kind TEXT NOT NULL,
    units NUMERIC NOT NULL DEFAULT 1,
    -- Caller's estimate at the time. Nullable so a caller that cannot estimate still records.
    est_cost_paise INTEGER,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT ai_usage_kind_known CHECK (kind IN ('chat', 'voice_session', 'image'))
);

COMMENT ON TABLE public.ai_usage_ledger IS
    'One row per billable AI action, for rate limiting and cost attribution. Holds no prompt, '
    'no reply and no transcript. Supersedes ai_live_sessions (migration 030). Migration 031.';

-- Both queries the claim function runs: this user today, and this org this month.
CREATE INDEX IF NOT EXISTS idx_ai_usage_user_kind_time
    ON public.ai_usage_ledger (user_id, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_usage_org_kind_time
    ON public.ai_usage_ledger (org_id, kind, created_at DESC);

ALTER TABLE public.ai_usage_ledger ENABLE ROW LEVEL SECURITY;

-- Deliberately no policies. Only the SECURITY DEFINER function below writes it, and nothing in
-- the app reads it — so a user cannot delete their own rows to reset their own allowance. Read
-- it as service role when you want to know what a salon costs.


-- ====================================================================================
-- SECTION 2 — CLAIM
-- ====================================================================================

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
BEGIN
    IF v_uid IS NULL OR v_org IS NULL THEN
        RAISE EXCEPTION 'NO CONTEXT: call set_user_context() first.';
    END IF;
    IF p_kind NOT IN ('chat', 'voice_session', 'image') THEN
        RAISE EXCEPTION 'Unknown usage kind %.', p_kind;
    END IF;

    -- Lock on the ORG, not the user.
    --
    -- The org-monthly ceiling is a shared counter, so two staff in the same salon genuinely do
    -- race on it — a per-user lock would leave that ceiling as leaky as no lock at all. One lock
    -- covering both checks also avoids the deadlock a user-lock-then-org-lock pair invites.
    -- Salons are small and this work is sub-millisecond, so serialising per salon costs nothing.
    PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text, 0));

    -- The salon's own clock decides when "today" and "this month" start. A UTC day boundary
    -- would hand a fresh allowance to anyone still working at 05:30 IST.
    v_tz := public.org_timezone(v_org, v_branch);
    v_day_start   := (date_trunc('day',   NOW() AT TIME ZONE v_tz)) AT TIME ZONE v_tz;
    v_month_start := (date_trunc('month', NOW() AT TIME ZONE v_tz)) AT TIME ZONE v_tz;

    SELECT count(*)::int INTO v_user_used
      FROM public.ai_usage_ledger l
     WHERE l.user_id = v_uid AND l.kind = p_kind AND l.created_at >= v_day_start;

    SELECT count(*)::int INTO v_org_used
      FROM public.ai_usage_ledger l
     WHERE l.org_id = v_org AND l.kind = p_kind AND l.created_at >= v_month_start;

    -- A limit of 0 means "not available on this plan" and refuses everything. Negative is
    -- treated as unlimited, which is the escape hatch for your own testing.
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

    -- Recorded only once both ceilings pass, so a refused call never consumes allowance it was
    -- not granted.
    INSERT INTO public.ai_usage_ledger (org_id, branch_id, user_id, kind, units, est_cost_paise)
    VALUES (v_org, v_branch, v_uid, p_kind, 1, GREATEST(COALESCE(p_est_cost_paise, 0), 0));

    RETURN jsonb_build_object(
        'allowed', true, 'reason', 'ok',
        'user_used', v_user_used + 1, 'user_limit', p_user_daily_limit,
        'org_used', v_org_used + 1,   'org_limit', p_org_monthly_limit
    );
END;
$fn$;

COMMENT ON FUNCTION public.claim_ai_usage(TEXT, INTEGER, INTEGER, INTEGER) IS
    'Atomically checks a per-user-daily and a per-org-monthly ceiling for one AI action and '
    'records it. Behind an org-level advisory lock because the monthly ceiling is shared. '
    'Limits are passed in from app/ratelimit.py, not stored here. Migration 031.';

REVOKE ALL ON FUNCTION public.claim_ai_usage(TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_ai_usage(TEXT, INTEGER, INTEGER, INTEGER) TO authenticated;


-- ====================================================================================
-- SECTION 3 — WHAT A SALON HAS COST YOU
-- ====================================================================================
-- Service-role only (no RLS policy grants access). The one query you actually want when a
-- Google bill looks wrong.

CREATE OR REPLACE VIEW public.ai_usage_monthly AS
SELECT
    l.org_id,
    o.name AS org_name,
    date_trunc('month', l.created_at) AS month,
    l.kind,
    count(*)                                        AS actions,
    count(DISTINCT l.user_id)                       AS users,
    COALESCE(sum(l.est_cost_paise), 0) / 100.0      AS est_cost_rupees
  FROM public.ai_usage_ledger l
  JOIN public.organizations o ON o.id = l.org_id
 GROUP BY l.org_id, o.name, date_trunc('month', l.created_at), l.kind;

COMMENT ON VIEW public.ai_usage_monthly IS
    'Estimated AI spend per salon per month per kind. Estimates from the caller, not invoices. '
    'Migration 031.';


-- ====================================================================================
-- SECTION 4 — RETIRE MIGRATION 030
-- ====================================================================================
-- Safe whether or not 030 was ever applied. Voice now claims through claim_ai_usage, so the
-- old single-purpose counter would just be a second source of truth nobody updates.

DROP FUNCTION IF EXISTS public.claim_live_voice_session(INTEGER);
DROP TABLE IF EXISTS public.ai_live_sessions;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- As a signed-in session (NOT the SQL editor's service role — this reads auth.uid()):
--
-- 1. The per-user daily ceiling counts, then bites, and a refusal consumes nothing:
--
--      SELECT public.claim_ai_usage('chat', 2, 100, 12);   -- allowed, user_used 1
--      SELECT public.claim_ai_usage('chat', 2, 100, 12);   -- allowed, user_used 2
--      SELECT public.claim_ai_usage('chat', 2, 100, 12);   -- {"allowed":false,"reason":"user_daily"}
--
--    then as service role:
--      SELECT count(*) FROM public.ai_usage_ledger WHERE kind='chat';   -- expect exactly 2
--
-- 2. The org monthly ceiling wins even when the daily one has room:
--
--      SELECT public.claim_ai_usage('chat', 999, 2, 12);   -- {"reason":"org_monthly"} once at 2
--
-- 3. Kinds are counted separately — burning chat must not block voice:
--
--      SELECT public.claim_ai_usage('voice_session', 4, 40, 35);  -- allowed
--
-- 4. A zero limit refuses everything (how you switch a feature off for one salon without a deploy):
--
--      SELECT public.claim_ai_usage('image', 0, 0, 0);     -- {"allowed":false}
--
-- 5. The ledger is unreachable from a client, so nobody can reset their own allowance:
--
--      SELECT count(*) FROM public.ai_usage_ledger;   -- expect 0 rows (RLS, no policies)
--      DELETE FROM public.ai_usage_ledger;            -- expect DELETE 0
--
-- 6. 030's objects are gone:
--
--      SELECT to_regclass('public.ai_live_sessions');                  -- expect NULL
--      SELECT count(*) FROM pg_proc WHERE proname='claim_live_voice_session';  -- expect 0
--
-- 7. Cost report (as service role):
--
--      SELECT * FROM public.ai_usage_monthly ORDER BY month DESC, est_cost_rupees DESC;
--
-- 8. Clean up test rows (as service role):
--
--      DELETE FROM public.ai_usage_ledger WHERE created_at > NOW() - interval '1 hour';
-- ====================================================================================
