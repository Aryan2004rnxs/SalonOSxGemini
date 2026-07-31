-- ====================================================================================
-- MIGRATION 007 — UNPUBLISHED BOOKING PAGE PREVIEW
-- ====================================================================================
-- get_public_salon_by_slug() only returns a row when salon_profiles.is_published =
-- 'PUBLISHED' (migration 001, Section 8) — by design, so an unfinished profile is never
-- visible to real customers. That means an owner currently has no way to see their page
-- before going live.
--
-- This migration adds a short-lived, single-branch preview token:
--   1. The owner/manager clicks "Preview" in Booking Setup (hub.hivance.app).
--   2. create_booking_preview_token() mints a random token tied to their branch,
--      expiring in 15 minutes, and requires the same OWNER/MANAGER-of-this-branch check
--      every other write path in this file uses.
--   3. The staff app opens booking.hivance.app/preview/{token}.
--   4. The booking-portal Next.js server calls resolve_booking_preview_token(token),
--      which returns the same shape as get_public_salon_by_slug() but does NOT check
--      is_published — gated only by token validity (correct branch, not expired).
--
-- Blast radius if a token leaked: read-only visibility of one branch's (otherwise
-- unpublished) profile for up to 15 minutes. It grants no booking, write, or auth
-- capability — same trust level as the public page itself, just reachable slightly
-- early. That is deliberately the entire risk surface.
--
-- HOW TO RUN: whole file, one execution. Idempotent.
-- ====================================================================================

-- ====================================================================================
-- SECTION 1 — TABLE
-- ====================================================================================

CREATE TABLE IF NOT EXISTS public.booking_preview_tokens (
    -- hex, not base64: guaranteed URL-safe as a path segment with no version-dependent
    -- encoding behavior, at the cost of a longer token (48 hex chars for 24 random bytes).
    token TEXT PRIMARY KEY DEFAULT encode(extensions.gen_random_bytes(24), 'hex'),
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '15 minutes')
);

CREATE INDEX IF NOT EXISTS idx_booking_preview_tokens_branch ON public.booking_preview_tokens (branch_id);

COMMENT ON TABLE public.booking_preview_tokens IS
    'Short-lived tokens letting an owner/manager preview their unpublished booking page. '
    'Read-only, branch-scoped, 15-minute expiry. See migration 007.';

ALTER TABLE public.booking_preview_tokens ENABLE ROW LEVEL SECURITY;

-- No direct table grants at all: every access goes through the two SECURITY DEFINER
-- functions below, which is the same pattern branch_closures/branch_status_audit use
-- for their RPC-only write paths.
REVOKE ALL ON public.booking_preview_tokens FROM PUBLIC, anon, authenticated;


-- ====================================================================================
-- SECTION 2 — MINT (staff app, authenticated OWNER/MANAGER of the branch)
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.create_booking_preview_token(p_branch_id UUID)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_token TEXT;
BEGIN
    -- Same gate every other branch-scoped write in this project uses (migration 002d).
    PERFORM public.require_branch_role(p_branch_id, ARRAY['OWNER','MANAGER']);

    -- Opportunistic cleanup — this table has no scheduled job, so each mint sweeps
    -- its own expired rows rather than growing unbounded.
    DELETE FROM public.booking_preview_tokens WHERE expires_at < NOW();

    INSERT INTO public.booking_preview_tokens (branch_id, created_by)
    VALUES (p_branch_id, auth.uid())
    RETURNING token INTO v_token;

    RETURN v_token;
END;
$$;

REVOKE ALL ON FUNCTION public.create_booking_preview_token(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_booking_preview_token(UUID) TO authenticated;


-- ====================================================================================
-- SECTION 3 — RESOLVE (booking-portal server, service role — same as get_public_salon_by_slug)
-- ====================================================================================
-- Mirrors get_public_salon_by_slug()'s BRANCH-slug query (migration 001, Section 8)
-- exactly, minus the is_published filter, and returns the token's branch directly
-- instead of resolving a slug — a preview link is never an org-picker page.

CREATE OR REPLACE FUNCTION public.resolve_booking_preview_token(p_token TEXT)
RETURNS TABLE (
    kind TEXT,
    branch_id UUID,
    org_id UUID,
    slug TEXT,
    org_name TEXT,
    branch_name TEXT,
    display_name TEXT,
    tagline TEXT,
    about TEXT,
    salon_type TEXT,
    public_phone TEXT,
    whatsapp_number TEXT,
    address_line1 TEXT,
    address_line2 TEXT,
    landmark TEXT,
    city TEXT,
    state TEXT,
    pincode TEXT,
    latitude NUMERIC,
    longitude NUMERIC,
    google_maps_url TEXT,
    google_rating NUMERIC,
    google_review_count INTEGER,
    google_photos JSONB,
    logo_url TEXT,
    cover_image_url TEXT,
    gallery_urls JSONB,
    brand_color TEXT,
    instagram_url TEXT,
    facebook_url TEXT,
    website_url TEXT,
    amenities TEXT[],
    is_booking_enabled BOOLEAN,
    cancellation_policy TEXT,
    require_otp BOOLEAN,
    max_advance_days INTEGER,
    slot_interval_minutes INTEGER
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_branch_id UUID;
BEGIN
    SELECT bpt.branch_id INTO v_branch_id
      FROM public.booking_preview_tokens bpt
     WHERE bpt.token = p_token
       AND bpt.expires_at > NOW();

    IF NOT FOUND THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT 'BRANCH'::text, b.id, b.org_id, b.slug, o.name, b.name,
           COALESCE(sp.display_name, b.name), sp.tagline, sp.about,
           COALESCE(b.salon_type::text, o.salon_type::text),
           sp.public_phone, sp.whatsapp_number,
           sp.address_line1, sp.address_line2, sp.landmark, sp.city, sp.state, sp.pincode,
           sp.latitude, sp.longitude, sp.google_maps_url,
           sp.google_rating, sp.google_review_count, sp.google_photos,
           sp.logo_url, sp.cover_image_url, sp.gallery_urls, sp.brand_color,
           sp.instagram_url, sp.facebook_url, sp.website_url, sp.amenities,
           COALESCE(bs.is_booking_enabled, TRUE), bs.cancellation_policy,
           COALESCE(bs.require_otp, TRUE), COALESCE(bs.max_advance_days, 14),
           COALESCE(bs.slot_interval_minutes, 30)
      FROM public.branches b
      JOIN public.organizations o ON o.id = b.org_id
      LEFT JOIN public.salon_profiles sp ON sp.branch_id = b.id
      LEFT JOIN public.branch_booking_settings bs ON bs.branch_id = b.id
     WHERE b.id = v_branch_id
       AND b.is_active IS NOT FALSE
       AND o.is_active IS NOT FALSE;
END;
$$;

-- Deliberately NOT granted to anon: the booking-portal calls this with the service role
-- (same as every other lookup in src/lib/salon.ts), so a browser can never invoke it
-- directly even with a stolen token — it would still need the service key.
REVOKE ALL ON FUNCTION public.resolve_booking_preview_token(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_booking_preview_token(TEXT) TO authenticated, service_role;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
--   SELECT create_booking_preview_token('<a branch id you own>');
--   SELECT * FROM resolve_booking_preview_token('<token returned above>');
--   -- Expect the same row shape get_public_salon_by_slug returns, even if that branch's
--   -- salon_profiles.is_published = 'DRAFT'.
