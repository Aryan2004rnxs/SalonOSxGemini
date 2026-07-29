-- ====================================================================================
-- MIGRATION 001 — BOOKING PORTAL v2
-- ====================================================================================
-- Purpose:
--   1. Give every org/branch a public URL slug        → booking.hivance.app/[slug]
--   2. Collect real salon storefront data             → salon_profiles
--   3. Make availability correct (duration + capacity) → branch_booking_settings + hours
--   4. Add phone verification                          → booking_otp_verifications
--   5. CLOSE THE ANON RLS HOLES that leak cross-tenant customer PII
--
-- Design note: the new portal is a Next.js app that talks to Supabase with the
-- SERVICE ROLE key from server-side Route Handlers only. The browser never holds a
-- Supabase key. Therefore this migration REVOKES all anonymous table access and
-- exposes the few things the portal needs through SECURITY DEFINER functions instead.
--
-- Safe to re-run: every statement is idempotent.
-- ====================================================================================

-- ====================================================================================
-- ⚠️ HOW TO RUN THIS FILE
-- ====================================================================================
-- This file is SELF-CONTAINED and has NO explicit BEGIN/COMMIT. Select the whole file
-- and run it once. The Supabase SQL Editor (and psql) already wrap a batch in a single
-- implicit transaction, so an explicit BEGIN here only creates a way to leave a
-- transaction open — which silently discards everything if the matching COMMIT isn't
-- included in the same selection.
--
--   Supabase SQL Editor : paste the entire file, Run.
--   psql                : psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 001_booking_portal.sql
--
-- OPTIONAL, and only if you plan to write OTP-pending bookings later. Must be run
-- ALONE, in its own execution, because Postgres will not let a new enum value be used
-- in the transaction that adds it:
--
--   ALTER TYPE appointment_status ADD VALUE IF NOT EXISTS 'PENDING_VERIFICATION';
--
-- Nothing in THIS file requires it. Skipping it is fine.
-- ====================================================================================

-- ====================================================================================
-- SECTION 0 — TYPES
-- ====================================================================================
-- Wrapped so a re-run is a no-op. Unlike ALTER TYPE ... ADD VALUE, CREATE TYPE is
-- transaction-safe and needs no special handling.

DO $$ BEGIN
    CREATE TYPE booking_source AS ENUM ('PUBLIC_PORTAL', 'STAFF_MANUAL', 'WHATSAPP_AI', 'PHONE_CALL');
EXCEPTION WHEN duplicate_object THEN
    RAISE NOTICE 'type booking_source already exists, skipping';
END $$;

DO $$ BEGIN
    CREATE TYPE google_sync_status AS ENUM ('NOT_CONNECTED', 'CONNECTED', 'SYNC_FAILED', 'REVOKED');
EXCEPTION WHEN duplicate_object THEN
    RAISE NOTICE 'type google_sync_status already exists, skipping';
END $$;

-- ------------------------------------------------------------------------------------
-- PREFLIGHT GUARD — fail fast and clearly if Section 0 was not fully applied.
-- Without this, a missing type surfaces 250 lines later as a confusing 42704 error.
-- ------------------------------------------------------------------------------------
DO $$
DECLARE missing TEXT[] := ARRAY[]::TEXT[];
BEGIN
    -- NOTE: use array_append, NOT `missing || 'literal'`. With an untyped string literal
    -- Postgres resolves the || operator to array||array and tries to parse the literal as
    -- an array, giving "malformed array literal".
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'booking_source') THEN
        missing := array_append(missing, 'booking_source (Section 0a)');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'google_sync_status') THEN
        missing := array_append(missing, 'google_sync_status (Section 0a)');
    END IF;
    -- appointment_status.PENDING_VERIFICATION is deliberately NOT required here.
    -- Nothing in this migration inserts or casts that value; the only reference is a
    -- ::text comparison in notify_new_appointment(). Section 0b is therefore optional
    -- and is only needed later, when the portal starts writing pending rows.
    IF NOT EXISTS (
        SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
         WHERE t.typname = 'appointment_status' AND e.enumlabel = 'PENDING_VERIFICATION'
    ) THEN
        RAISE NOTICE 'appointment_status.PENDING_VERIFICATION not present. Not required for this migration; run Section 0b before enabling OTP-pending bookings.';
    END IF;

    IF array_length(missing, 1) > 0 THEN
        RAISE EXCEPTION
            E'Section 0 is incomplete. Missing: %.\nRun the named section(s) alone, verify, then re-run from BEGIN;.',
            array_to_string(missing, ', ');
    END IF;
END $$;


-- ====================================================================================
-- SECTION 1 — SLUGS
-- ====================================================================================
-- Slugs are GLOBALLY unique across BOTH tables, because they share one URL namespace
-- (booking.hivance.app/<slug>). A single lookup function resolves either kind.

ALTER TABLE public.organizations ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE public.branches      ADD COLUMN IF NOT EXISTS slug TEXT;

-- unaccent lets "Café" become "cafe" instead of "caf". Optional — degrade gracefully.
-- Defined BEFORE slugify because slugify calls it.
DO $$ BEGIN
    CREATE EXTENSION IF NOT EXISTS unaccent;
EXCEPTION WHEN insufficient_privilege OR undefined_file THEN
    RAISE NOTICE 'unaccent extension unavailable; accented characters will be stripped.';
END $$;

CREATE OR REPLACE FUNCTION public.unaccent_safe(input TEXT)
RETURNS TEXT AS $$
BEGIN
    RETURN unaccent(input);
EXCEPTION WHEN undefined_function THEN
    RETURN input;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- Slugify: lowercase, strip accents, non-alphanumerics → hyphen, collapse, trim.
-- Apostrophes are DELETED rather than hyphenated, so "Rocky's Salon" becomes
-- "rockys-salon" and not the awkward "rocky-s-salon".
CREATE OR REPLACE FUNCTION public.slugify(input TEXT)
RETURNS TEXT AS $$
DECLARE cleaned TEXT;
BEGIN
    IF input IS NULL OR btrim(input) = '' THEN RETURN NULL; END IF;

    -- Drop possessive/quote characters entirely (straight ' and typographic ’ ‘ ` ").
    cleaned := regexp_replace(lower(public.unaccent_safe(input)), '[''’‘`"]', '', 'g');

    -- Common ampersand reading: "Cut & Style" → "cut-and-style".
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

-- Reserved words that must never become a salon slug (they'd shadow portal routes).
CREATE TABLE IF NOT EXISTS public.reserved_slugs (slug TEXT PRIMARY KEY);
INSERT INTO public.reserved_slugs (slug) VALUES
    ('api'), ('admin'), ('app'), ('hub'), ('www'), ('booking'), ('book'),
    ('login'), ('signup'), ('auth'), ('dashboard'), ('settings'), ('support'),
    ('help'), ('about'), ('pricing'), ('terms'), ('privacy'), ('refunds'),
    ('contact'), ('static'), ('_next'), ('assets'), ('images'), ('favicon.ico'),
    ('robots.txt'), ('sitemap.xml'), ('hivance'), ('salon'), ('salons')
ON CONFLICT DO NOTHING;

-- Find a free slug by appending -2, -3, ... Checks BOTH tables + reserved list.
CREATE OR REPLACE FUNCTION public.generate_unique_slug(
    base_text TEXT,
    exclude_org_id UUID DEFAULT NULL,
    exclude_branch_id UUID DEFAULT NULL
)
RETURNS TEXT AS $$
DECLARE
    base_slug TEXT;
    candidate TEXT;
    counter INT := 1;
BEGIN
    base_slug := public.slugify(base_text);
    IF base_slug IS NULL OR base_slug = '' THEN
        base_slug := 'salon';
    END IF;
    -- Postgres identifiers aren't an issue here, but keep URLs sane.
    base_slug := left(base_slug, 60);
    candidate := base_slug;

    LOOP
        IF NOT EXISTS (SELECT 1 FROM public.reserved_slugs WHERE slug = candidate)
           AND NOT EXISTS (
               SELECT 1 FROM public.organizations
               WHERE slug = candidate
                 AND (exclude_org_id IS NULL OR id <> exclude_org_id)
           )
           AND NOT EXISTS (
               SELECT 1 FROM public.branches
               WHERE slug = candidate
                 AND (exclude_branch_id IS NULL OR id <> exclude_branch_id)
           )
        THEN
            RETURN candidate;
        END IF;
        counter := counter + 1;
        candidate := base_slug || '-' || counter;
        IF counter > 500 THEN
            -- Pathological case: fall back to something guaranteed free.
            RETURN base_slug || '-' || replace(gen_random_uuid()::text, '-', '');
        END IF;
    END LOOP;
END;
$$ LANGUAGE plpgsql;

-- ------------------------------------------------------------------------------------
-- Backfill existing rows.
--
-- ORDER MATTERS. Branches are slugged FIRST, organizations second.
--
-- Why: a single-branch salon should own the clean URL (/hair-lounge), and that branch is
-- what customers actually book. If orgs went first they would claim "hair-lounge", and
-- the branch — sharing one global namespace — would be pushed to "hair-lounge-2".
-- Branch-first gives the bookable page the clean slug; the org then takes a distinct
-- slug only when it needs one (multi-branch, where it renders a branch picker).
-- ------------------------------------------------------------------------------------
DO $$
DECLARE r RECORD;
BEGIN
    -- PASS 1 — branches.
    FOR r IN
        SELECT b.id, b.name AS branch_name, o.name AS org_name,
               (SELECT count(*) FROM public.branches b2 WHERE b2.org_id = b.org_id) AS sibling_count
          FROM public.branches b
          JOIN public.organizations o ON o.id = b.org_id
         WHERE b.slug IS NULL
         ORDER BY b.created_at
    LOOP
        IF r.sibling_count = 1 THEN
            -- Only branch in the org → clean brand-only slug: "hair-lounge".
            UPDATE public.branches
               SET slug = public.generate_unique_slug(r.org_name, NULL, r.id)
             WHERE id = r.id;
        ELSE
            -- Chain → qualify with the branch/locality name: "glow-studio-kothrud".
            -- Generic labels like "Main Branch" add nothing to a URL, so they're ignored
            -- and the org name alone is used (uniqueness suffixing still applies).
            UPDATE public.branches
               SET slug = CASE
                   WHEN public.slugify(r.branch_name) IN
                        ('main-branch','main','branch','head-office','hq','default','primary','store','shop','outlet')
                   THEN public.generate_unique_slug(r.org_name, NULL, r.id)
                   ELSE public.generate_unique_slug(r.org_name || '-' || r.branch_name, NULL, r.id)
               END
             WHERE id = r.id;
        END IF;
    END LOOP;

    -- PASS 2 — organizations. Multi-branch orgs need a slug for their picker page.
    -- Single-branch orgs get one too (harmless, useful if they expand later), but the
    -- branch already holds the clean form so the org may receive a "-2" variant. That is
    -- correct: nobody links to the org page of a one-branch salon.
    FOR r IN SELECT id, name FROM public.organizations WHERE slug IS NULL ORDER BY created_at LOOP
        UPDATE public.organizations
           SET slug = public.generate_unique_slug(r.name, r.id, NULL)
         WHERE id = r.id;
    END LOOP;
END $$;

-- Enforce uniqueness + shape now that data is clean.
CREATE UNIQUE INDEX IF NOT EXISTS organizations_slug_key ON public.organizations (slug) WHERE slug IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS branches_slug_key      ON public.branches      (slug) WHERE slug IS NOT NULL;

DO $$ BEGIN
    ALTER TABLE public.organizations
        ADD CONSTRAINT organizations_slug_format
        CHECK (slug IS NULL OR slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
    ALTER TABLE public.branches
        ADD CONSTRAINT branches_slug_format
        CHECK (slug IS NULL OR slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- Auto-assign a slug to any NEW org/branch so nothing is ever slug-less.
CREATE OR REPLACE FUNCTION public.auto_assign_org_slug()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.slug IS NULL THEN
        NEW.slug := public.generate_unique_slug(NEW.name, NEW.id, NULL);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_auto_assign_org_slug ON public.organizations;
CREATE TRIGGER trg_auto_assign_org_slug
    BEFORE INSERT ON public.organizations
    FOR EACH ROW EXECUTE FUNCTION public.auto_assign_org_slug();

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
           -- Generic labels add nothing to a URL; use the brand name alone.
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

DROP TRIGGER IF EXISTS trg_auto_assign_branch_slug ON public.branches;
CREATE TRIGGER trg_auto_assign_branch_slug
    BEFORE INSERT ON public.branches
    FOR EACH ROW EXECUTE FUNCTION public.auto_assign_branch_slug();


-- ====================================================================================
-- SECTION 2 — SALON PROFILES (the public storefront data)
-- ====================================================================================
-- One row per BRANCH. Kept in a separate table rather than widening `branches` so the
-- operational table stays lean and the public-facing blob can be exposed selectively.

CREATE TABLE IF NOT EXISTS public.salon_profiles (
    branch_id UUID PRIMARY KEY REFERENCES public.branches(id) ON DELETE CASCADE,
    org_id    UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,

    -- ---------- Identity ----------
    display_name TEXT,                    -- overrides branches.name on the public page
    tagline      TEXT,                     -- "Pune's most-loved unisex salon since 2012"
    about        TEXT,                     -- longer description paragraph

    -- ---------- Public contact ----------
    public_phone     TEXT,
    public_email     TEXT,
    whatsapp_number  TEXT,

    -- ---------- Address ----------
    address_line1 TEXT,
    address_line2 TEXT,
    landmark      TEXT,
    city          TEXT,
    state         TEXT,
    pincode       TEXT,
    country       TEXT DEFAULT 'India',
    latitude      NUMERIC(10, 7),
    longitude     NUMERIC(10, 7),
    google_maps_url TEXT,

    -- ---------- Google Business Profile ----------
    google_place_id       TEXT,
    google_sync_status    google_sync_status DEFAULT 'NOT_CONNECTED',
    google_rating         NUMERIC(2, 1),   -- 4.6
    google_review_count   INTEGER,
    google_photos         JSONB DEFAULT '[]'::jsonb,  -- [{url, width, height, attribution}]
    google_opening_hours  JSONB,           -- raw payload, mirrored into branch_operating_hours
    google_business_name  TEXT,
    google_formatted_address TEXT,
    google_last_synced_at TIMESTAMPTZ,
    google_sync_error     TEXT,

    -- Per-field manual overrides. When a key is true, the owner's value wins and the
    -- Google sync must not clobber it. e.g. {"about": true, "public_phone": true}
    manual_overrides JSONB DEFAULT '{}'::jsonb,

    -- ---------- Branding ----------
    logo_url        TEXT,
    cover_image_url TEXT,
    gallery_urls    JSONB DEFAULT '[]'::jsonb,
    brand_color     TEXT,                  -- hex, validated below

    -- ---------- Social ----------
    instagram_url TEXT,
    facebook_url  TEXT,
    website_url   TEXT,

    -- ---------- Amenities (rendered as chips on the public page) ----------
    amenities TEXT[] DEFAULT '{}',          -- {'AC','PARKING','CARD_PAYMENT','WHEELCHAIR_ACCESSIBLE'}

    -- ---------- Publish gate ----------
    -- The public page 404s unless this is true. Owner flips it when the profile is ready.
    is_published TEXT DEFAULT 'DRAFT',      -- 'DRAFT' | 'PUBLISHED'

    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),

    CONSTRAINT salon_profiles_brand_color_format
        CHECK (brand_color IS NULL OR brand_color ~ '^#[0-9a-fA-F]{6}$'),
    CONSTRAINT salon_profiles_pincode_format
        CHECK (pincode IS NULL OR pincode ~ '^[1-9][0-9]{5}$'),
    CONSTRAINT salon_profiles_rating_range
        CHECK (google_rating IS NULL OR (google_rating >= 0 AND google_rating <= 5)),
    CONSTRAINT salon_profiles_publish_state
        CHECK (is_published IN ('DRAFT', 'PUBLISHED'))
);

CREATE INDEX IF NOT EXISTS idx_salon_profiles_org       ON public.salon_profiles (org_id);
CREATE INDEX IF NOT EXISTS idx_salon_profiles_place_id  ON public.salon_profiles (google_place_id) WHERE google_place_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_salon_profiles_published ON public.salon_profiles (is_published);

-- Google Place IDs must not be claimed by two branches.
CREATE UNIQUE INDEX IF NOT EXISTS salon_profiles_google_place_id_key
    ON public.salon_profiles (google_place_id) WHERE google_place_id IS NOT NULL;

-- Auto-create an empty profile row for every branch so the Settings page always has
-- something to UPDATE (avoids upsert races in the app layer).
CREATE OR REPLACE FUNCTION public.auto_create_salon_profile()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO public.salon_profiles (branch_id, org_id)
    VALUES (NEW.id, NEW.org_id)
    ON CONFLICT (branch_id) DO NOTHING;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_auto_create_salon_profile ON public.branches;
CREATE TRIGGER trg_auto_create_salon_profile
    AFTER INSERT ON public.branches
    FOR EACH ROW EXECUTE FUNCTION public.auto_create_salon_profile();

-- Backfill for branches that already exist.
INSERT INTO public.salon_profiles (branch_id, org_id)
SELECT b.id, b.org_id FROM public.branches b
ON CONFLICT (branch_id) DO NOTHING;


-- ====================================================================================
-- SECTION 3 — BOOKING SETTINGS (per branch)
-- ====================================================================================

CREATE TABLE IF NOT EXISTS public.branch_booking_settings (
    branch_id UUID PRIMARY KEY REFERENCES public.branches(id) ON DELETE CASCADE,
    org_id    UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,

    -- Master switch for the public portal.
    is_booking_enabled BOOLEAN DEFAULT TRUE,

    -- Slot grid granularity, in minutes. 15/20/30/60.
    slot_interval_minutes INTEGER DEFAULT 30,

    -- How many appointments may OVERLAP at once (chairs / stylists on floor).
    max_concurrent_bookings INTEGER DEFAULT 2,

    -- Lead time: can't book something starting in the next N minutes.
    min_advance_minutes INTEGER DEFAULT 60,

    -- Booking horizon: how many days ahead the calendar shows.
    max_advance_days INTEGER DEFAULT 14,

    -- Assumed duration when a chosen service has NULL duration_minutes.
    default_service_duration_minutes INTEGER DEFAULT 30,

    -- Padding added after every appointment (cleanup / turnover).
    buffer_minutes INTEGER DEFAULT 0,

    -- Phone verification via WhatsApp OTP before the booking is created.
    require_otp BOOLEAN DEFAULT TRUE,

    -- Anti-abuse ceilings, enforced server-side in the Next.js Route Handler.
    max_bookings_per_phone_per_day INTEGER DEFAULT 3,
    max_active_bookings_per_phone  INTEGER DEFAULT 3,

    -- Customer-facing policy text shown before Confirm.
    cancellation_policy TEXT,

    -- Whether customers may pick a specific stylist (Phase 2 feature; schema-ready).
    allow_stylist_selection BOOLEAN DEFAULT FALSE,

    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),

    CONSTRAINT bbs_slot_interval    CHECK (slot_interval_minutes IN (10, 15, 20, 30, 45, 60)),
    CONSTRAINT bbs_concurrent       CHECK (max_concurrent_bookings BETWEEN 1 AND 50),
    CONSTRAINT bbs_min_advance      CHECK (min_advance_minutes BETWEEN 0 AND 10080),
    CONSTRAINT bbs_max_advance      CHECK (max_advance_days BETWEEN 1 AND 180),
    CONSTRAINT bbs_default_duration CHECK (default_service_duration_minutes BETWEEN 5 AND 600),
    CONSTRAINT bbs_buffer           CHECK (buffer_minutes BETWEEN 0 AND 120)
);

CREATE INDEX IF NOT EXISTS idx_bbs_org ON public.branch_booking_settings (org_id);

CREATE OR REPLACE FUNCTION public.auto_create_booking_settings()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO public.branch_booking_settings (branch_id, org_id)
    VALUES (NEW.id, NEW.org_id)
    ON CONFLICT (branch_id) DO NOTHING;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_auto_create_booking_settings ON public.branches;
CREATE TRIGGER trg_auto_create_booking_settings
    AFTER INSERT ON public.branches
    FOR EACH ROW EXECUTE FUNCTION public.auto_create_booking_settings();

INSERT INTO public.branch_booking_settings (branch_id, org_id)
SELECT b.id, b.org_id FROM public.branches b
ON CONFLICT (branch_id) DO NOTHING;


-- ====================================================================================
-- SECTION 4 — OPERATING HOURS
-- ====================================================================================
-- Weekly recurring hours. day_of_week follows Postgres DOW: 0 = Sunday .. 6 = Saturday.
-- Multiple rows per day are allowed, which gives split shifts (10-14, 17-21) for free.

CREATE TABLE IF NOT EXISTS public.branch_operating_hours (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    day_of_week SMALLINT NOT NULL,
    open_time  TIME NOT NULL,
    close_time TIME NOT NULL,
    is_closed  BOOLEAN DEFAULT FALSE,       -- true = weekly off, times ignored
    created_at TIMESTAMPTZ DEFAULT NOW(),

    CONSTRAINT boh_day_range CHECK (day_of_week BETWEEN 0 AND 6),
    CONSTRAINT boh_time_order CHECK (is_closed = TRUE OR close_time > open_time),
    CONSTRAINT boh_no_exact_dupe UNIQUE (branch_id, day_of_week, open_time)
);

CREATE INDEX IF NOT EXISTS idx_boh_branch_day ON public.branch_operating_hours (branch_id, day_of_week);

-- Date-specific overrides: Diwali closure, one-off late night, etc. Beats weekly rows.
CREATE TABLE IF NOT EXISTS public.branch_hour_overrides (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    override_date DATE NOT NULL,
    is_closed  BOOLEAN DEFAULT TRUE,
    open_time  TIME,
    close_time TIME,
    reason     TEXT,                        -- "Diwali", "Staff training"
    created_at TIMESTAMPTZ DEFAULT NOW(),

    CONSTRAINT bho_unique_date UNIQUE (branch_id, override_date),
    CONSTRAINT bho_times_present CHECK (
        is_closed = TRUE OR (open_time IS NOT NULL AND close_time IS NOT NULL AND close_time > open_time)
    )
);

CREATE INDEX IF NOT EXISTS idx_bho_branch_date ON public.branch_hour_overrides (branch_id, override_date);

-- Seed sensible Indian salon defaults: open 10:00-20:00, Monday (DOW 1) closed.
CREATE OR REPLACE FUNCTION public.seed_default_operating_hours(target_branch_id UUID)
RETURNS VOID AS $$
DECLARE d SMALLINT;
BEGIN
    FOR d IN 0..6 LOOP
        INSERT INTO public.branch_operating_hours (branch_id, day_of_week, open_time, close_time, is_closed)
        VALUES (target_branch_id, d, '10:00', '20:00', d = 1)
        ON CONFLICT (branch_id, day_of_week, open_time) DO NOTHING;
    END LOOP;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION public.auto_seed_operating_hours()
RETURNS TRIGGER AS $$
BEGIN
    PERFORM public.seed_default_operating_hours(NEW.id);
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_auto_seed_operating_hours ON public.branches;
CREATE TRIGGER trg_auto_seed_operating_hours
    AFTER INSERT ON public.branches
    FOR EACH ROW EXECUTE FUNCTION public.auto_seed_operating_hours();

DO $$
DECLARE b RECORD;
BEGIN
    FOR b IN SELECT id FROM public.branches LOOP
        PERFORM public.seed_default_operating_hours(b.id);
    END LOOP;
END $$;


-- ====================================================================================
-- SECTION 5 — APPOINTMENTS: FIX THE DATA MODEL
-- ====================================================================================

-- 5a. end_time so overlap math is possible at all.
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS end_time TIME;
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS total_duration_minutes INTEGER;

-- 5b. Link to the real customer record (closes the "bookings don't create customers" gap).
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS customer_id UUID
    REFERENCES public.customers(id) ON DELETE SET NULL;

-- 5c. Link to the invoice raised when they actually showed up.
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS invoice_id UUID
    REFERENCES public.invoices(id) ON DELETE SET NULL;

-- 5d. Provenance + money estimate + notes.
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS source booking_source DEFAULT 'PUBLIC_PORTAL';
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS estimated_total NUMERIC(10, 2);
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS customer_notes TEXT;
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS staff_notes TEXT;

-- 5e. Optional stylist preference (Phase 2; nullable so capacity model ignores it).
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS staff_user_id UUID
    REFERENCES public.users(id) ON DELETE SET NULL;

-- 5f. Verification + lifecycle audit.
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS is_phone_verified BOOLEAN DEFAULT FALSE;
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS cancelled_by UUID REFERENCES public.users(id) ON DELETE SET NULL;
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ;
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS confirmation_sent_at TIMESTAMPTZ;

-- 5g. Public reference code the customer can quote ("HV-7K2M9Q").
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS reference_code TEXT;

CREATE OR REPLACE FUNCTION public.generate_booking_reference()
RETURNS TEXT AS $$
DECLARE
    -- Crockford-ish alphabet: no I, O, 0, 1 to avoid read-aloud confusion.
    alphabet TEXT := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    result TEXT := '';
    i INT;
BEGIN
    FOR i IN 1..6 LOOP
        result := result || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1);
    END LOOP;
    RETURN 'HV-' || result;
END;
$$ LANGUAGE plpgsql;

-- Backfill end_time / duration for existing rows using the JSONB service snapshot,
-- falling back to 30 minutes.
UPDATE public.appointments a
   SET total_duration_minutes = COALESCE(
           NULLIF((
               SELECT sum(COALESCE(
                   (s->>'duration_minutes')::int,
                   (s->>'duration_mins')::int,   -- tolerate the old buggy key
                   30
               ))
               FROM jsonb_array_elements(
                   CASE WHEN jsonb_typeof(a.services) = 'array' THEN a.services ELSE '[]'::jsonb END
               ) s
           ), 0),
           30
       )
 WHERE total_duration_minutes IS NULL;

UPDATE public.appointments
   SET end_time = (start_time + (total_duration_minutes || ' minutes')::interval)::time
 WHERE end_time IS NULL AND total_duration_minutes IS NOT NULL;

UPDATE public.appointments
   SET reference_code = public.generate_booking_reference()
 WHERE reference_code IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS appointments_reference_code_key
    ON public.appointments (reference_code) WHERE reference_code IS NOT NULL;

-- Compute end_time / duration / reference automatically on write.
CREATE OR REPLACE FUNCTION public.appointments_before_write()
RETURNS TRIGGER AS $$
DECLARE
    computed_duration INT;
    fallback_duration INT;
    attempts INT := 0;
BEGIN
    IF NEW.reference_code IS NULL THEN
        LOOP
            NEW.reference_code := public.generate_booking_reference();
            EXIT WHEN NOT EXISTS (
                SELECT 1 FROM public.appointments WHERE reference_code = NEW.reference_code
            );
            attempts := attempts + 1;
            IF attempts > 20 THEN
                NEW.reference_code := 'HV-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
                EXIT;
            END IF;
        END LOOP;
    END IF;

    IF NEW.total_duration_minutes IS NULL THEN
        SELECT COALESCE(default_service_duration_minutes, 30)
          INTO fallback_duration
          FROM public.branch_booking_settings
         WHERE branch_id = NEW.branch_id;
        fallback_duration := COALESCE(fallback_duration, 30);

        SELECT NULLIF(sum(COALESCE(
                   (s->>'duration_minutes')::int,
                   (s->>'duration_mins')::int,
                   fallback_duration
               )), 0)
          INTO computed_duration
          FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(NEW.services) = 'array' THEN NEW.services ELSE '[]'::jsonb END
          ) s;

        NEW.total_duration_minutes := COALESCE(computed_duration, fallback_duration);
    END IF;

    IF NEW.end_time IS NULL THEN
        NEW.end_time := (NEW.start_time + (NEW.total_duration_minutes || ' minutes')::interval)::time;
    END IF;

    -- Stamp lifecycle timestamps on transitions.
    IF TG_OP = 'UPDATE' THEN
        IF NEW.status = 'CANCELLED' AND OLD.status <> 'CANCELLED' AND NEW.cancelled_at IS NULL THEN
            NEW.cancelled_at := NOW();
        END IF;
        IF NEW.status = 'COMPLETED' AND OLD.status <> 'COMPLETED' AND NEW.completed_at IS NULL THEN
            NEW.completed_at := NOW();
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_appointments_before_write ON public.appointments;
CREATE TRIGGER trg_appointments_before_write
    BEFORE INSERT OR UPDATE ON public.appointments
    FOR EACH ROW EXECUTE FUNCTION public.appointments_before_write();

-- Indexes for the availability query and the staff list.
CREATE INDEX IF NOT EXISTS idx_appointments_availability
    ON public.appointments (branch_id, appointment_date, start_time)
    WHERE status IN ('SCHEDULED', 'COMPLETED');

CREATE INDEX IF NOT EXISTS idx_appointments_phone_date
    ON public.appointments (customer_phone, appointment_date);

CREATE INDEX IF NOT EXISTS idx_appointments_customer  ON public.appointments (customer_id) WHERE customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_appointments_invoice   ON public.appointments (invoice_id)  WHERE invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_appointments_org_date  ON public.appointments (org_id, appointment_date);

-- Basic sanity constraints that were missing entirely.
DO $$ BEGIN
    ALTER TABLE public.appointments
        ADD CONSTRAINT appointments_phone_format
        CHECK (customer_phone ~ '^[0-9]{10,15}$');
EXCEPTION WHEN duplicate_object THEN null;
          WHEN check_violation THEN
              RAISE NOTICE 'Skipped appointments_phone_format: existing rows violate it. Clean them, then add manually.';
END $$;


-- ====================================================================================
-- SECTION 6 — AVAILABILITY ENGINE
-- ====================================================================================
-- Duration- and capacity-aware. Returns one row per slot with a taken/capacity count.
-- Called by the Next.js server (service role), never by the browser.

CREATE OR REPLACE FUNCTION public.get_branch_availability(
    p_branch_id UUID,
    p_date DATE,
    p_duration_minutes INTEGER DEFAULT NULL
)
RETURNS TABLE (
    slot_time TIME,
    slot_end_time TIME,
    is_available BOOLEAN,
    booked_count INTEGER,
    capacity INTEGER,
    unavailable_reason TEXT
) AS $$
DECLARE
    v_settings RECORD;
    v_override RECORD;
    v_has_override BOOLEAN := FALSE;
    v_duration INT;
    v_dow SMALLINT;
    v_now_ist TIMESTAMP;
    v_today_ist DATE;
    v_min_start TIMESTAMP;
    v_shift RECORD;
    v_cursor TIME;
    v_slot_end TIME;
    v_taken INT;
    -- Cursors held as intervals-from-midnight so a slot that would cross 24:00
    -- compares correctly instead of silently wrapping to 00:xx.
    v_cursor_iv INTERVAL;
    v_end_iv INTERVAL;
    v_close_iv INTERVAL;
BEGIN
    SELECT * INTO v_settings FROM public.branch_booking_settings WHERE branch_id = p_branch_id;
    IF NOT FOUND OR v_settings.is_booking_enabled IS NOT TRUE THEN
        RETURN;  -- booking disabled → no slots
    END IF;

    v_duration := COALESCE(p_duration_minutes, v_settings.default_service_duration_minutes, 30)
                  + COALESCE(v_settings.buffer_minutes, 0);

    -- All salon-facing time is Asia/Kolkata wall-clock. The DB server runs UTC, so
    -- CURRENT_DATE / NOW() must be converted or "today" is wrong between 00:00–05:30 IST.
    -- (This is exactly the timezone bug the old React page had.)
    v_now_ist   := (NOW() AT TIME ZONE 'Asia/Kolkata');
    v_today_ist := v_now_ist::date;
    v_min_start := v_now_ist + (COALESCE(v_settings.min_advance_minutes, 0) || ' minutes')::interval;

    -- Horizon check, in IST.
    IF p_date < v_today_ist OR p_date > (v_today_ist + v_settings.max_advance_days) THEN
        RETURN;
    END IF;

    -- Date override wins over the weekly pattern.
    SELECT * INTO v_override
      FROM public.branch_hour_overrides
     WHERE branch_id = p_branch_id AND override_date = p_date;

    v_has_override := FOUND;

    IF v_has_override AND v_override.is_closed THEN
        RETURN;  -- closed that specific day (holiday etc.)
    END IF;

    v_dow := EXTRACT(DOW FROM p_date)::smallint;

    FOR v_shift IN
        SELECT s.open_time, s.close_time
          FROM (
              -- Case A: an open override exists → it is the only shift that day.
              SELECT v_override.open_time AS open_time,
                     v_override.close_time AS close_time
               WHERE v_has_override
              UNION ALL
              -- Case B: no override → use the weekly rows for this day-of-week.
              SELECT h.open_time, h.close_time
                FROM public.branch_operating_hours h
               WHERE NOT v_has_override
                 AND h.branch_id = p_branch_id
                 AND h.day_of_week = v_dow
                 AND h.is_closed IS FALSE
          ) s
         ORDER BY s.open_time
    LOOP
        v_cursor_iv := v_shift.open_time - '00:00'::time;
        v_close_iv  := v_shift.close_time - '00:00'::time;

        LOOP
            v_end_iv := v_cursor_iv + (v_duration || ' minutes')::interval;
            -- Slot must finish within the shift AND within the same day.
            EXIT WHEN v_end_iv > v_close_iv OR v_end_iv > INTERVAL '24 hours';

            v_cursor   := ('00:00'::time + v_cursor_iv)::time;
            v_slot_end := ('00:00'::time + v_end_iv)::time;

            -- Count OVERLAPPING appointments: [start, end) intersects [cursor, slot_end)
            SELECT count(*)::int INTO v_taken
              FROM public.appointments a
             WHERE a.branch_id = p_branch_id
               AND a.appointment_date = p_date
               AND a.status IN ('SCHEDULED', 'COMPLETED')
               AND a.start_time < v_slot_end
               AND COALESCE(a.end_time, (a.start_time + '30 minutes'::interval)::time) > v_cursor;

            slot_time     := v_cursor;
            slot_end_time := v_slot_end;
            booked_count  := v_taken;
            capacity      := v_settings.max_concurrent_bookings;

            IF (p_date + v_cursor) < v_min_start THEN
                is_available := FALSE;
                unavailable_reason := 'TOO_SOON';
            ELSIF v_taken >= v_settings.max_concurrent_bookings THEN
                is_available := FALSE;
                unavailable_reason := 'FULL';
            ELSE
                is_available := TRUE;
                unavailable_reason := NULL;
            END IF;

            RETURN NEXT;

            v_cursor_iv := v_cursor_iv + (v_settings.slot_interval_minutes || ' minutes')::interval;
        END LOOP;
    END LOOP;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;


-- ====================================================================================
-- SECTION 7 — ATOMIC BOOKING CREATION (race-condition safe)
-- ====================================================================================
-- Re-validates capacity INSIDE a transaction with an advisory lock on
-- (branch, date), so two simultaneous requests cannot both win the last chair.

CREATE OR REPLACE FUNCTION public.create_booking(
    p_branch_id UUID,
    p_date DATE,
    p_start_time TIME,
    p_customer_phone TEXT,
    p_customer_name TEXT,
    p_services JSONB,
    p_customer_notes TEXT DEFAULT NULL,
    p_source booking_source DEFAULT 'PUBLIC_PORTAL',
    p_is_phone_verified BOOLEAN DEFAULT FALSE
)
-- OUT params are deliberately prefixed so they cannot shadow column names inside
-- the function body (a bare `reference_code` would be ambiguous in RETURNING).
RETURNS TABLE (
    out_appointment_id UUID,
    out_reference_code TEXT,
    out_success BOOLEAN,
    out_error_code TEXT,
    out_error_message TEXT
) AS $$
DECLARE
    v_settings RECORD;
    v_org_id UUID;
    v_duration INT;
    v_end_time TIME;
    v_taken INT;
    v_customer_id UUID;
    v_new_id UUID;
    v_new_ref TEXT;
    v_estimated NUMERIC(10,2);
    v_daily_count INT;
    v_active_count INT;
    v_slot_ok BOOLEAN;
BEGIN
    SELECT b.org_id INTO v_org_id FROM public.branches b WHERE b.id = p_branch_id AND b.is_active IS NOT FALSE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'BRANCH_NOT_FOUND', 'This salon is not available for booking.';
        RETURN;
    END IF;

    SELECT * INTO v_settings FROM public.branch_booking_settings WHERE branch_id = p_branch_id;
    IF NOT FOUND OR v_settings.is_booking_enabled IS NOT TRUE THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'BOOKING_DISABLED', 'This salon is not accepting online bookings.';
        RETURN;
    END IF;

    IF v_settings.require_otp AND NOT p_is_phone_verified THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'PHONE_NOT_VERIFIED', 'Please verify your phone number first.';
        RETURN;
    END IF;

    -- Serialize all booking attempts for this branch+date.
    PERFORM pg_advisory_xact_lock(hashtext(p_branch_id::text || p_date::text));

    -- Abuse ceilings.
    SELECT count(*)::int INTO v_daily_count
      FROM public.appointments
     WHERE customer_phone = p_customer_phone
       AND appointment_date = p_date
       AND status <> 'CANCELLED';

    IF v_daily_count >= COALESCE(v_settings.max_bookings_per_phone_per_day, 3) THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'DAILY_LIMIT',
            'You already have the maximum number of bookings for this day.';
        RETURN;
    END IF;

    SELECT count(*)::int INTO v_active_count
      FROM public.appointments
     WHERE customer_phone = p_customer_phone
       AND status = 'SCHEDULED'
       -- IST "today", not the server's UTC date.
       AND appointment_date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date;

    IF v_active_count >= COALESCE(v_settings.max_active_bookings_per_phone, 3) THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'ACTIVE_LIMIT',
            'You have too many upcoming bookings. Please complete or cancel one first.';
        RETURN;
    END IF;

    -- Duration from the submitted service snapshot.
    SELECT COALESCE(NULLIF(sum(COALESCE(
               (s->>'duration_minutes')::int,
               v_settings.default_service_duration_minutes
           )), 0), v_settings.default_service_duration_minutes),
           COALESCE(sum(COALESCE((s->>'default_price')::numeric, 0)), 0)
      INTO v_duration, v_estimated
      FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(p_services) = 'array' THEN p_services ELSE '[]'::jsonb END
      ) s;

    v_duration := COALESCE(v_duration, 30);
    v_end_time := (p_start_time + ((v_duration + COALESCE(v_settings.buffer_minutes,0)) || ' minutes')::interval)::time;

    -- The requested start must be a slot the engine actually offers.
    SELECT EXISTS (
        SELECT 1 FROM public.get_branch_availability(p_branch_id, p_date, v_duration) av
         WHERE av.slot_time = p_start_time AND av.is_available
    ) INTO v_slot_ok;

    IF NOT v_slot_ok THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'SLOT_UNAVAILABLE',
            'Sorry, that time was just taken. Please pick another slot.';
        RETURN;
    END IF;

    -- Re-check raw capacity under the lock (belt and braces).
    SELECT count(*)::int INTO v_taken
      FROM public.appointments a
     WHERE a.branch_id = p_branch_id
       AND a.appointment_date = p_date
       AND a.status IN ('SCHEDULED', 'COMPLETED')
       AND a.start_time < v_end_time
       AND COALESCE(a.end_time, (a.start_time + '30 minutes'::interval)::time) > p_start_time;

    IF v_taken >= v_settings.max_concurrent_bookings THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'SLOT_UNAVAILABLE',
            'Sorry, that time was just taken. Please pick another slot.';
        RETURN;
    END IF;

    -- Upsert the customer so bookings feed the CRM.
    -- `customers` is unqualified in ON CONFLICT because Postgres does not accept a
    -- schema-qualified name there; it resolves to the target table.
    INSERT INTO public.customers AS c (org_id, branch_id, phone_number, full_name)
    VALUES (v_org_id, p_branch_id, p_customer_phone, NULLIF(btrim(COALESCE(p_customer_name, '')), ''))
    ON CONFLICT (org_id, phone_number) DO UPDATE
        SET full_name = COALESCE(c.full_name, EXCLUDED.full_name)
    RETURNING c.id INTO v_customer_id;

    IF v_customer_id IS NULL THEN
        SELECT id INTO v_customer_id FROM public.customers
         WHERE org_id = v_org_id AND phone_number = p_customer_phone;
    END IF;

    INSERT INTO public.appointments AS a (
        org_id, branch_id, customer_id, customer_phone, customer_name,
        appointment_date, start_time, end_time, total_duration_minutes,
        services, estimated_total, status, source, is_phone_verified, customer_notes
    ) VALUES (
        v_org_id, p_branch_id, v_customer_id, p_customer_phone,
        NULLIF(btrim(COALESCE(p_customer_name, '')), ''),
        p_date, p_start_time, v_end_time, v_duration,
        COALESCE(p_services, '[]'::jsonb), v_estimated,
        'SCHEDULED', p_source, p_is_phone_verified, NULLIF(btrim(COALESCE(p_customer_notes,'')), '')
    )
    RETURNING a.id, a.reference_code INTO v_new_id, v_new_ref;

    RETURN QUERY SELECT v_new_id, v_new_ref, TRUE, NULL::text, NULL::text;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;


-- ====================================================================================
-- SECTION 8 — PUBLIC SALON LOOKUP BY SLUG
-- ====================================================================================
-- Returns ONLY publishable fields. This is what the Next.js server calls to render
-- the storefront — note there is no phone/name of any customer anywhere in it.

CREATE OR REPLACE FUNCTION public.get_public_salon_by_slug(p_slug TEXT)
RETURNS TABLE (
    kind TEXT,                -- 'BRANCH' | 'ORG'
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
    -- Branch slug first (the common case).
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
     WHERE b.slug = p_slug
       AND b.is_active IS NOT FALSE
       AND o.is_active IS NOT FALSE
       AND COALESCE(sp.is_published, 'DRAFT') = 'PUBLISHED';

    IF FOUND THEN RETURN; END IF;

    -- Org-level slug → one row per bookable branch, so the page can render a picker.
    RETURN QUERY
    SELECT 'ORG'::text, b.id, b.org_id, o.slug, o.name, b.name,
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
      FROM public.organizations o
      JOIN public.branches b ON b.org_id = o.id AND b.is_active IS NOT FALSE
      LEFT JOIN public.salon_profiles sp ON sp.branch_id = b.id
      LEFT JOIN public.branch_booking_settings bs ON bs.branch_id = b.id
     WHERE o.slug = p_slug
       AND o.is_active IS NOT FALSE
       AND COALESCE(sp.is_published, 'DRAFT') = 'PUBLISHED'
     ORDER BY b.name;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- `catalog_items.branch_id` was added by a later migration that may not have been
-- applied to every environment (it is absent from docs/structre.md, the live dump).
-- Ensure it exists so get_public_services below can rely on it.
ALTER TABLE public.catalog_items ADD COLUMN IF NOT EXISTS branch_id UUID
    REFERENCES public.branches(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_catalog_items_branch
    ON public.catalog_items (branch_id) WHERE branch_id IS NOT NULL;

-- Public service list for a branch: org-wide items (branch_id NULL) + this branch's own.
CREATE OR REPLACE FUNCTION public.get_public_services(p_branch_id UUID)
RETURNS TABLE (
    id UUID,
    name TEXT,
    default_price NUMERIC,
    duration_minutes INTEGER
) AS $$
BEGIN
    RETURN QUERY
    SELECT ci.id, ci.name, ci.default_price,
           COALESCE(ci.duration_minutes, 30)
      FROM public.catalog_items ci
      JOIN public.branches b ON b.id = p_branch_id
     WHERE ci.org_id = b.org_id
       AND ci.type = 'SERVICE'
       AND ci.is_active = TRUE
       -- include org-wide items (branch_id NULL) plus this branch's own items
       AND (ci.branch_id IS NULL OR ci.branch_id = p_branch_id)
     ORDER BY ci.name;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;


-- ====================================================================================
-- SECTION 9 — OTP VERIFICATION
-- ====================================================================================

CREATE TABLE IF NOT EXISTS public.booking_otp_verifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    phone TEXT NOT NULL,
    branch_id UUID REFERENCES public.branches(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,             -- SHA-256 of the code + pepper. Never the plaintext.
    expires_at TIMESTAMPTZ NOT NULL,
    attempts INTEGER DEFAULT 0,
    max_attempts INTEGER DEFAULT 5,
    verified_at TIMESTAMPTZ,
    consumed_at TIMESTAMPTZ,             -- set when a booking uses this verification
    request_ip TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_otp_phone_active
    ON public.booking_otp_verifications (phone, expires_at DESC)
    WHERE verified_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_otp_verified
    ON public.booking_otp_verifications (phone, verified_at DESC)
    WHERE verified_at IS NOT NULL AND consumed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_otp_cleanup ON public.booking_otp_verifications (expires_at);

-- Housekeeping: call from a cron/pg_cron job.
CREATE OR REPLACE FUNCTION public.cleanup_expired_otps()
RETURNS INTEGER AS $$
DECLARE deleted_count INTEGER;
BEGIN
    DELETE FROM public.booking_otp_verifications
     WHERE expires_at < NOW() - INTERVAL '1 day';
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$ LANGUAGE plpgsql;


-- ====================================================================================
-- SECTION 10 — 🔒 RLS LOCKDOWN  (the security fix)
-- ====================================================================================
-- The old portal used the anon key from the browser, which forced USING(true) policies
-- and leaked every salon's customer PII. The new portal is server-rendered and uses the
-- service role, which BYPASSES RLS entirely — so anon needs no table access at all.

-- 10a. Drop the dangerous anonymous policies.
DROP POLICY IF EXISTS "Allow public insert to appointments"             ON public.appointments;
DROP POLICY IF EXISTS "Allow public read appointments for availability" ON public.appointments;
DROP POLICY IF EXISTS "Allow public read for organizations"             ON public.organizations;
DROP POLICY IF EXISTS "Allow public read for active branches"           ON public.branches;
DROP POLICY IF EXISTS "Allow public read for active catalog items"      ON public.catalog_items;

-- 10b. Enable RLS on everything new. No policies for anon = deny by default.
ALTER TABLE public.salon_profiles            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branch_booking_settings   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branch_operating_hours    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branch_hour_overrides     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.booking_otp_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reserved_slugs            ENABLE ROW LEVEL SECURITY;

-- 10c. Staff access to the new config tables, mirroring the existing JWT pattern.
--      OWNER = whole org. MANAGER/STAFF = their branch.
DROP POLICY IF EXISTS "Staff read salon profile" ON public.salon_profiles;
CREATE POLICY "Staff read salon profile" ON public.salon_profiles FOR SELECT
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
);

DROP POLICY IF EXISTS "Owner manage salon profile" ON public.salon_profiles;
CREATE POLICY "Owner manage salon profile" ON public.salon_profiles FOR ALL
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
)
WITH CHECK (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
);

DROP POLICY IF EXISTS "Staff read booking settings" ON public.branch_booking_settings;
CREATE POLICY "Staff read booking settings" ON public.branch_booking_settings FOR SELECT
USING (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid);

DROP POLICY IF EXISTS "Owner manage booking settings" ON public.branch_booking_settings;
CREATE POLICY "Owner manage booking settings" ON public.branch_booking_settings FOR ALL
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
)
WITH CHECK (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
);

-- Hours tables have no org_id; resolve through branches.
DROP POLICY IF EXISTS "Staff read operating hours" ON public.branch_operating_hours;
CREATE POLICY "Staff read operating hours" ON public.branch_operating_hours FOR SELECT
USING (EXISTS (
    SELECT 1 FROM public.branches b
     WHERE b.id = branch_operating_hours.branch_id
       AND b.org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
));

DROP POLICY IF EXISTS "Owner manage operating hours" ON public.branch_operating_hours;
CREATE POLICY "Owner manage operating hours" ON public.branch_operating_hours FOR ALL
USING (EXISTS (
    SELECT 1 FROM public.branches b
     WHERE b.id = branch_operating_hours.branch_id
       AND b.org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
       AND auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
))
WITH CHECK (EXISTS (
    SELECT 1 FROM public.branches b
     WHERE b.id = branch_operating_hours.branch_id
       AND b.org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
       AND auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
));

DROP POLICY IF EXISTS "Staff read hour overrides" ON public.branch_hour_overrides;
CREATE POLICY "Staff read hour overrides" ON public.branch_hour_overrides FOR SELECT
USING (EXISTS (
    SELECT 1 FROM public.branches b
     WHERE b.id = branch_hour_overrides.branch_id
       AND b.org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
));

DROP POLICY IF EXISTS "Managers manage hour overrides" ON public.branch_hour_overrides;
CREATE POLICY "Managers manage hour overrides" ON public.branch_hour_overrides FOR ALL
USING (EXISTS (
    SELECT 1 FROM public.branches b
     WHERE b.id = branch_hour_overrides.branch_id
       AND b.org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
       AND auth.jwt() -> 'app_metadata' ->> 'role' IN ('OWNER', 'MANAGER')
))
WITH CHECK (EXISTS (
    SELECT 1 FROM public.branches b
     WHERE b.id = branch_hour_overrides.branch_id
       AND b.org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
       AND auth.jwt() -> 'app_metadata' ->> 'role' IN ('OWNER', 'MANAGER')
));

-- OTP table: service role only. No policy for authenticated/anon at all.

-- 10d. Staff can now also INSERT appointments (walk-in → booking) and mark COMPLETED.
DROP POLICY IF EXISTS "Staff insert branch appointments" ON public.appointments;
CREATE POLICY "Staff insert branch appointments" ON public.appointments FOR INSERT
WITH CHECK (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
);

-- 10e. Revoke any lingering anon grants at the privilege level, belt-and-braces.
REVOKE ALL ON public.appointments               FROM anon;
REVOKE ALL ON public.salon_profiles             FROM anon;
REVOKE ALL ON public.branch_booking_settings    FROM anon;
REVOKE ALL ON public.branch_operating_hours     FROM anon;
REVOKE ALL ON public.branch_hour_overrides      FROM anon;
REVOKE ALL ON public.booking_otp_verifications  FROM anon;

-- 10f. The RPCs are SECURITY DEFINER and safe to expose, but the new portal calls them
--      with the service role anyway. Grant to authenticated only (staff previews).
REVOKE ALL ON FUNCTION public.get_public_salon_by_slug(TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.get_public_services(UUID) FROM anon;
REVOKE ALL ON FUNCTION public.get_branch_availability(UUID, DATE, INTEGER) FROM anon;
REVOKE ALL ON FUNCTION public.create_booking(UUID, DATE, TIME, TEXT, TEXT, JSONB, TEXT, booking_source, BOOLEAN) FROM anon;

GRANT EXECUTE ON FUNCTION public.get_public_salon_by_slug(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_services(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_branch_availability(UUID, DATE, INTEGER) TO authenticated;


-- ====================================================================================
-- SECTION 11 — NOTIFICATION TRIGGER FIX
-- ====================================================================================
-- Old version notified EVERY member of the org, including other branches, and its
-- action_data pointed at a tab key that doesn't exist. Scope it to the branch.

CREATE OR REPLACE FUNCTION public.notify_new_appointment()
RETURNS TRIGGER AS $$
DECLARE
    staff_member RECORD;
    customer_label TEXT;
    service_summary TEXT;
BEGIN
    -- Don't notify for unverified/pending rows.
    -- Compared as ::text on purpose: an enum comparison would raise
    -- "invalid input value for enum" if PENDING_VERIFICATION was never added, whereas
    -- the text form simply evaluates false. This keeps the trigger working whether or
    -- not the optional Section 0b enum value is present.
    IF NEW.status::text = 'PENDING_VERIFICATION' THEN
        RETURN NEW;
    END IF;

    customer_label := COALESCE(NULLIF(btrim(NEW.customer_name), ''),
                               'A customer (' || NEW.customer_phone || ')');

    SELECT string_agg(COALESCE(s->>'name', s->>'item_name', 'Service'), ', ')
      INTO service_summary
      FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(NEW.services) = 'array' THEN NEW.services ELSE '[]'::jsonb END
      ) s;

    -- Only staff assigned to THIS branch, plus all owners of the org.
    FOR staff_member IN
        SELECT DISTINCT m.user_id
          FROM public.memberships m
          LEFT JOIN public.staff_branch_assignments sba
                 ON sba.user_id = m.user_id AND sba.branch_id = NEW.branch_id
         WHERE m.org_id = NEW.org_id
           AND m.is_active IS NOT FALSE
           AND (sba.id IS NOT NULL OR m.role = 'OWNER')
    LOOP
        INSERT INTO public.app_notifications (
            org_id, branch_id, user_id, category, title, message, action_data
        ) VALUES (
            NEW.org_id, NEW.branch_id, staff_member.user_id,
            'SYSTEM',
            'New Appointment Booked',
            customer_label || ' booked '
                || COALESCE(service_summary, 'an appointment')
                || ' for ' || to_char(NEW.appointment_date, 'Mon DD')
                || ' at ' || to_char(NEW.start_time, 'HH12:MI AM')
                || '.',
            jsonb_build_object(
                'route', '/',
                'tab', 'appointments',
                'appointment_id', NEW.id,
                'reference_code', NEW.reference_code
            )
        );
    END LOOP;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trigger_notify_new_appointment ON public.appointments;
CREATE TRIGGER trigger_notify_new_appointment
    AFTER INSERT ON public.appointments
    FOR EACH ROW EXECUTE FUNCTION public.notify_new_appointment();


-- ====================================================================================
-- SECTION 12 — updated_at TOUCH TRIGGERS
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.touch_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_touch_salon_profiles ON public.salon_profiles;
CREATE TRIGGER trg_touch_salon_profiles BEFORE UPDATE ON public.salon_profiles
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS trg_touch_booking_settings ON public.branch_booking_settings;
CREATE TRIGGER trg_touch_booking_settings BEFORE UPDATE ON public.branch_booking_settings
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- (No explicit COMMIT: the whole file runs inside the client's implicit transaction.
--  See "HOW TO RUN THIS FILE" at the top.)

-- ====================================================================================
-- POST-MIGRATION VERIFICATION — run these and eyeball the output
-- ====================================================================================
-- 1) Every org/branch has a slug:
--    SELECT count(*) FROM organizations WHERE slug IS NULL;   -- expect 0
--    SELECT count(*) FROM branches      WHERE slug IS NULL;   -- expect 0
--    SELECT slug, name FROM branches ORDER BY slug;
--
-- 2) Profiles + settings + hours exist for every branch:
--    SELECT count(*) FROM branches b LEFT JOIN salon_profiles sp ON sp.branch_id=b.id WHERE sp.branch_id IS NULL;
--    SELECT count(*) FROM branches b LEFT JOIN branch_booking_settings s ON s.branch_id=b.id WHERE s.branch_id IS NULL;
--    SELECT branch_id, count(*) FROM branch_operating_hours GROUP BY 1;  -- expect 7 each
--
-- 3) The anon holes are closed — this must return ZERO rows:
--    SELECT policyname, tablename FROM pg_policies
--     WHERE schemaname='public'
--       AND tablename IN ('appointments','organizations','branches','catalog_items')
--       AND qual = 'true';
--
-- 4) Availability engine sanity check:
--    SELECT * FROM get_branch_availability(
--        (SELECT id FROM branches LIMIT 1), CURRENT_DATE + 1, 60);
--
-- 5) Confirm anon truly cannot read appointments. From a shell:
--    curl "https://<project>.supabase.co/rest/v1/appointments?select=*" \
--         -H "apikey: <ANON_KEY>"
--    -- expect [] or a permission error, NOT customer data.
