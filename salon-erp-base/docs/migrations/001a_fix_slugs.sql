-- ====================================================================================
-- MIGRATION 001a — SLUG REPAIR
-- ====================================================================================
-- Fixes slugs produced by the first version of 001, which had two defects:
--
--   1. ORDERING. Organizations were slugged before branches. Because both share one
--      global URL namespace, the org claimed "hair-lounge" and its only branch — the
--      page customers actually book — was pushed to "hair-lounge-2".
--
--   2. APOSTROPHES. slugify() turned every non-alphanumeric run into a hyphen, so
--      "Rocky's Salon" became "rocky-s-salon" instead of "rockys-salon".
--
-- Also ignores generic branch labels ("Main Branch") that add nothing to a URL.
--
-- BEFORE                      AFTER
--   hair-lounge-2         →     hair-lounge
--   rocky-s-salon-2       →     rockys-salon
--   swamini-beauty-salon-2 →    swamini-beauty-salon
--
-- SAFE TO RUN ONLY IF NO SLUG HAS BEEN PUBLISHED YET. Once a customer-facing link
-- exists, changing a slug breaks it — add a slug_redirects table instead.
-- Run the whole file in one execution.
-- ====================================================================================

-- ------------------------------------------------------------------------------------
-- 1. Patch slugify() — delete apostrophes, expand "&" to "and".
-- ------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.slugify(input TEXT)
RETURNS TEXT AS $$
DECLARE cleaned TEXT;
BEGIN
    IF input IS NULL OR btrim(input) = '' THEN RETURN NULL; END IF;
    cleaned := regexp_replace(lower(public.unaccent_safe(input)), '[''’‘`"]', '', 'g');
    cleaned := replace(cleaned, '&', ' and ');
    RETURN btrim(
        regexp_replace(
            regexp_replace(cleaned, '[^a-z0-9]+', '-', 'g'),
            '(^-+|-+$)', '', 'g'
        ),
        '-'
    );
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- ------------------------------------------------------------------------------------
-- 2. Patch the branch trigger to skip generic branch labels.
-- ------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auto_assign_branch_slug()
RETURNS TRIGGER AS $$
DECLARE
    org_name TEXT;
    sibling_count INT;
BEGIN
    IF NEW.slug IS NULL THEN
        SELECT name INTO org_name FROM public.organizations WHERE id = NEW.org_id;
        SELECT count(*) INTO sibling_count FROM public.branches WHERE org_id = NEW.org_id;

        IF sibling_count = 0
           OR public.slugify(NEW.name) IN
              ('main-branch','main','branch','head-office','hq','default','primary','store','shop','outlet')
        THEN
            NEW.slug := public.generate_unique_slug(COALESCE(org_name, NEW.name), NULL, NEW.id);
        ELSE
            NEW.slug := public.generate_unique_slug(COALESCE(org_name, '') || '-' || NEW.name, NULL, NEW.id);
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ------------------------------------------------------------------------------------
-- 3. Show what we're about to change (inspect this output).
-- ------------------------------------------------------------------------------------
SELECT 'BEFORE' AS stage, o.name AS org, b.name AS branch,
       b.slug AS branch_slug, o.slug AS org_slug
  FROM public.branches b
  JOIN public.organizations o ON o.id = b.org_id
 ORDER BY o.name;

-- ------------------------------------------------------------------------------------
-- 4. Clear and re-derive every slug, branches first.
-- ------------------------------------------------------------------------------------
DO $$
DECLARE r RECORD;
BEGIN
    -- Wipe both namespaces so re-derivation sees no stale occupants. Partial unique
    -- indexes are declared WHERE slug IS NOT NULL, so NULLs never collide.
    UPDATE public.branches      SET slug = NULL;
    UPDATE public.organizations SET slug = NULL;

    -- PASS 1 — branches get first claim on the clean slug.
    FOR r IN
        SELECT b.id, b.name AS branch_name, o.name AS org_name,
               (SELECT count(*) FROM public.branches b2 WHERE b2.org_id = b.org_id) AS sibling_count
          FROM public.branches b
          JOIN public.organizations o ON o.id = b.org_id
         ORDER BY b.created_at
    LOOP
        IF r.sibling_count = 1
           OR public.slugify(r.branch_name) IN
              ('main-branch','main','branch','head-office','hq','default','primary','store','shop','outlet')
        THEN
            UPDATE public.branches
               SET slug = public.generate_unique_slug(r.org_name, NULL, r.id)
             WHERE id = r.id;
        ELSE
            UPDATE public.branches
               SET slug = public.generate_unique_slug(r.org_name || '-' || r.branch_name, NULL, r.id)
             WHERE id = r.id;
        END IF;
    END LOOP;

    -- PASS 2 — organizations.
    FOR r IN SELECT id, name FROM public.organizations ORDER BY created_at LOOP
        UPDATE public.organizations
           SET slug = public.generate_unique_slug(r.name, r.id, NULL)
         WHERE id = r.id;
    END LOOP;
END $$;

-- ------------------------------------------------------------------------------------
-- 5. Result.
-- ------------------------------------------------------------------------------------
SELECT 'AFTER' AS stage, o.name AS org, b.name AS branch,
       b.slug AS branch_slug, o.slug AS org_slug,
       'booking.hivance.app/' || b.slug AS public_url
  FROM public.branches b
  JOIN public.organizations o ON o.id = b.org_id
 ORDER BY o.name;

-- ------------------------------------------------------------------------------------
-- 6. Assertions — both must return 0.
-- ------------------------------------------------------------------------------------
SELECT count(*) AS branches_missing_slug FROM public.branches      WHERE slug IS NULL;
SELECT count(*) AS orgs_missing_slug     FROM public.organizations WHERE slug IS NULL;

-- Any branch slug still ending in -N means two salons share a brand name. Verify these
-- are genuinely different businesses:
SELECT b.slug, o.name AS org, b.name AS branch
  FROM public.branches b JOIN public.organizations o ON o.id = b.org_id
 WHERE b.slug ~ '-[0-9]+$'
 ORDER BY b.slug;
