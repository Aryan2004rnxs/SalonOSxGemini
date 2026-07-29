-- ====================================================================================
-- MIGRATION 002a — PROFILE COLUMNS, LOCALITY, GOOGLE DATA TTL
-- ====================================================================================
-- Part 1 of 4. Smallest and safest: additive columns only, no table drops, no function
-- rewrites. Nothing here can break existing behaviour.
--
--   002a  columns + locality + Google TTL   ← THIS FILE
--   002b  branch_closures + status audit
--   002c  salon_google_integrations + google_sync_jobs (outbox)
--   002d  get_branch_availability() v2 (closure- and pause-aware)
--
-- HOW TO RUN: select the whole file, run once. No explicit BEGIN/COMMIT — the client
-- wraps it in one implicit transaction. Every statement is idempotent.
--
-- DESIGN NOTE — no new enums. 001 cost several failed runs to enum ordering rules
-- (a new enum value cannot be used in the transaction that adds it). Every status-like
-- field below is TEXT + CHECK instead: same integrity, no transaction hazard, and
-- adding a new allowed value later is a one-line constraint swap rather than a
-- two-step migration.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — PREFLIGHT
-- ====================================================================================
-- Fail fast with a clear message if 001 was not applied.

DO $$
DECLARE missing TEXT[] := ARRAY[]::TEXT[];
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.tables
                    WHERE table_schema='public' AND table_name='salon_profiles') THEN
        missing := array_append(missing, 'table salon_profiles');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.tables
                    WHERE table_schema='public' AND table_name='branch_booking_settings') THEN
        missing := array_append(missing, 'table branch_booking_settings');
    END IF;

    IF array_length(missing, 1) > 0 THEN
        RAISE EXCEPTION E'Migration 001 has not been applied. Missing: %.\nRun 001_booking_portal.sql first.',
            array_to_string(missing, ', ');
    END IF;
END $$;


-- ====================================================================================
-- SECTION 1b — LOCK ORDERING
-- ====================================================================================
-- Acquire every lock this migration needs UP FRONT, in one statement, in a fixed order.
--
-- Why: a migration that alters salon_profiles and later reads branches acquires locks in
-- the order salon_profiles → branches. Meanwhile the app can hold a lock on branches and
-- then reach for salon_profiles — the auto_create_salon_profile trigger (created in 001,
-- AFTER INSERT ON branches) does precisely that. Two sessions, two orders, one cycle →
-- "40P01: deadlock detected", and Postgres terminates one of them.
--
-- Taking both locks in a single LOCK statement is atomic with respect to lock ordering,
-- so no cycle can form. Locks are transaction-scoped and released on commit.
--
-- If this statement itself blocks, an app session is mid-write. Either wait, or run
-- during a quiet window. To avoid hanging indefinitely, uncomment the timeout below.
-- SET LOCAL lock_timeout = '10s';

LOCK TABLE public.branches, public.salon_profiles, public.branch_booking_settings
    IN ACCESS EXCLUSIVE MODE;


-- ====================================================================================
-- SECTION 2 — salon_profiles: 4 NEW COLUMNS
-- ====================================================================================

-- 2a. locality — the neighbourhood, e.g. "Kothrud", "Baner", "Viman Nagar".
--     This is the missing piece for chain slugs. Today branches.name is doing double
--     duty as both label and location, and it is unreliable ("Main Branch" tells a
--     customer nothing). locality is the canonical location component for a URL and
--     for the "which branch is nearest me" UI.
ALTER TABLE public.salon_profiles ADD COLUMN IF NOT EXISTS locality TEXT;

-- 2b. timezone — makes the TZ explicit per branch instead of hardcoding Asia/Kolkata
--     inside the availability functions. Every Hivance salon is in India today, so the
--     default is correct, but a column means 002d can read it rather than assume it.
ALTER TABLE public.salon_profiles ADD COLUMN IF NOT EXISTS timezone TEXT DEFAULT 'Asia/Kolkata';

-- 2c. google_business_status — mirrors Places `businessStatus`. Read-only cache in 002a;
--     002c adds the ability to PUSH this to Google via openInfo.status.
--     TEXT + CHECK, not an enum (see header).
ALTER TABLE public.salon_profiles ADD COLUMN IF NOT EXISTS google_business_status TEXT;

-- 2d. google_data_expires_at — see Section 4. Google Maps Platform terms restrict how
--     long Places content may be cached, so cached fields need an explicit expiry.
ALTER TABLE public.salon_profiles ADD COLUMN IF NOT EXISTS google_data_expires_at TIMESTAMPTZ;

DO $$ BEGIN
    ALTER TABLE public.salon_profiles
        ADD CONSTRAINT salon_profiles_google_business_status_check
        CHECK (google_business_status IS NULL OR google_business_status IN (
            'OPERATIONAL', 'CLOSED_TEMPORARILY', 'CLOSED_PERMANENTLY'
        ));
EXCEPTION WHEN duplicate_object THEN
    RAISE NOTICE 'constraint salon_profiles_google_business_status_check exists, skipping';
END $$;

-- Timezone validation is deliberately NOT a CHECK constraint: Postgres forbids
-- subqueries in CHECK, and pg_timezone_names is a view. A trigger is the correct tool.
CREATE OR REPLACE FUNCTION public.validate_salon_timezone()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.timezone IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = NEW.timezone) THEN
        RAISE EXCEPTION 'invalid IANA timezone: "%". Try Asia/Kolkata.', NEW.timezone;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_validate_salon_timezone ON public.salon_profiles;
CREATE TRIGGER trg_validate_salon_timezone
    BEFORE INSERT OR UPDATE OF timezone ON public.salon_profiles
    FOR EACH ROW EXECUTE FUNCTION public.validate_salon_timezone();

COMMENT ON COLUMN public.salon_profiles.locality IS
    'Neighbourhood/area, e.g. "Kothrud". Used for chain slugs and branch pickers.';
COMMENT ON COLUMN public.salon_profiles.timezone IS
    'IANA timezone. Availability math reads this instead of assuming Asia/Kolkata.';
COMMENT ON COLUMN public.salon_profiles.google_business_status IS
    'Cached Places businessStatus. Hivance is source of truth; see branch_closures.';
COMMENT ON COLUMN public.salon_profiles.google_data_expires_at IS
    'When cached Google fields must be refreshed or blanked (Maps Platform ToS).';


-- ====================================================================================
-- SECTION 3 — branch_booking_settings: 4 NEW COLUMNS
-- ====================================================================================

-- 3a. chair_count — DISPLAY ONLY ("8 stations" on the public page).
--     Deliberately NOT used in availability math. Chairs are the wrong capacity unit:
--     6 chairs with 2 stylists on shift is a capacity of 2, not 6. The real constraint
--     stays max_concurrent_bookings, which asks the owner the question that matters —
--     "how many customers can you serve at once?"
ALTER TABLE public.branch_booking_settings ADD COLUMN IF NOT EXISTS chair_count INTEGER;

-- 3b/3c. bookings_paused_until + pause_reason — the "stop taking bookings right now"
--     button. A timestamp rather than a boolean so it self-expires; no risk of a salon
--     leaving bookings off forever after a busy afternoon.
ALTER TABLE public.branch_booking_settings ADD COLUMN IF NOT EXISTS bookings_paused_until TIMESTAMPTZ;
ALTER TABLE public.branch_booking_settings ADD COLUMN IF NOT EXISTS pause_reason TEXT;

-- 3d. requires_approval — some salons want to confirm each booking by hand before it
--     is final. 002d/portal will create these as PENDING_VERIFICATION-style holds.
ALTER TABLE public.branch_booking_settings ADD COLUMN IF NOT EXISTS requires_approval BOOLEAN DEFAULT FALSE;

DO $$ BEGIN
    ALTER TABLE public.branch_booking_settings
        ADD CONSTRAINT bbs_chair_count_range
        CHECK (chair_count IS NULL OR chair_count BETWEEN 1 AND 200);
EXCEPTION WHEN duplicate_object THEN
    RAISE NOTICE 'constraint bbs_chair_count_range exists, skipping';
END $$;

COMMENT ON COLUMN public.branch_booking_settings.chair_count IS
    'Cosmetic only ("8 stations"). NEVER used for availability — see max_concurrent_bookings.';
COMMENT ON COLUMN public.branch_booking_settings.max_concurrent_bookings IS
    'How many customers the branch can serve simultaneously. THE capacity knob.';
COMMENT ON COLUMN public.branch_booking_settings.bookings_paused_until IS
    'Temporary pause. NULL or past = accepting bookings. Self-expiring by design.';


-- ====================================================================================
-- SECTION 4 — GOOGLE PHOTO / DATA CACHING CORRECTION
-- ====================================================================================
-- Correcting a design error in 001.
--
-- 001 declared `salon_profiles.google_photos JSONB` intended to hold photo URLs. Google
-- Maps Platform terms do not permit copying Places photo content into your own storage
-- or caching most Places fields indefinitely. Broadly: place_id may be stored
-- indefinitely; ratings/addresses/hours are limited-term; photos must be served from
-- Google's endpoint with attribution rather than mirrored.
--
-- Corrected model — two clearly separated sources:
--
--   gallery_urls   (already in 001)  → OWNER-UPLOADED, Supabase Storage. Ours. The real
--                                      gallery, no restrictions, and it looks better.
--   google_photos  (this section)    → short-TTL cache of photo REFERENCES + attribution.
--                                      Refreshed on read, blanked when stale.
--                                      Supplementary only; never the primary gallery.
--
-- Also cheaper: Places Details is billed per request, so a TTL avoids re-fetching on
-- every page view while staying inside the caching window.

COMMENT ON COLUMN public.salon_profiles.google_photos IS
    'TTL-bounded cache of Google photo REFERENCES + attribution — NOT copied image files. '
    'Serve via Google''s endpoint with attribution. Owner gallery lives in gallery_urls. '
    'Blanked once google_data_expires_at passes.';
COMMENT ON COLUMN public.salon_profiles.gallery_urls IS
    'Owner-uploaded images in Supabase Storage. Hivance-owned, no third-party restrictions.';

-- How long cached Google content stays valid. 30 days is the commonly cited ceiling;
-- verify against current Maps Platform terms before raising it.
CREATE OR REPLACE FUNCTION public.google_cache_ttl()
RETURNS INTERVAL AS $$
    SELECT INTERVAL '30 days';
$$ LANGUAGE sql IMMUTABLE;

-- Is a branch's cached Google data past its expiry (or never fetched)?
CREATE OR REPLACE FUNCTION public.is_google_data_stale(p_branch_id UUID)
RETURNS BOOLEAN AS $$
    SELECT COALESCE(google_data_expires_at < NOW(), TRUE)
      FROM public.salon_profiles
     WHERE branch_id = p_branch_id;
$$ LANGUAGE sql STABLE;

-- Called by the sync worker after a successful Places fetch. Sets the TTL centrally so
-- no caller can forget it.
CREATE OR REPLACE FUNCTION public.mark_google_data_fresh(p_branch_id UUID)
RETURNS VOID AS $$
    UPDATE public.salon_profiles
       SET google_last_synced_at = NOW(),
           google_data_expires_at = NOW() + public.google_cache_ttl(),
           google_sync_status = 'CONNECTED',
           google_sync_error = NULL
     WHERE branch_id = p_branch_id;
$$ LANGUAGE sql;

-- ToS compliance sweep: blank expired cached fields. place_id and the owner's own
-- gallery are retained — place_id is permitted indefinitely and gallery_urls is ours.
-- Schedule via pg_cron (daily) or call from the sync worker.
CREATE OR REPLACE FUNCTION public.expire_stale_google_data()
RETURNS INTEGER AS $$
DECLARE affected INTEGER;
BEGIN
    UPDATE public.salon_profiles
       SET google_rating            = NULL,
           google_review_count      = NULL,
           google_photos            = '[]'::jsonb,
           google_opening_hours     = NULL,
           google_formatted_address = NULL,
           google_business_status   = NULL
     WHERE google_data_expires_at IS NOT NULL
       AND google_data_expires_at < NOW();
    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN affected;
END;
$$ LANGUAGE plpgsql;


-- ====================================================================================
-- SECTION 5 — LOCALITY BACKFILL + LOCALITY-AWARE SLUGS
-- ====================================================================================

-- Seed locality from branches.name where that name is an actual place rather than a
-- generic label. "Kothrud" → locality. "Main Branch" → left NULL for the owner to fill
-- in the Salon Setup page (Phase 2).
--
-- This UPDATE joins branches, which is why Section 1b pre-locks it — see the lock
-- ordering note there.
UPDATE public.salon_profiles sp
   SET locality = b.name
  FROM public.branches b
 WHERE sp.branch_id = b.id
   AND sp.locality IS NULL
   AND public.slugify(b.name) NOT IN (
        'main-branch','main','branch','head-office','hq','default','primary',
        'store','shop','outlet','branch-1','branch-2','salon'
   );

-- Regenerate one branch's slug using locality. Call this from the Salon Setup page when
-- the owner sets/changes locality.
--
-- SAFETY: refuses to touch a PUBLISHED profile. Once a slug is public, changing it
-- breaks every WhatsApp link already sent — that case needs a slug_redirects table, not
-- a rewrite. Returns the slug in force either way.
CREATE OR REPLACE FUNCTION public.regenerate_branch_slug(
    p_branch_id UUID,
    p_force BOOLEAN DEFAULT FALSE
)
RETURNS TEXT AS $$
DECLARE
    v_org_name TEXT;
    v_locality TEXT;
    v_sibling_count INT;
    v_published TEXT;
    v_current_slug TEXT;
    v_new_slug TEXT;
BEGIN
    SELECT o.name, sp.locality, sp.is_published, b.slug,
           (SELECT count(*) FROM public.branches b2 WHERE b2.org_id = b.org_id)
      INTO v_org_name, v_locality, v_published, v_current_slug, v_sibling_count
      FROM public.branches b
      JOIN public.organizations o ON o.id = b.org_id
      LEFT JOIN public.salon_profiles sp ON sp.branch_id = b.id
     WHERE b.id = p_branch_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'branch % not found', p_branch_id;
    END IF;

    IF COALESCE(v_published, 'DRAFT') = 'PUBLISHED' AND NOT p_force THEN
        RAISE NOTICE 'Branch % is PUBLISHED; slug kept as "%". Pass p_force => true only if you also add a redirect.',
            p_branch_id, v_current_slug;
        RETURN v_current_slug;
    END IF;

    IF v_sibling_count <= 1 OR v_locality IS NULL OR btrim(v_locality) = '' THEN
        -- Single branch, or no locality known → clean brand-only slug.
        v_new_slug := public.generate_unique_slug(v_org_name, NULL, p_branch_id);
    ELSE
        -- Chain with a real locality → "glow-studio-kothrud".
        v_new_slug := public.generate_unique_slug(v_org_name || '-' || v_locality, NULL, p_branch_id);
    END IF;

    UPDATE public.branches SET slug = v_new_slug WHERE id = p_branch_id;
    RETURN v_new_slug;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION public.regenerate_branch_slug(UUID, BOOLEAN) IS
    'Re-derive a branch slug from org name + locality. No-op on PUBLISHED profiles unless forced.';


-- ====================================================================================
-- SECTION 6 — EXPOSE THE NEW FIELDS TO THE PUBLIC LOOKUP
-- ====================================================================================
-- get_public_salon_by_slug() from 001 predates these columns. Rather than restate its
-- whole 40-column signature here (002d rewrites it properly), add a small companion the
-- Next.js server can call for the new fields. Still no customer PII.

CREATE OR REPLACE FUNCTION public.get_public_salon_extras(p_branch_id UUID)
RETURNS TABLE (
    locality TEXT,
    timezone TEXT,
    chair_count INTEGER,
    google_business_status TEXT,
    is_accepting_bookings BOOLEAN,
    pause_reason TEXT,
    requires_approval BOOLEAN
) AS $$
    SELECT sp.locality,
           COALESCE(sp.timezone, 'Asia/Kolkata'),
           bs.chair_count,
           sp.google_business_status,
           -- Not paused, and not marked permanently/temporarily closed on Google.
           (COALESCE(bs.bookings_paused_until < NOW(), TRUE)
            AND COALESCE(bs.is_booking_enabled, TRUE)
            AND COALESCE(sp.google_business_status, 'OPERATIONAL') = 'OPERATIONAL'),
           CASE WHEN bs.bookings_paused_until > NOW() THEN bs.pause_reason END,
           COALESCE(bs.requires_approval, FALSE)
      FROM public.salon_profiles sp
      LEFT JOIN public.branch_booking_settings bs ON bs.branch_id = sp.branch_id
     WHERE sp.branch_id = p_branch_id;
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.get_public_salon_extras(UUID) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_public_salon_extras(UUID) TO authenticated;


-- ====================================================================================
-- VERIFICATION — run after applying
-- ====================================================================================
-- 1) All 8 columns present (expect 8):
--    SELECT count(*) FROM information_schema.columns
--     WHERE table_schema='public' AND (
--       (table_name='salon_profiles' AND column_name IN
--         ('locality','timezone','google_business_status','google_data_expires_at')) OR
--       (table_name='branch_booking_settings' AND column_name IN
--         ('chair_count','bookings_paused_until','pause_reason','requires_approval')));
--
-- 2) Locality backfill — "Main Branch" rows should be NULL, real place names filled:
--    SELECT b.name AS branch_name, sp.locality, sp.timezone
--      FROM salon_profiles sp JOIN branches b ON b.id = sp.branch_id ORDER BY b.name;
--
-- 3) Helpers resolve:
--    SELECT public.google_cache_ttl();                                    -- 30 days
--    SELECT public.is_google_data_stale((SELECT id FROM branches LIMIT 1)); -- true
--    SELECT public.expire_stale_google_data();                            -- 0
--
-- 4) Extras function returns one row, is_accepting_bookings = true:
--    SELECT * FROM public.get_public_salon_extras((SELECT id FROM branches LIMIT 1));
--
-- 5) Slug regeneration is a safe no-op for a single-branch DRAFT salon
--    (returns the same clean slug):
--    SELECT public.regenerate_branch_slug((SELECT id FROM branches LIMIT 1));
