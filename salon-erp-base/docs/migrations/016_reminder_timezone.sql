-- ====================================================================================
-- MIGRATION 016 — claim_due_reminders() RETURNS THE SALON'S TIMEZONE
-- ====================================================================================
-- The T4 reminder template (WHATSAPP_MESSAGE_DESIGN.md §8) has a relative day variable:
-- "your appointment is tomorrow" rather than "on 16 August 2026", because that is how people
-- hold time in their heads.
--
-- Computing "tomorrow" needs to know what day it is FOR THE SALON. The bridge runs on Render
-- in UTC while every salon is IST (+5:30), so a reminder dispatched at 21:00 IST — a normal
-- salon hour — would be computed against a UTC clock already past midnight and would tell a
-- customer their tomorrow-morning appointment is "today".
--
-- 012's claim_due_reminders() already reads salon_profiles.timezone internally to decide WHO
-- is due; it just never returned it. This adds that one column so the sender can format
-- against the same clock the selection used.
--
-- DROP then CREATE, not CREATE OR REPLACE: adding a column to a function's RETURNS TABLE
-- changes its result type, which Postgres refuses to do in place —
-- "cannot change return type of existing function" (42P13).
--
-- HOW TO RUN: whole file, one execution. Idempotent. Requires migration 012.
-- ====================================================================================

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
    -- 🆕 The only addition. Everything else is byte-identical to 012.
    timezone TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_claimed UUID[];
BEGIN
    -- Service role only: this both mutates and hands out customer phone numbers. There is no
    -- staff-facing use for it, so it is not granted to `authenticated` at the bottom.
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

    -- Step 2: decorate the claimed rows with everything the message needs, so the bridge makes
    -- exactly one call and never has to join anything itself.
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
    'bridge needs to send — including the salon''s timezone, so "tomorrow" is computed against '
    'the salon''s clock and not the container''s UTC one. At-most-once by design: stamped '
    'before dispatch. Service role only. See migrations 012 and 016.';

REVOKE ALL ON FUNCTION public.claim_due_reminders(INTEGER) FROM PUBLIC, anon, authenticated;


-- ====================================================================================
-- VERIFY
-- ====================================================================================

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname = 'claim_due_reminders'
           AND 'timezone' = ANY (p.proargnames)
    ) THEN
        RAISE EXCEPTION 'Migration 016 FAILED: claim_due_reminders() does not return timezone';
    END IF;

    RAISE NOTICE 'Migration 016 OK — claim_due_reminders() now returns the salon timezone.';
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECK (optional, run by hand — service role only)
-- ====================================================================================
-- The shape is what matters; it returns zero rows unless something is genuinely due, and
-- running it CLAIMS whatever it returns (stamping reminder_sent_at), so don't run it casually
-- against production expecting a harmless read.
--
--   select appointment_id, salon_name, timezone from claim_due_reminders(1);
-- ====================================================================================
