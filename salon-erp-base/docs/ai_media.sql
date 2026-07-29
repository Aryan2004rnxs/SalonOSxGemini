-- ====================================================================================
-- 🖼️  AI COPILOT — MEDIA (uploads + AI-generated images), org-isolated via RLS
-- ====================================================================================
-- Backs Phase A of the AI Copilot: users attach photos to the chat, and the copilot
-- generates/edits marketing images (posters, social posts). Two kinds of file live in
-- ONE private bucket, distinguished by the `kind` column on this metadata table:
--   • UPLOAD    — a photo the user pushed straight from the browser (client → Storage).
--   • GENERATED — an image the orchestrator produced with Gemini and wrote back
--                 (Cloud Run → Storage) while acting AS the user (their JWT).
--
-- Security model (identical boundary to the rest of Hivance — Postgres RLS, not app code):
--   • The bucket is PRIVATE. Nothing is ever served by public URL; the client mints a
--     short-lived SIGNED url per render, and signing itself is gated by the read policy.
--   • Every object key is prefixed with the owning org:
--         ai-media/{org_id}/{user_id}/{yyyy}/{mm}/{uuid}.{ext}
--     so the FIRST path folder IS the tenant. Storage policies compare that folder to the
--     caller's org_id claim — a file physically cannot be read/written across salons.
--   • Reads are whole-org (a manager should see the poster a stylist made in a shared
--     thread), matching the "Strict Org Isolation via JWT" pattern on catalog_items.
--     WRITES/deletes are restricted to the row's own author (user_id = auth.uid()).
--
-- Retention: indefinite for now. `created_at`, `session_id`, `kind`, and `status` are all
-- present so a future scheduled purge (orphaned/ FAILED rows, old GENERATED with no
-- session) can be added WITHOUT a migration — see the note near the bottom.
-- ====================================================================================

DO $$ BEGIN
    CREATE TYPE ai_media_kind AS ENUM ('UPLOAD', 'GENERATED');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
    CREATE TYPE ai_media_status AS ENUM ('PENDING', 'READY', 'FAILED');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- ── The private bucket ──────────────────────────────────────────────────────────────
-- 10 MB per object; only still-image types the chat and Gemini both accept. Idempotent:
-- ON CONFLICT lets this migration re-run safely and also repair limits on an existing bucket.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'ai-media',
    'ai-media',
    FALSE,
    10485760, -- 10 MB
    ARRAY['image/png', 'image/jpeg', 'image/webp']
)
ON CONFLICT (id) DO UPDATE
    SET public             = EXCLUDED.public,
        file_size_limit    = EXCLUDED.file_size_limit,
        allowed_mime_types = EXCLUDED.allowed_mime_types;

-- ── Metadata table ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.ai_media (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id       UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    -- Branch that produced the media. Nullable (owner sessions may have no branch), and
    -- stored so read access can be tightened to branch level later without a migration.
    branch_id    UUID REFERENCES public.branches(id) ON DELETE SET NULL,
    -- Author. Defaults to the caller's uid so PostgREST fills it from the JWT; the write
    -- policy still enforces it equals auth.uid() (no spoofing another member).
    user_id      UUID NOT NULL DEFAULT auth.uid() REFERENCES public.users(id) ON DELETE CASCADE,

    -- ADK chat thread (session) this media belongs to. NULL while an upload is staged in
    -- the composer before the message is sent; set once it's attached to a turn.
    session_id   TEXT,

    kind         ai_media_kind   NOT NULL,
    status       ai_media_status NOT NULL DEFAULT 'READY',

    -- Exact object key inside the ai-media bucket. UNIQUE so one row ⇔ one object.
    storage_path TEXT NOT NULL UNIQUE,
    mime_type    TEXT NOT NULL,
    bytes        BIGINT,
    width        INT,
    height       INT,

    -- GENERATED only: the prompt used, and (for edits) the upload it was derived from.
    prompt          TEXT,
    source_media_id UUID REFERENCES public.ai_media(id) ON DELETE SET NULL,

    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Sidebar/history lookups are always "this thread's media within my org".
CREATE INDEX IF NOT EXISTS idx_ai_media_org_session ON public.ai_media (org_id, session_id);
-- Supports a future retention sweep over old rows.
CREATE INDEX IF NOT EXISTS idx_ai_media_created ON public.ai_media (created_at);

-- ── RLS on the metadata table ───────────────────────────────────────────────────────
ALTER TABLE public.ai_media ENABLE ROW LEVEL SECURITY;

-- READ: any member of the same org (shared threads are collaborative).
DROP POLICY IF EXISTS "ai_media read (own org)" ON public.ai_media;
CREATE POLICY "ai_media read (own org)" ON public.ai_media FOR SELECT
USING (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid);

-- INSERT: into your own org, as yourself.
DROP POLICY IF EXISTS "ai_media insert (own org, self)" ON public.ai_media;
CREATE POLICY "ai_media insert (own org, self)" ON public.ai_media FOR INSERT
WITH CHECK (
    org_id  = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND user_id = auth.uid()
);

-- UPDATE/DELETE: only your own rows (for status flips + future owner-driven cleanup).
DROP POLICY IF EXISTS "ai_media modify (own rows)" ON public.ai_media;
CREATE POLICY "ai_media modify (own rows)" ON public.ai_media FOR UPDATE
USING (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid AND user_id = auth.uid())
WITH CHECK (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid AND user_id = auth.uid());

DROP POLICY IF EXISTS "ai_media delete (own rows)" ON public.ai_media;
CREATE POLICY "ai_media delete (own rows)" ON public.ai_media FOR DELETE
USING (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid AND user_id = auth.uid());

-- ── RLS on the physical objects (storage.objects) ────────────────────────────────────
-- These are the ultimate enforcement: even a signed-URL request is evaluated against them.
-- storage.foldername(name) splits the key on '/', 1-indexed:
--   [1] = org_id, [2] = user_id, then yyyy/mm/uuid.ext

-- READ: whole org — the first folder must equal the caller's org.
DROP POLICY IF EXISTS "ai-media read (own org)" ON storage.objects;
CREATE POLICY "ai-media read (own org)" ON storage.objects FOR SELECT
USING (
    bucket_id = 'ai-media'
    AND (storage.foldername(name))[1] = (auth.jwt() -> 'app_metadata' ->> 'org_id')
);

-- INSERT: into your own org's folder AND your own user subfolder.
DROP POLICY IF EXISTS "ai-media insert (own org, own folder)" ON storage.objects;
CREATE POLICY "ai-media insert (own org, own folder)" ON storage.objects FOR INSERT
WITH CHECK (
    bucket_id = 'ai-media'
    AND (storage.foldername(name))[1] = (auth.jwt() -> 'app_metadata' ->> 'org_id')
    AND (storage.foldername(name))[2] = auth.uid()::text
);

-- DELETE: only objects you authored (own org + own subfolder). Enables future cleanup.
DROP POLICY IF EXISTS "ai-media delete (own folder)" ON storage.objects;
CREATE POLICY "ai-media delete (own folder)" ON storage.objects FOR DELETE
USING (
    bucket_id = 'ai-media'
    AND (storage.foldername(name))[1] = (auth.jwt() -> 'app_metadata' ->> 'org_id')
    AND (storage.foldername(name))[2] = auth.uid()::text
);

-- ====================================================================================
-- RETENTION SEAM (not enabled now): a Cloud Scheduler cron can later call an endpoint
-- that deletes objects + rows where e.g. status = 'FAILED', OR (kind = 'GENERATED' AND
-- session_id IS NULL AND created_at < now() - interval '90 days'). Everything it needs
-- (created_at, session_id, kind, status) is already indexed above.
-- ====================================================================================
