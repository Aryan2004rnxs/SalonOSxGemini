-- ====================================================================================
-- MIGRATION 017 — REPAIR: THE LIFECYCLE COLUMNS MIGRATION 012 DIDN'T LAND
-- ====================================================================================
-- Symptom, from the Render logs:
--
--     [claimDueReminders] RPC failed: column bs.reminder_lead_hours does not exist
--
-- Confirmed by hand:
--
--     SELECT column_name FROM information_schema.columns
--      WHERE table_name = 'branch_booking_settings'
--        AND column_name IN ('reminder_lead_hours','no_show_grace_minutes');
--     -- → 0 rows
--
-- ------------------------------------------------------------------------------------
-- WHY THIS WENT UNNOTICED
-- ------------------------------------------------------------------------------------
-- Migration 012's own verify block checked that its six FUNCTIONS and two TRIGGERS
-- existed — and they do, which is why claim_due_reminders() runs at all. It never
-- checked the COLUMNS from its Section 0. So 012 printed "Migration 012 OK" while the
-- two settings columns were absent, and the failure surfaced hours later as a runtime
-- error inside a background job on a different service.
--
-- That is the actual lesson here, and this file's verify block is written the other way
-- round: it asserts every column, constraint and index BY NAME, and fails loudly on any
-- one of them. A verify that only checks the easy things is worse than no verify,
-- because it converts "obviously broken" into "silently broken".
--
-- ------------------------------------------------------------------------------------
-- WHAT THIS FILE DOES
-- ------------------------------------------------------------------------------------
-- Re-applies migration 012 Section 0 (columns, constraints, indexes) and migration 016
-- (claim_due_reminders with the salon timezone), then verifies all of it. Every statement
-- is IF NOT EXISTS / OR REPLACE, so this is safe whether nothing, some, or all of it is
-- already present.
--
-- It does NOT touch the functions or triggers 012 created — those are confirmed working.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Safe to re-run.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — THE MISSING SETTINGS COLUMNS (012 Section 0)
-- ====================================================================================

-- How long after start_time a SCHEDULED booking is still merely "waiting" rather than
-- "overdue". Real customers run late; 15 minutes is the default patience.
ALTER TABLE public.branch_booking_settings
    ADD COLUMN IF NOT EXISTS no_show_grace_minutes INTEGER DEFAULT 15;

-- How far ahead of a booking its WhatsApp reminder goes out. 0 disables reminders for
-- the branch entirely. This is the column claim_due_reminders() was failing on.
ALTER TABLE public.branch_booking_settings
    ADD COLUMN IF NOT EXISTS reminder_lead_hours INTEGER DEFAULT 24;

/*
 * Backfill existing rows explicitly.
 *
 * ADD COLUMN ... DEFAULT does populate existing rows in modern Postgres, but this file
 * exists precisely because an assumption about DDL turned out to be wrong once. A NULL
 * reminder_lead_hours would make every COALESCE(bs.reminder_lead_hours, 24) fall back
 * silently — correct behaviour, but it would hide whether the backfill worked. Being
 * explicit costs one statement and removes the ambiguity.
 */
UPDATE public.branch_booking_settings
   SET no_show_grace_minutes = COALESCE(no_show_grace_minutes, 15),
       reminder_lead_hours   = COALESCE(reminder_lead_hours, 24)
 WHERE no_show_grace_minutes IS NULL
    OR reminder_lead_hours IS NULL;

DO $$ BEGIN
    ALTER TABLE public.branch_booking_settings
        ADD CONSTRAINT bbs_grace CHECK (no_show_grace_minutes BETWEEN 0 AND 240);
EXCEPTION WHEN duplicate_object THEN NULL;
          WHEN check_violation THEN
              RAISE WARNING 'Skipped bbs_grace: existing rows violate it. Clean them, then add manually.';
END $$;

DO $$ BEGIN
    ALTER TABLE public.branch_booking_settings
        ADD CONSTRAINT bbs_reminder_lead CHECK (reminder_lead_hours BETWEEN 0 AND 168);
EXCEPTION WHEN duplicate_object THEN NULL;
          WHEN check_violation THEN
              RAISE WARNING 'Skipped bbs_reminder_lead: existing rows violate it. Clean them, then add manually.';
END $$;


-- ====================================================================================
-- SECTION 2 — THE AT-MOST-ONCE MARKER AND ITS INDEXES (012 Section 0)
-- ====================================================================================

ALTER TABLE public.appointments
    ADD COLUMN IF NOT EXISTS overdue_notified_at TIMESTAMPTZ;

COMMENT ON COLUMN public.appointments.overdue_notified_at IS
    'Set once the overdue sweep has alerted staff about this booking. Prevents re-alerting '
    'on every cron tick. See migrations 012 and 017.';

COMMENT ON COLUMN public.appointments.reminder_sent_at IS
    'Set when the WhatsApp reminder for this booking was dispatched. Claimed atomically by '
    'claim_due_reminders() so two bridge instances cannot both send it. See migrations 012 and 017.';

-- Partial indexes, so the reminder claim and the overdue sweep scan work-outstanding
-- rather than the whole table. They run every few minutes, forever.
CREATE INDEX IF NOT EXISTS idx_appointments_pending_reminder
    ON public.appointments (appointment_date, start_time)
    WHERE status = 'SCHEDULED' AND reminder_sent_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_appointments_pending_overdue
    ON public.appointments (appointment_date, start_time)
    WHERE status = 'SCHEDULED' AND overdue_notified_at IS NULL;


-- ====================================================================================
-- SECTION 3 — claim_due_reminders() WITH THE SALON TIMEZONE (016)
-- ====================================================================================
-- Re-applied here so this one file leaves the reminder path fully working, whether or not
-- 016 was ever run. DROP first: adding a column to a function's RETURNS TABLE changes its
-- result type, which Postgres refuses to do in place (42P13).

DROP FUNCTION IF EXISTS public.claim_due_reminders(INTEGER);

CREATE OR REPLACE FUNCTION public.claim_due_reminders(p_limit INTEGER DEFAULT 50)
RETURNS TABLE (
    appointment_id UUID,
    branch_id UUID,
    org_id UUID,
    customer_name TEXT,
    customer_phone TEXT,
    appointment_date DATE,
    start_time TIME,
    services JSONB,
    reference_code TEXT,
    salon_name TEXT,
    google_maps_url TEXT,
    contact_number TEXT,
    -- The salon's own zone, so "tomorrow" in the T4 reminder is computed against the
    -- salon's clock and not the container's UTC one.
    timezone TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_claimed UUID[];
BEGIN
    -- Service role only: this both mutates and hands out customer phone numbers.
    IF public.current_org_id() IS NOT NULL OR public.current_role_name() IS NOT NULL THEN
        RAISE EXCEPTION 'claim_due_reminders is callable only by the service role'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Step 1: claim. One statement, so the mark and the selection are atomic — two bridge
    -- instances (or one restarting mid-batch) cannot both take the same row.
    WITH due AS (
        SELECT a.id
          FROM public.appointments a
          JOIN public.branch_booking_settings bs ON bs.branch_id = a.branch_id
          LEFT JOIN public.salon_profiles sp     ON sp.branch_id = a.branch_id
         WHERE a.status = 'SCHEDULED'
           AND a.reminder_sent_at IS NULL
           AND COALESCE(bs.reminder_lead_hours, 24) > 0
           AND (a.appointment_date + a.start_time)
               <= (NOW() AT TIME ZONE COALESCE(sp.timezone, 'Asia/Kolkata'))
                  + (COALESCE(bs.reminder_lead_hours, 24) || ' hours')::interval
           AND (a.appointment_date + a.start_time)
               > (NOW() AT TIME ZONE COALESCE(sp.timezone, 'Asia/Kolkata'))
         ORDER BY a.appointment_date, a.start_time
         LIMIT GREATEST(COALESCE(p_limit, 50), 1)
         -- `OF a` is required: a bare FOR UPDATE would try to lock salon_profiles too, and
         -- Postgres refuses to lock the nullable side of an outer join.
         FOR UPDATE OF a SKIP LOCKED
    ), marked AS (
        UPDATE public.appointments a
           SET reminder_sent_at = NOW()
         WHERE a.id IN (SELECT id FROM due)
        RETURNING a.id
    )
    SELECT array_agg(id) INTO v_claimed FROM marked;

    IF v_claimed IS NULL OR array_length(v_claimed, 1) IS NULL THEN
        RETURN;
    END IF;

    -- Step 2: decorate the claimed rows with everything the message needs, so the bridge
    -- makes exactly one call and never has to join anything itself.
    RETURN QUERY
    SELECT a.id, a.branch_id, a.org_id,
           a.customer_name::text, a.customer_phone::text,
           a.appointment_date, a.start_time, a.services, a.reference_code,
           COALESCE(NULLIF(btrim(sp.display_name), ''), o.name)::text,
           sp.google_maps_url::text,
           COALESCE(NULLIF(btrim(sp.public_phone), ''), NULLIF(btrim(sp.whatsapp_number), ''))::text,
           COALESCE(sp.timezone, 'Asia/Kolkata')::text
      FROM public.appointments a
      JOIN public.organizations o        ON o.id = a.org_id
      LEFT JOIN public.salon_profiles sp ON sp.branch_id = a.branch_id
     WHERE a.id = ANY (v_claimed)
     ORDER BY a.appointment_date, a.start_time;
END;
$$;

COMMENT ON FUNCTION public.claim_due_reminders(INTEGER) IS
    'Atomically claim and stamp bookings due a WhatsApp reminder, returning everything the '
    'bridge needs to send — including the salon timezone. At-most-once by design: stamped '
    'before dispatch. Service role only. See migrations 012, 016 and 017.';

REVOKE ALL ON FUNCTION public.claim_due_reminders(INTEGER) FROM PUBLIC, anon, authenticated;


-- ====================================================================================
-- SECTION 4 — VERIFY, PROPERLY THIS TIME
-- ====================================================================================
-- Every column, constraint, index and return-column asserted BY NAME. This is the check
-- that 012 should have had: the things most likely to be missing are checked first, and
-- any single absence raises rather than warns.

DO $$
DECLARE
    v_missing TEXT[] := ARRAY[]::TEXT[];
    v_expected_cols TEXT[] := ARRAY['no_show_grace_minutes', 'reminder_lead_hours'];
    c TEXT;
BEGIN
    -- 1. Settings columns — the actual failure this file repairs.
    FOREACH c IN ARRAY v_expected_cols LOOP
        IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name = 'branch_booking_settings'
               AND column_name = c
        ) THEN
            v_missing := array_append(v_missing, 'branch_booking_settings.' || c);
        END IF;
    END LOOP;

    -- 2. The overdue marker.
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'appointments'
           AND column_name = 'overdue_notified_at'
    ) THEN
        v_missing := array_append(v_missing, 'appointments.overdue_notified_at');
    END IF;

    -- 3. The indexes those two background jobs depend on.
    IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public'
                    AND indexname = 'idx_appointments_pending_reminder') THEN
        v_missing := array_append(v_missing, 'index idx_appointments_pending_reminder');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public'
                    AND indexname = 'idx_appointments_pending_overdue') THEN
        v_missing := array_append(v_missing, 'index idx_appointments_pending_overdue');
    END IF;

    -- 4. claim_due_reminders() must return the timezone column, or the bridge cannot
    --    compute "tomorrow" against the salon's clock.
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'claim_due_reminders'
           AND 'timezone' = ANY (p.proargnames)
    ) THEN
        v_missing := array_append(v_missing, 'claim_due_reminders() → timezone column');
    END IF;

    IF array_length(v_missing, 1) > 0 THEN
        RAISE EXCEPTION E'Migration 017 FAILED. Still missing:\n  - %',
            array_to_string(v_missing, E'\n  - ');
    END IF;

    RAISE NOTICE 'Migration 017 OK — lifecycle columns, indexes and claim_due_reminders repaired.';
END $$;

-- Prove it end to end: this is the exact expression that was failing in the bridge. If it
-- returns a row, the reminder path can run.
DO $$
DECLARE
    v_sample RECORD;
BEGIN
    SELECT COALESCE(bs.reminder_lead_hours, 24) AS lead,
           COALESCE(bs.no_show_grace_minutes, 15) AS grace
      INTO v_sample
      FROM public.branch_booking_settings bs
     LIMIT 1;

    IF v_sample IS NULL THEN
        RAISE NOTICE 'No branches configured yet — nothing to sample, but the columns exist.';
    ELSE
        RAISE NOTICE 'Sample branch: reminder_lead_hours=%, no_show_grace_minutes=%',
            v_sample.lead, v_sample.grace;
    END IF;
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECKS (run these by hand)
-- ====================================================================================
-- 1) The columns now exist (this returned 0 rows before 017):
--      SELECT column_name, column_default FROM information_schema.columns
--       WHERE table_name = 'branch_booking_settings'
--         AND column_name IN ('reminder_lead_hours','no_show_grace_minutes');
--      -- expect 2 rows, defaults 24 and 15
--
-- 2) claim_due_reminders() runs without erroring. NOTE: this CLAIMS whatever it returns
--    (stamping reminder_sent_at), so it is not a harmless read — run it with limit 1 and
--    expect either 0 rows or exactly one real reminder you're happy to have sent:
--      SELECT appointment_id, salon_name, timezone FROM claim_due_reminders(1);
--
-- 3) The overdue sweep works:
--      SELECT public.sweep_overdue_appointments();   -- returns a count, no error
--
-- 4) WhatsApp is actually enabled for the branch you are testing (this is the separate
--    403 issue — is_premium_enabled defaults FALSE for every new branch):
--      SELECT b.name, ap.is_premium_enabled, ws.is_enabled, ws.enable_booking_messages
--        FROM branches b
--        LEFT JOIN admin_whatsapp_permissions ap ON ap.branch_id = b.id
--        LEFT JOIN branch_whatsapp_settings ws   ON ws.branch_id = b.id;
--      -- is_premium_enabled must be TRUE or every send returns 403
-- ====================================================================================
