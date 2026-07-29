-- ====================================================================================
-- MIGRATION 002c — SLUG REDESIGN: SHARED NAMESPACE + BRANDABLE CONFLICT RESOLUTION
-- ====================================================================================
-- Part 3. Renumbering note: Google integrations move to 003, availability v2 to 004.
--
--   001   booking portal core            ✅
--   001a  slug repair                    ✅
--   002a  profile columns                ✅
--   002b  closures + audit               ✅
--   002c  slug redesign                  ← THIS FILE
--   002d  RLS hardening                  ← next
--   003   google integrations + outbox
--   004   get_branch_availability() v2
--
-- HOW TO RUN: whole file, one execution, other SQL tabs closed. Idempotent.
--
-- ====================================================================================
-- THE BUG BEING FIXED
-- ====================================================================================
-- Current state after 001a:
--
--   org "Hair lounge"  → org_slug    "hair-lounge-2"   ← ugly, and pointless
--   its only branch    → branch_slug "hair-lounge"     ← correct
--
-- Root cause: 001's generate_unique_slug() treats orgs and branches as ONE global
-- namespace (it checks both tables), but the unique indexes are PER TABLE. So a
-- single-branch salon's org was forced off its own brand name by its own branch —
-- two rows describing the same physical salon fighting over one string.
--
-- ====================================================================================
-- THE CORRECTED MODEL
-- ====================================================================================
-- An org and ITS OWN branches may share a slug. Different orgs may never collide.
--
--   Single-branch salon
--     org.slug    = "hair-lounge"
--     branch.slug = "hair-lounge"     ← identical, intentional
--     /hair-lounge → resolves to the BRANCH (get_public_salon_by_slug tries branch
--                    first), so the customer lands straight on the booking wizard.
--
--   Multi-branch chain
--     org.slug    = "glow-studio"              → branch picker page
--     branch.slug = "glow-studio-kothrud"      → books directly
--                   "glow-studio-baner"
--
-- Conflict resolution is BRANDABLE, not numeric. A bare "-2" tells a customer nothing
-- and looks broken on a poster. We qualify with real geography instead, and only fall
-- back to a number when every geographic qualifier is exhausted.
--
--   ORG conflict ladder     brand → brand-city → brand-locality → brand-state → brand-N
--     "trance-salon" taken → "trance-salon-pune" → "trance-salon-kothrud" → ...
--
--   BRANCH conflict ladder  brand-locality → brand-locality-city
--                           → brand-locality-pincode → brand-locality-N
--     Two different "Trance Salon" businesses both in Kothrud:
--       first  → "trance-salon-kothrud"
--       second → "trance-salon-kothrud-pune"  (or -411038 if same city)
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — PREFLIGHT
-- ====================================================================================

DO $$
DECLARE missing TEXT[] := ARRAY[]::TEXT[];
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema='public' AND table_name='salon_profiles'
                      AND column_name='locality') THEN
        missing := array_append(missing, 'salon_profiles.locality (run 002a)');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'slugify') THEN
        missing := array_append(missing, 'function slugify() (run 001)');
    END IF;
    IF array_length(missing, 1) > 0 THEN
        RAISE EXCEPTION E'Prerequisites missing: %.', array_to_string(missing, ', ');
    END IF;
END $$;

-- Fixed lock order, as established in 002a/002b.
LOCK TABLE public.branches, public.salon_profiles, public.organizations
    IN ACCESS EXCLUSIVE MODE;


-- ====================================================================================
-- SECTION 2 — AVAILABILITY PRIMITIVE
-- ====================================================================================
-- Replaces the all-or-nothing check inside 001's generate_unique_slug().
--
-- p_for_org_id is the key addition: when set, a collision with THAT org's own row (or
-- with a branch belonging to it) does not count as a conflict. That is what lets a
-- single-branch salon use one clean slug for both rows.

CREATE OR REPLACE FUNCTION public.slug_is_available(
    p_candidate TEXT,
    p_for_org_id UUID DEFAULT NULL,      -- treat this org's own rows as non-conflicting
    p_exclude_org_id UUID DEFAULT NULL,  -- ignore this org row (it is the one being updated)
    p_exclude_branch_id UUID DEFAULT NULL
)
RETURNS BOOLEAN AS $$
BEGIN
    IF p_candidate IS NULL OR p_candidate = '' THEN
        RETURN FALSE;
    END IF;

    -- Never allow a route-shadowing slug.
    IF EXISTS (SELECT 1 FROM public.reserved_slugs WHERE slug = p_candidate) THEN
        RETURN FALSE;
    END IF;

    -- Conflict with another ORG's slug?
    IF EXISTS (
        SELECT 1 FROM public.organizations o
         WHERE o.slug = p_candidate
           AND (p_exclude_org_id IS NULL OR o.id <> p_exclude_org_id)
           AND (p_for_org_id     IS NULL OR o.id <> p_for_org_id)
    ) THEN
        RETURN FALSE;
    END IF;

    -- Conflict with a branch belonging to a DIFFERENT org?
    IF EXISTS (
        SELECT 1 FROM public.branches b
         WHERE b.slug = p_candidate
           AND (p_exclude_branch_id IS NULL OR b.id <> p_exclude_branch_id)
           AND (p_for_org_id        IS NULL OR b.org_id <> p_for_org_id)
    ) THEN
        RETURN FALSE;
    END IF;

    RETURN TRUE;
END;
$$ LANGUAGE plpgsql STABLE;

COMMENT ON FUNCTION public.slug_is_available(TEXT, UUID, UUID, UUID) IS
    'Slug availability across the shared org+branch namespace. p_for_org_id exempts that '
    'org''s own rows, allowing a single-branch salon to share one slug.';


-- ====================================================================================
-- SECTION 3 — BRANDABLE SLUG BUILDER
-- ====================================================================================
-- Walks an ordered ladder of qualifiers and returns the first available combination.
-- Numeric suffixes are the LAST resort, not the first.

CREATE OR REPLACE FUNCTION public.build_brandable_slug(
    p_base TEXT,                      -- brand, or brand-locality for a branch
    p_qualifiers TEXT[],              -- ordered geographic fallbacks: city, locality, state, pincode
    p_for_org_id UUID DEFAULT NULL,
    p_exclude_org_id UUID DEFAULT NULL,
    p_exclude_branch_id UUID DEFAULT NULL
)
RETURNS TEXT AS $$
DECLARE
    v_base TEXT;
    v_qual TEXT;
    v_candidate TEXT;
    v_counter INT := 2;
BEGIN
    v_base := public.slugify(p_base);
    IF v_base IS NULL OR v_base = '' THEN
        v_base := 'salon';
    END IF;
    v_base := left(v_base, 60);

    -- Tier 1: the bare base. Always preferred.
    IF public.slug_is_available(v_base, p_for_org_id, p_exclude_org_id, p_exclude_branch_id) THEN
        RETURN v_base;
    END IF;

    -- Tier 2: base + each geographic qualifier, in the caller's order.
    IF p_qualifiers IS NOT NULL THEN
        FOREACH v_qual IN ARRAY p_qualifiers LOOP
            CONTINUE WHEN v_qual IS NULL OR btrim(v_qual) = '';

            v_candidate := public.slugify(v_qual);
            CONTINUE WHEN v_candidate IS NULL OR v_candidate = '';

            -- Skip a qualifier already present in the base ("trance-salon-kothrud" +
            -- "kothrud" would give "trance-salon-kothrud-kothrud").
            CONTINUE WHEN v_base = v_candidate
                       OR v_base LIKE '%-' || v_candidate
                       OR v_base LIKE v_candidate || '-%'
                       OR v_base LIKE '%-' || v_candidate || '-%';

            v_candidate := left(v_base || '-' || v_candidate, 70);
            IF public.slug_is_available(v_candidate, p_for_org_id, p_exclude_org_id, p_exclude_branch_id) THEN
                RETURN v_candidate;
            END IF;
        END LOOP;
    END IF;

    -- Tier 3: numeric. Only reached when geography cannot disambiguate.
    LOOP
        v_candidate := v_base || '-' || v_counter;
        IF public.slug_is_available(v_candidate, p_for_org_id, p_exclude_org_id, p_exclude_branch_id) THEN
            RETURN v_candidate;
        END IF;
        v_counter := v_counter + 1;
        EXIT WHEN v_counter > 200;
    END LOOP;

    -- Pathological fallback: guaranteed unique.
    RETURN v_base || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6);
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION public.build_brandable_slug(TEXT, TEXT[], UUID, UUID, UUID) IS
    'Ladder: bare base → base+geography → base+number. Prefers brandable over numeric.';


-- ====================================================================================
-- SECTION 4 — GENERIC BRANCH LABELS
-- ====================================================================================
-- Centralized so the trigger, the resolver, and future callers cannot drift apart.
-- "Main Branch" contributes nothing to a URL and must never become a slug component.

CREATE OR REPLACE FUNCTION public.is_generic_branch_label(p_name TEXT)
RETURNS BOOLEAN AS $$
    SELECT public.slugify(COALESCE(p_name, '')) IN (
        'main-branch','main','branch','head-office','ho','hq','default','primary',
        'store','shop','outlet','salon','centre','center','unit',
        'branch-1','branch-2','branch-3','main-store','flagship'
    );
$$ LANGUAGE sql IMMUTABLE;


-- ====================================================================================
-- SECTION 5 — THE RESOLVER
-- ====================================================================================
-- Single source of truth for slugs. Recomputes every slug for one org: the org slug and
-- each of its branch slugs, consistently.
--
-- Rules:
--   1 branch  → org.slug == branch.slug (clean brand name)
--   N branches → org.slug = clean brand; each branch = brand-locality
--   Conflicts resolved via the brandable ladder in Section 3.
--
-- p_force is required to change an already-PUBLISHED branch slug, because a live slug
-- appears in WhatsApp links already sent to customers.

CREATE OR REPLACE FUNCTION public.resolve_org_slugs(
    p_org_id UUID,
    p_force BOOLEAN DEFAULT FALSE
)
RETURNS TABLE (
    entity TEXT,
    entity_id UUID,
    old_slug TEXT,
    new_slug TEXT,
    changed BOOLEAN
) AS $$
DECLARE
    v_org RECORD;
    v_branch RECORD;
    v_branch_count INT;
    v_org_slug TEXT;
    v_new TEXT;
    v_base TEXT;
    v_quals TEXT[];
BEGIN
    SELECT o.id, o.name, o.slug INTO v_org
      FROM public.organizations o WHERE o.id = p_org_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'organization % not found', p_org_id;
    END IF;

    SELECT count(*) INTO v_branch_count
      FROM public.branches WHERE org_id = p_org_id AND is_active IS NOT FALSE;

    -- ---------------------------------------------------------------------------
    -- 1. ORG SLUG — clean brand name. Geography only if another org took it.
    -- ---------------------------------------------------------------------------
    -- Qualifiers drawn from the org's own branches (a chain's HQ city).
    SELECT array_agg(DISTINCT q) FILTER (WHERE q IS NOT NULL AND btrim(q) <> '')
      INTO v_quals
      FROM (
          SELECT sp.city AS q FROM public.salon_profiles sp
            JOIN public.branches b ON b.id = sp.branch_id
           WHERE b.org_id = p_org_id
          UNION ALL
          SELECT sp.locality FROM public.salon_profiles sp
            JOIN public.branches b ON b.id = sp.branch_id
           WHERE b.org_id = p_org_id
          UNION ALL
          SELECT sp.state FROM public.salon_profiles sp
            JOIN public.branches b ON b.id = sp.branch_id
           WHERE b.org_id = p_org_id
      ) s;

    v_org_slug := public.build_brandable_slug(
        v_org.name, v_quals,
        p_org_id,        -- own rows don't conflict
        p_org_id,        -- exclude the org row being updated
        NULL
    );

    entity := 'organization'; entity_id := v_org.id;
    old_slug := v_org.slug;   new_slug := v_org_slug;
    changed  := (v_org.slug IS DISTINCT FROM v_org_slug);
    IF changed THEN
        UPDATE public.organizations SET slug = v_org_slug WHERE id = p_org_id;
    END IF;
    RETURN NEXT;

    -- ---------------------------------------------------------------------------
    -- 2. BRANCH SLUGS
    -- ---------------------------------------------------------------------------
    FOR v_branch IN
        SELECT b.id, b.name, b.slug,
               sp.locality, sp.city, sp.state, sp.pincode,
               COALESCE(sp.is_published, 'DRAFT') AS is_published
          FROM public.branches b
          LEFT JOIN public.salon_profiles sp ON sp.branch_id = b.id
         WHERE b.org_id = p_org_id
         ORDER BY b.created_at
    LOOP
        IF v_branch.is_published = 'PUBLISHED' AND NOT p_force THEN
            -- Live slug: leave it alone. Report it so the caller sees it was skipped.
            entity := 'branch'; entity_id := v_branch.id;
            old_slug := v_branch.slug; new_slug := v_branch.slug; changed := FALSE;
            RETURN NEXT;
            CONTINUE;
        END IF;

        IF v_branch_count <= 1 THEN
            -- SINGLE BRANCH → share the org's clean slug exactly.
            v_new := v_org_slug;
            -- Only re-derive if something else legitimately holds it.
            IF NOT public.slug_is_available(v_new, p_org_id, NULL, v_branch.id) THEN
                v_new := public.build_brandable_slug(
                    v_org.name,
                    ARRAY[v_branch.locality, v_branch.city, v_branch.state, v_branch.pincode],
                    p_org_id, NULL, v_branch.id);
            END IF;
        ELSE
            -- MULTI-BRANCH → brand-locality, falling back through geography.
            -- Prefer locality; use branch name only when it is not a generic label.
            v_base := v_org.name || '-' || COALESCE(
                NULLIF(btrim(COALESCE(v_branch.locality, '')), ''),
                CASE WHEN public.is_generic_branch_label(v_branch.name)
                     THEN NULL ELSE v_branch.name END,
                NULLIF(btrim(COALESCE(v_branch.city, '')), ''),
                ''
            );
            -- If no locality at all, base collapses to the brand + trailing hyphen;
            -- slugify trims it, and the ladder then disambiguates numerically.
            v_quals := ARRAY[v_branch.city, v_branch.state, v_branch.pincode];

            v_new := public.build_brandable_slug(
                v_base, v_quals, p_org_id, NULL, v_branch.id);
        END IF;

        entity := 'branch'; entity_id := v_branch.id;
        old_slug := v_branch.slug; new_slug := v_new;
        changed  := (v_branch.slug IS DISTINCT FROM v_new);
        IF changed THEN
            UPDATE public.branches SET slug = v_new WHERE id = v_branch.id;
        END IF;
        RETURN NEXT;
    END LOOP;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION public.resolve_org_slugs(UUID, BOOLEAN) IS
    'Recompute org + branch slugs for one org. Single-branch orgs share one slug. '
    'Skips PUBLISHED branches unless forced.';


-- ====================================================================================
-- SECTION 6 — DROP THE PER-TABLE UNIQUE INDEXES, ADD A CROSS-TABLE GUARANTEE
-- ====================================================================================
-- The per-table unique indexes from 001 stay useful (no two orgs share a slug, no two
-- branches share a slug), and they do NOT block org==branch sharing since they are
-- separate indexes. So they are kept as-is.
--
-- What was missing is the CROSS-table rule: a slug must not be held by org A and by a
-- branch of org B. Enforced by trigger, since a CHECK cannot see another table.

CREATE OR REPLACE FUNCTION public.enforce_slug_namespace()
RETURNS TRIGGER AS $$
DECLARE v_org_id UUID;
BEGIN
    IF NEW.slug IS NULL THEN
        RETURN NEW;
    END IF;

    IF EXISTS (SELECT 1 FROM public.reserved_slugs WHERE slug = NEW.slug) THEN
        RAISE EXCEPTION 'slug "%" is reserved', NEW.slug;
    END IF;

    IF TG_TABLE_NAME = 'organizations' THEN
        -- No branch of a DIFFERENT org may hold this slug.
        IF EXISTS (
            SELECT 1 FROM public.branches b
             WHERE b.slug = NEW.slug AND b.org_id <> NEW.id
        ) THEN
            RAISE EXCEPTION
                'slug "%" is already used by a branch of another organization', NEW.slug;
        END IF;
    ELSE
        -- TG_TABLE_NAME = 'branches'. No OTHER org may hold this slug.
        IF EXISTS (
            SELECT 1 FROM public.organizations o
             WHERE o.slug = NEW.slug AND o.id <> NEW.org_id
        ) THEN
            RAISE EXCEPTION
                'slug "%" is already used by another organization', NEW.slug;
        END IF;
        -- And no branch of another org.
        IF EXISTS (
            SELECT 1 FROM public.branches b
             WHERE b.slug = NEW.slug AND b.id <> NEW.id AND b.org_id <> NEW.org_id
        ) THEN
            RAISE EXCEPTION
                'slug "%" is already used by a branch of another organization', NEW.slug;
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_slug_namespace_org ON public.organizations;
CREATE TRIGGER trg_enforce_slug_namespace_org
    BEFORE INSERT OR UPDATE OF slug ON public.organizations
    FOR EACH ROW EXECUTE FUNCTION public.enforce_slug_namespace();

DROP TRIGGER IF EXISTS trg_enforce_slug_namespace_branch ON public.branches;
CREATE TRIGGER trg_enforce_slug_namespace_branch
    BEFORE INSERT OR UPDATE OF slug ON public.branches
    FOR EACH ROW EXECUTE FUNCTION public.enforce_slug_namespace();


-- ====================================================================================
-- SECTION 7 — REPLACE 001's AUTO-ASSIGN TRIGGERS
-- ====================================================================================
-- 001's triggers used the old global-namespace generate_unique_slug(), which is what
-- produced "-2". Point them at the new resolver logic instead.

CREATE OR REPLACE FUNCTION public.auto_assign_org_slug()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.slug IS NULL THEN
        -- No branches/profiles exist yet at org-insert time, so no geography to draw on.
        NEW.slug := public.build_brandable_slug(NEW.name, NULL, NEW.id, NEW.id, NULL);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION public.auto_assign_branch_slug()
RETURNS TRIGGER AS $$
DECLARE
    v_org_name TEXT;
    v_org_slug TEXT;
    v_existing INT;
BEGIN
    IF NEW.slug IS NOT NULL THEN
        RETURN NEW;
    END IF;

    SELECT name, slug INTO v_org_name, v_org_slug
      FROM public.organizations WHERE id = NEW.org_id;

    SELECT count(*) INTO v_existing
      FROM public.branches WHERE org_id = NEW.org_id AND id <> NEW.id;

    IF v_existing = 0 THEN
        -- FIRST branch → share the org's clean slug.
        IF v_org_slug IS NOT NULL
           AND public.slug_is_available(v_org_slug, NEW.org_id, NULL, NEW.id) THEN
            NEW.slug := v_org_slug;
        ELSE
            NEW.slug := public.build_brandable_slug(
                COALESCE(v_org_name, NEW.name), NULL, NEW.org_id, NULL, NEW.id);
        END IF;
    ELSE
        -- SUBSEQUENT branch → qualify it. salon_profiles does not exist yet at this
        -- point (its trigger is AFTER INSERT), so locality is unavailable; fall back to
        -- the branch name unless it is generic. The owner can call
        -- resolve_org_slugs() from the Salon Setup page once locality is filled in.
        NEW.slug := public.build_brandable_slug(
            COALESCE(v_org_name, '') || '-' ||
              CASE WHEN public.is_generic_branch_label(NEW.name) THEN '' ELSE NEW.name END,
            NULL, NEW.org_id, NULL, NEW.id);
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ------------------------------------------------------------------------------------
-- When an org grows from 1 branch to 2, the first branch is holding the bare brand slug
-- that the org now needs for its picker page. Re-resolve so the org keeps the clean slug
-- and both branches become brand-locality.
-- Fires only on the 1 → 2 transition, and never touches PUBLISHED branches.
-- ------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reresolve_slugs_on_second_branch()
RETURNS TRIGGER AS $$
DECLARE v_count INT;
BEGIN
    SELECT count(*) INTO v_count
      FROM public.branches WHERE org_id = NEW.org_id AND is_active IS NOT FALSE;

    IF v_count = 2 THEN
        -- Non-forcing: a live slug is preserved and simply reported as unchanged.
        PERFORM public.resolve_org_slugs(NEW.org_id, FALSE);
    END IF;
    RETURN NULL;  -- AFTER trigger
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_reresolve_slugs_on_second_branch ON public.branches;
CREATE TRIGGER trg_reresolve_slugs_on_second_branch
    AFTER INSERT ON public.branches
    FOR EACH ROW EXECUTE FUNCTION public.reresolve_slugs_on_second_branch();


-- ====================================================================================
-- SECTION 8 — BACKFILL: FIX THE SIX EXISTING SALONS
-- ====================================================================================
-- Clears both namespaces, then re-resolves per org. Safe today because nothing is
-- PUBLISHED yet; after launch use resolve_org_slugs(org_id, FALSE) per org instead.

DO $$
DECLARE
    r RECORD;
    v_published INT;
BEGIN
    SELECT count(*) INTO v_published
      FROM public.salon_profiles WHERE is_published = 'PUBLISHED';

    IF v_published > 0 THEN
        RAISE EXCEPTION
            E'% profile(s) are PUBLISHED. A bulk slug rewrite would break live customer links.\nRe-resolve individually instead: SELECT * FROM resolve_org_slugs(''<org_id>'', FALSE);',
            v_published;
    END IF;

    -- Partial unique indexes are WHERE slug IS NOT NULL, so NULLs never collide.
    -- Order matters only in that both must be clear before re-resolution begins.
    UPDATE public.branches      SET slug = NULL;
    UPDATE public.organizations SET slug = NULL;

    FOR r IN SELECT id FROM public.organizations ORDER BY created_at LOOP
        PERFORM public.resolve_org_slugs(r.id, TRUE);
    END LOOP;
END $$;


-- ====================================================================================
-- SECTION 9 — RESULT
-- ====================================================================================

SELECT o.name AS org,
       o.slug AS org_slug,
       b.name AS branch,
       b.slug AS branch_slug,
       CASE WHEN o.slug = b.slug THEN 'shared (single branch)' ELSE 'distinct' END AS relationship,
       'booking.hivance.app/' || b.slug AS booking_url
  FROM public.organizations o
  LEFT JOIN public.branches b ON b.org_id = o.id
 ORDER BY o.name, b.name;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1) Single-branch orgs share their slug — expect 0 mismatches:
--    SELECT o.name, o.slug, b.slug FROM organizations o
--      JOIN branches b ON b.org_id = o.id
--     WHERE (SELECT count(*) FROM branches b2 WHERE b2.org_id = o.id) = 1
--       AND o.slug <> b.slug;
--
-- 2) No numeric suffixes left — expect 0 rows for six distinctly-named salons:
--    SELECT 'org' AS kind, name, slug FROM organizations WHERE slug ~ '-[0-9]+$'
--    UNION ALL
--    SELECT 'branch', name, slug FROM branches WHERE slug ~ '-[0-9]+$';
--
-- 3) Cross-namespace integrity — expect 0 rows (a slug held by org A and a branch of B):
--    SELECT o.slug FROM organizations o JOIN branches b ON b.slug = o.slug
--     WHERE b.org_id <> o.id;
--
-- 4) Reserved slugs unused — expect 0:
--    SELECT slug FROM organizations WHERE slug IN (SELECT slug FROM reserved_slugs)
--    UNION ALL SELECT slug FROM branches WHERE slug IN (SELECT slug FROM reserved_slugs);
--
-- 5) The namespace trigger actually bites — this MUST fail:
--    UPDATE organizations SET slug = (SELECT slug FROM branches
--      WHERE org_id <> organizations.id LIMIT 1) WHERE id = (SELECT id FROM organizations LIMIT 1);
--    -- expect: ERROR ... already used by a branch of another organization
--
-- 6) Brandable ladder demo — no numbers, geography instead:
--    SELECT public.build_brandable_slug('Trance Salon', ARRAY['Pune','Kothrud'], NULL, NULL, NULL);
--    -- "trance-salon" is taken by an existing branch → expect "trance-salon-pune"
