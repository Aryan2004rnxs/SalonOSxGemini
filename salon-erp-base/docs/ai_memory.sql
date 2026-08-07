-- ====================================================================================
-- 🧠 AI COPILOT — LONG-TERM USER MEMORY (structured, RLS-protected)
-- ====================================================================================
-- Stores durable per-user facts/preferences the Hivance AI Copilot remembers across
-- ALL chat threads: commission rules, tone, targets, salon quirks, do-not-disturb, etc.
--
-- Design:
--  • Owned by the user (user_id = auth.uid()); org_id kept for analytics/portability.
--  • One row per (user_id, key) so writes are idempotent upserts (no duplicate facts).
--  • value is JSONB so a fact can be a scalar, object, or list.
--  • RLS mirrors the rest of Hivance: a user only ever sees/edits their own memory.
--    The orchestrator writes through the user's JWT (client_from_state),  so these
--    policies — not the app — are the enforcement boundary.
--  • source distinguishes facts the user explicitly stated  vs. ones the AI inferred,
--    so the UI can show provenance and the user can trust/prune accordingly.
-- ====================================================================================

DO $$ BEGIN
    CREATE TYPE ai_memory_source AS ENUM ('USER_STATED', 'AI_INFERRED');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS public.ai_user_memory (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id      UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    -- Defaults to the caller's auth uid so PostgREST fills it from the JWT on
    -- insert; RLS WITH CHECK still enforces it equals auth.uid() (no spoofing).
    user_id     UUID NOT NULL DEFAULT auth.uid() REFERENCES public.users(id) ON DELETE CASCADE,

    -- Short machine key, e.g. 'commission_rule', 'reply_tone', 'daily_target'.
    key         TEXT NOT NULL,
    -- The remembered value. Scalar/object/array all fit JSONB.
    value       JSONB NOT NULL,
    -- Free-text label the model/user can read back verbatim (keeps recall cheap).
    label       TEXT,

    source      ai_memory_source NOT NULL DEFAULT 'USER_STATED',

    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Idempotent upsert target: re-remembering a key overwrites it.
    UNIQUE (user_id, key)
);

CREATE INDEX IF NOT EXISTS idx_ai_user_memory_user ON public.ai_user_memory (user_id);

-- Keep updated_at fresh on every write.
CREATE OR REPLACE FUNCTION public.touch_ai_user_memory()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END; 
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_touch_ai_user_memory ON public.ai_user_memory;
CREATE TRIGGER trg_touch_ai_user_memory
    BEFORE UPDATE ON public.ai_user_memory
    FOR EACH ROW EXECUTE FUNCTION public.touch_ai_user_memory();

-- ── RLS: a user owns exactly their own memory rows ──────────────────────────────
ALTER TABLE public.ai_user_memory ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users manage their own AI memory" ON public.ai_user_memory;
CREATE POLICY "Users manage their own AI memory" ON public.ai_user_memory FOR ALL
USING (
    user_id = auth.uid()
    AND org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
)
WITH CHECK (
    user_id = auth.uid()
    AND org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
);
