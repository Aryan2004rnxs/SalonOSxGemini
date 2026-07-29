-- ====================================================================================
-- MIGRATION 003a — DISPLAY NAME FIX
-- ====================================================================================
-- Fixes a defect introduced in 001 that put a generic label where the brand name
-- belongs on every public salon page.
--
-- ====================================================================================
-- THE BUG
-- ====================================================================================
-- salon_profiles.display_name is meant to be an OWNER OVERRIDE — used only when the
-- salon wants its public page titled differently from its branch record. 001's
-- get_public_salon_by_slug() reads it as:
--
--     COALESCE(sp.display_name, b.name)
--
-- and the portal then prefers display_name over org_name. But nothing ever populated
-- display_name deliberately, and where it did get set it was seeded from branches.name
-- — which for every salon in this database is the literal string "Main Branch".
--
-- Result: booking.hivance.app/trance-salon rendered
--
--     <h1>Main Branch</h1>          ← instead of "Trance Salon"
--
-- for every single salon. A customer arriving from WhatsApp would see a page titled
-- with a piece of internal bookkeeping.
--
-- ====================================================================================
-- THE FIX — three parts
-- ====================================================================================
--   1. Clear display_name wherever it merely repeats a generic branch label.
--   2. Change get_public_salon_by_slug() to fall back to the ORG name rather than the
--      branch name, so a null display_name yields the brand, not "Main Branch".
--   3. Add a trigger so a generic label can never be written into display_name again.
--
-- Part 2 is the important one: without it, clearing the column just moves the problem,
-- because the RPC's COALESCE would still resolve to b.name.
--
-- HOW TO RUN: whole file, one execution. Idempotent. No locks needed — this touches one
-- column's values and one function body.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — PREFLIGHT
-- ====================================================================================

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'is_generic_branch_label') THEN
        RAISE EXCEPTION 'is_generic_branch_label() missing — run 002c_slug_redesign.sql first.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'get_public_salon_by_slug') THEN
        RAISE EXCEPTION 'get_public_salon_by_slug() missing — run 001_booking_portal.sql first.';
    END IF;
END $$;


-- ====================================================================================
-- SECTION 2 — CLEAR GENERIC DISPLAY NAMES
-- ====================================================================================
-- Reuses is_generic_branch_label() from 002c so the definition of "generic" lives in
-- exactly one place and cannot drift between the slug logic and this.

UPDATE public.salon_profiles
   SET display_name = NULL
 WHERE display_name IS NOT NULL
   AND public.is_generic_branch_label(display_name);

-- Also clear a display_name that is byte-identical to its own branch name: it carries no
-- information the RPC could not derive, and keeping it blocks the org-name fallback.
UPDATE public.salon_profiles sp
   SET display_name = NULL
  FROM public.branches b
 WHERE sp.branch_id = b.id
   AND sp.display_name IS NOT NULL
   AND btrim(lower(sp.display_name)) = btrim(lower(b.name));


-- ====================================================================================
-- SECTION 3 — GUARD AGAINST RECURRENCE
-- ====================================================================================
-- The Salon Setup page (Phase 2) will let owners type a display name. This makes it
-- impossible for "Main Branch" to become a public page title again, whether typed by an
-- owner or written by a future seeding script.

CREATE OR REPLACE FUNCTION public.normalize_display_name()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.display_name IS NOT NULL THEN
        -- Blank or whitespace-only is the same as unset.
        IF btrim(NEW.display_name) = '' THEN
            NEW.display_name := NULL;
        -- A generic label is bookkeeping, not a brand. Silently drop it rather than
        -- raising: the owner's intent was harmless and an error here would block an
        -- otherwise-valid profile save.
        ELSIF public.is_generic_branch_label(NEW.display_name) THEN
            NEW.display_name := NULL;
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_normalize_display_name ON public.salon_profiles;
CREATE TRIGGER trg_normalize_display_name
    BEFORE INSERT OR UPDATE OF display_name ON public.salon_profiles
    FOR EACH ROW EXECUTE FUNCTION public.normalize_display_name();

COMMENT ON COLUMN public.salon_profiles.display_name IS
    'Owner override for the public page title. NULL means "use the organization name". '
    'Generic labels such as "Main Branch" are normalized to NULL by trigger.';


-- ====================================================================================
-- SECTION 4 — REPOINT THE PUBLIC LOOKUP AT THE ORG NAME
-- ====================================================================================
-- Only the two display_name expressions change from 001; every other column is
-- reproduced verbatim so the RETURNS TABLE signature stays identical and the Next.js
-- SalonRow type continues to match.
--
--   was:  COALESCE(sp.display_name, b.name)     → "Main Branch"
--   now:  COALESCE(sp.display_name, o.name)     → "Trance Salon"
--
-- branch_name still returns b.name, so a multi-branch chain can show "Kothrud" as the
-- location label while the title stays the brand.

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
    RETURN QUERY
    SELECT 'BRANCH'::text, b.id, b.org_id, b.slug, o.name, b.name,
           -- ↓ the fix: fall back to the ORG name, not the branch name.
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

    -- Org slug → one row per bookable branch, for the picker page. Here the per-row
    -- title must identify the LOCATION and, critically, must DISTINGUISH the branches
    -- from each other: two rows both labelled "Kothrud" are useless in a picker.
    --
    -- So branch_name is preferred over locality whenever it is specific (not a generic
    -- label like "Main Branch"), because the branch name is unique within an org while
    -- locality is not — a chain can easily have two shops in one neighbourhood.
    RETURN QUERY
    SELECT 'ORG'::text, b.id, b.org_id, o.slug, o.name, b.name,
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

-- Grants match 002d: anon gets nothing, the portal calls this with the service role.
REVOKE ALL ON FUNCTION public.get_public_salon_by_slug(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_public_salon_by_slug(TEXT) TO authenticated;


-- ====================================================================================
-- SECTION 5 — RESULT
-- ====================================================================================

SELECT o.name AS org,
       b.name AS branch_record,
       sp.display_name AS override,
       sp.is_published AS state,
       (SELECT g.display_name FROM public.get_public_salon_by_slug(b.slug) g LIMIT 1)
           AS page_title
  FROM public.branches b
  JOIN public.organizations o ON o.id = b.org_id
  LEFT JOIN public.salon_profiles sp ON sp.branch_id = b.id
 ORDER BY o.name;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1) No generic display names remain — expect 0:
--    SELECT count(*) FROM salon_profiles
--     WHERE display_name IS NOT NULL AND public.is_generic_branch_label(display_name);
--
-- 2) A published salon's page title is now its brand name:
--    SELECT display_name, org_name, branch_name
--      FROM get_public_salon_by_slug('trance-salon');
--    -- expect display_name = 'Trance Salon' (NOT 'Main Branch')
--
-- 3) The guard trigger bites — this must end up NULL, not 'Main Branch':
--    UPDATE salon_profiles SET display_name = 'Main Branch'
--     WHERE branch_id = (SELECT branch_id FROM salon_profiles LIMIT 1);
--    SELECT display_name FROM salon_profiles
--     WHERE branch_id = (SELECT branch_id FROM salon_profiles LIMIT 1);
--
-- 4) A REAL override still works and is respected:
--    UPDATE salon_profiles SET display_name = 'Trance Unisex Studio'
--     WHERE branch_id = '<a-branch-id>';
--    SELECT display_name FROM get_public_salon_by_slug('<that-slug>');
--    -- expect 'Trance Unisex Studio'
