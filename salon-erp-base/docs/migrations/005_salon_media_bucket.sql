-- ====================================================================================
-- MIGRATION 005 — SALON MEDIA STORAGE BUCKET
-- ====================================================================================
-- Creates the `salon-media` Storage bucket the Booking Setup page (hub.hivance.app)
-- uploads logos, cover photos, and gallery images to, and locks it down with RLS.
--
-- Path convention: {branch_id}/{purpose}-{timestamp}.{ext}
--   e.g. 4fa0815b-.../cover-1731000000000.jpg
--
-- The branch_id prefix is what makes per-branch RLS possible: storage.objects has no
-- branch_id column of its own, so policies match on `(storage.foldername(name))[1]`
-- (the first path segment) against the branches the caller may write to.
--
-- HOW TO RUN: whole file, one execution. Idempotent.
-- ====================================================================================

-- ====================================================================================
-- SECTION 1 — THE BUCKET
-- ====================================================================================
-- Public bucket: booking.hivance.app is a public storefront, so salon photos MUST be
-- readable by anonymous customers. Public here means "readable by URL", not "writable
-- by anyone" — writes are still gated by the policies below.

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'salon-media', 'salon-media', TRUE,
    5242880,  -- 5 MB, matching MAX_IMAGE_BYTES in bookingSetupService.ts
    ARRAY['image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO UPDATE
    SET file_size_limit = EXCLUDED.file_size_limit,
        allowed_mime_types = EXCLUDED.allowed_mime_types;


-- ====================================================================================
-- SECTION 2 — RLS ON storage.objects FOR THIS BUCKET
-- ====================================================================================
-- Storage RLS runs against the same JWT app_metadata claims as every other policy in
-- this project (see migrations 001/002d), so the rules mirror them exactly:
--   READ   — public (the booking portal and anon browsers need this)
--   WRITE  — OWNER anywhere in their org; MANAGER only for their own branch
--   DELETE — same as write

DROP POLICY IF EXISTS "Public read salon media" ON storage.objects;
CREATE POLICY "Public read salon media" ON storage.objects FOR SELECT
USING (bucket_id = 'salon-media');

DROP POLICY IF EXISTS "Owner and manager upload salon media" ON storage.objects;
CREATE POLICY "Owner and manager upload salon media" ON storage.objects FOR INSERT
TO authenticated
WITH CHECK (
    bucket_id = 'salon-media'
    AND EXISTS (
        SELECT 1 FROM public.branches b
         -- objects.name is qualified explicitly: branches ALSO has a `name` column,
         -- and Postgres will silently resolve the bare identifier to whichever table
         -- is in the innermost scope (branches) rather than erroring on the ambiguity.
         -- That bug shipped once already here — see the migration header note below.
         WHERE b.id::text = (storage.foldername(objects.name))[1]
           AND b.org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
           AND (
               auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
               OR (
                   auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER'
                   AND b.id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
               )
           )
    )
);

DROP POLICY IF EXISTS "Owner and manager update salon media" ON storage.objects;
CREATE POLICY "Owner and manager update salon media" ON storage.objects FOR UPDATE
TO authenticated
USING (
    bucket_id = 'salon-media'
    AND EXISTS (
        SELECT 1 FROM public.branches b
         WHERE b.id::text = (storage.foldername(objects.name))[1]
           AND b.org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
           AND (
               auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
               OR (
                   auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER'
                   AND b.id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
               )
           )
    )
);

DROP POLICY IF EXISTS "Owner and manager delete salon media" ON storage.objects;
CREATE POLICY "Owner and manager delete salon media" ON storage.objects FOR DELETE
TO authenticated
USING (
    bucket_id = 'salon-media'
    AND EXISTS (
        SELECT 1 FROM public.branches b
         WHERE b.id::text = (storage.foldername(objects.name))[1]
           AND b.org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
           AND (
               auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
               OR (
                   auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER'
                   AND b.id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
               )
           )
    )
);


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1) Bucket exists and is public:
--    SELECT id, public, file_size_limit, allowed_mime_types FROM storage.buckets
--     WHERE id = 'salon-media';
--
-- 2) Four policies present:
--    SELECT policyname, cmd FROM pg_policies
--     WHERE tablename = 'objects' AND schemaname = 'storage'
--       AND policyname LIKE '%salon media%' ORDER BY cmd;
--
-- 3) Positive control — as an OWNER, uploading to your own branch's folder must
--    succeed; as STAFF, or to another org's branch folder, it must be denied. Easiest
--    verified from the app: Settings → Booking Setup → Media, upload a cover photo.
