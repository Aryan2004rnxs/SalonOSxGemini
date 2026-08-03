-- ====================================================================================
-- MIGRATION 003b — FIX: BRANCH PICKER LINKS TO THE WRONG SLUG
-- ====================================================================================
-- Bug: in the ORG-slug branch of get_public_salon_by_slug() (introduced in
-- 003a_display_name_fix.sql), the SELECT returns o.slug (the ORG's own slug) as the
-- row's `slug` column instead of b.slug (each branch's own slug).
--
-- BranchPicker.tsx links every location to `/${b.slug}`, so with the bug every branch
-- in a multi-branch org's picker page links back to the SAME org slug — clicking
-- "Baner", "Kothrud", or "Viman Nagar" all just reload the picker page itself.
--
-- This went unnoticed because no multi-branch salon had been PUBLISHED before Texture.
--
-- Only column 4 (`slug`) changes: o.slug -> b.slug. No other column in this branch of
-- the function is touched.
--
-- HOW TO RUN: paste this whole file into the Supabase SQL Editor and run once.
-- Idempotent (CREATE OR REPLACE).
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.get_public_salon_by_slug(p_slug TEXT)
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
) AS $$
BEGIN
    -- Branch slug first: for a single-branch salon, org and branch share a slug
    -- (migration 002c) and the branch must win so the customer lands on the wizard.
    -- Unchanged from 003a.
    RETURN QUERY
    SELECT 'BRANCH'::text, b.id, b.org_id, b.slug, o.name, b.name,
           COALESCE(NULLIF(btrim(sp.display_name), ''), o.name),
           sp.tagline, sp.about,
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
     WHERE b.slug = p_slug
       AND b.is_active IS NOT FALSE
       AND o.is_active IS NOT FALSE
       AND COALESCE(sp.is_published, 'DRAFT') = 'PUBLISHED';

    IF FOUND THEN RETURN; END IF;

    -- Org slug -> one row per bookable branch, for the picker page.
    --
    -- 🔧 THE FIX: `slug` must be b.slug (this branch's own URL), not o.slug (the org's
    -- URL that got us here in the first place). Every other column is unchanged from
    -- 003a.
    RETURN QUERY
    SELECT 'ORG'::text, b.id, b.org_id, b.slug, o.name, b.name,
           COALESCE(
               NULLIF(btrim(sp.display_name), ''),
               CASE WHEN public.is_generic_branch_label(b.name)
                    THEN NULL ELSE NULLIF(btrim(b.name), '') END,
               NULLIF(btrim(sp.locality), ''),
               NULLIF(btrim(sp.city), ''),
               b.name
           ),
           sp.tagline, sp.about,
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
      FROM public.organizations o
      JOIN public.branches b ON b.org_id = o.id AND b.is_active IS NOT FALSE
      LEFT JOIN public.salon_profiles sp ON sp.branch_id = b.id
      LEFT JOIN public.branch_booking_settings bs ON bs.branch_id = b.id
     WHERE o.slug = p_slug
       AND o.is_active IS NOT FALSE
       AND COALESCE(sp.is_published, 'DRAFT') = 'PUBLISHED'
     ORDER BY b.name;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

-- Grants unchanged from 002d/003a — restated because DROP-less CREATE OR REPLACE keeps
-- existing grants anyway, but this documents the intent explicitly.
REVOKE ALL ON FUNCTION public.get_public_salon_by_slug(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_public_salon_by_slug(TEXT) TO authenticated;


-- ====================================================================================
-- VERIFICATION — run after applying
-- ====================================================================================
-- Each row's slug must be that branch's OWN slug, all three different, none equal to
-- the org slug "texture":
--
--   SELECT branch_name, slug FROM get_public_salon_by_slug('texture');
--
-- EXPECTED (3 rows, order may vary):
--   Baner        | texture-baner
--   Kothrud      | texture-kothrud
--   Viman Nagar  | texture-viman-nagar
--
-- BEFORE this fix, all three rows showed slug = 'texture'.
