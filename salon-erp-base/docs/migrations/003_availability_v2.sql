-- ====================================================================================
-- MIGRATION 003 — AVAILABILITY ENGINE v2 (closure- and pause-aware)
-- ====================================================================================
-- THE LAST DATABASE STEP before the Next.js portal can be built correctly.
--
-- Applied so far: 001, 001a, 002a, 002b, 002c, 002d.
--
-- ====================================================================================
-- WHY THIS IS REQUIRED
-- ====================================================================================
-- 001's get_branch_availability() predates 002a/002b. It reads branch_operating_hours
-- and branch_hour_overrides, but knows NOTHING about:
--
--   • branch_closures            (002b) — "closed for renovation Aug 3–17"
--   • bookings_paused_until      (002a) — the "stop taking bookings now" button
--   • salon_profiles.timezone    (002a) — hardcodes Asia/Kolkata instead of reading it
--   • google_business_status     (002a) — CLOSED_PERMANENTLY should offer no slots
--
-- Consequence today: an owner marks the salon closed, and the portal keeps handing out
-- slots. create_booking() calls get_branch_availability() to validate, so the booking
-- succeeds too. This closes that hole.
--
-- Also fixes a latent bug in 001: create_booking() ignores requires_approval (002a), so
-- salons wanting to confirm bookings by hand were silently auto-confirming.
--
-- HOW TO RUN: whole file, one execution. Replaces two functions in place; no schema
-- changes, no locks needed. Idempotent.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — PREFLIGHT
-- ====================================================================================

DO $$
DECLARE missing TEXT[] := ARRAY[]::TEXT[];
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname='is_branch_closed_on') THEN
        missing := array_append(missing, 'is_branch_closed_on() (run 002b)');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_name='branch_booking_settings' AND column_name='bookings_paused_until') THEN
        missing := array_append(missing, 'bookings_paused_until (run 002a)');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_name='salon_profiles' AND column_name='timezone') THEN
        missing := array_append(missing, 'salon_profiles.timezone (run 002a)');
    END IF;
    IF array_length(missing,1) > 0 THEN
        RAISE EXCEPTION E'Prerequisites missing: %.', array_to_string(missing, ', ');
    END IF;
END $$;


-- ====================================================================================
-- SECTION 2 — get_branch_availability() v2
-- ====================================================================================
-- Signature is unchanged so existing callers keep working.
--
-- New: a `closed_reason` OUT column. When the whole day is unavailable the function
-- returns ZERO rows, so the portal needs a separate way to say WHY. Callers should use
-- get_day_status() (Section 3) for that; closed_reason here covers per-slot cases.

DROP FUNCTION IF EXISTS public.get_branch_availability(UUID, DATE, INTEGER);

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
    v_tz TEXT;
    v_duration INT;
    v_dow SMALLINT;
    v_now_local TIMESTAMP;
    v_today_local DATE;
    v_min_start TIMESTAMP;
    v_shift RECORD;
    v_cursor TIME;
    v_slot_end TIME;
    v_taken INT;
    v_cursor_iv INTERVAL;
    v_end_iv INTERVAL;
    v_close_iv INTERVAL;
    v_biz_status TEXT;
BEGIN
    SELECT * INTO v_settings
      FROM public.branch_booking_settings WHERE branch_id = p_branch_id;
    IF NOT FOUND OR v_settings.is_booking_enabled IS NOT TRUE THEN
        RETURN;
    END IF;

    -- 🆕 Read the branch's own timezone rather than assuming Asia/Kolkata.
    SELECT COALESCE(sp.timezone, 'Asia/Kolkata'), sp.google_business_status
      INTO v_tz, v_biz_status
      FROM public.salon_profiles sp WHERE sp.branch_id = p_branch_id;
    v_tz := COALESCE(v_tz, 'Asia/Kolkata');

    -- 🆕 Permanently closed → never any slots.
    IF v_biz_status = 'CLOSED_PERMANENTLY' THEN
        RETURN;
    END IF;

    -- 🆕 Bookings paused → no slots until the pause expires.
    IF v_settings.bookings_paused_until IS NOT NULL
       AND v_settings.bookings_paused_until > NOW() THEN
        RETURN;
    END IF;

    -- 🆕 A closure covering this date → no slots.
    IF public.is_branch_closed_on(p_branch_id, p_date) THEN
        RETURN;
    END IF;

    v_duration := COALESCE(p_duration_minutes, v_settings.default_service_duration_minutes, 30)
                  + COALESCE(v_settings.buffer_minutes, 0);

    v_now_local   := (NOW() AT TIME ZONE v_tz);
    v_today_local := v_now_local::date;
    v_min_start   := v_now_local + (COALESCE(v_settings.min_advance_minutes, 0) || ' minutes')::interval;

    IF p_date < v_today_local OR p_date > (v_today_local + v_settings.max_advance_days) THEN
        RETURN;
    END IF;

    SELECT * INTO v_override
      FROM public.branch_hour_overrides
     WHERE branch_id = p_branch_id AND override_date = p_date;
    v_has_override := FOUND;

    IF v_has_override AND v_override.is_closed THEN
        RETURN;
    END IF;

    v_dow := EXTRACT(DOW FROM p_date)::smallint;

    FOR v_shift IN
        SELECT s.open_time, s.close_time
          FROM (
              SELECT v_override.open_time AS open_time, v_override.close_time AS close_time
               WHERE v_has_override
              UNION ALL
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
            EXIT WHEN v_end_iv > v_close_iv OR v_end_iv > INTERVAL '24 hours';

            v_cursor   := ('00:00'::time + v_cursor_iv)::time;
            v_slot_end := ('00:00'::time + v_end_iv)::time;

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
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;


-- ====================================================================================
-- SECTION 3 — get_day_status(): WHY a day has no slots
-- ====================================================================================
-- The availability function returns zero rows for a closed day, which is correct but
-- indistinguishable from "fully booked". The portal needs the reason to render
-- "Closed for Diwali" vs "Fully booked" vs "We're on a short break".

CREATE OR REPLACE FUNCTION public.get_day_status(
    p_branch_id UUID,
    p_date DATE
)
RETURNS TABLE (
    is_open BOOLEAN,
    status_code TEXT,
    public_message TEXT,
    reopens_on DATE
) AS $$
DECLARE
    v_settings RECORD;
    v_tz TEXT;
    v_biz_status TEXT;
    v_closure RECORD;
    v_override RECORD;
    v_today DATE;
    v_dow SMALLINT;
    v_has_hours BOOLEAN;
BEGIN
    SELECT * INTO v_settings FROM public.branch_booking_settings WHERE branch_id = p_branch_id;
    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, 'NOT_BOOKABLE', 'Online booking is not set up.'::text, NULL::date;
        RETURN;
    END IF;

    SELECT COALESCE(sp.timezone,'Asia/Kolkata'), sp.google_business_status
      INTO v_tz, v_biz_status
      FROM public.salon_profiles sp WHERE sp.branch_id = p_branch_id;
    v_tz := COALESCE(v_tz, 'Asia/Kolkata');
    v_today := (NOW() AT TIME ZONE v_tz)::date;

    IF v_biz_status = 'CLOSED_PERMANENTLY' THEN
        RETURN QUERY SELECT FALSE, 'CLOSED_PERMANENTLY',
            'This salon has permanently closed.'::text, NULL::date;
        RETURN;
    END IF;

    IF v_settings.is_booking_enabled IS NOT TRUE THEN
        RETURN QUERY SELECT FALSE, 'BOOKING_DISABLED',
            'Online booking is currently unavailable. Please call us.'::text, NULL::date;
        RETURN;
    END IF;

    IF v_settings.bookings_paused_until IS NOT NULL
       AND v_settings.bookings_paused_until > NOW() THEN
        RETURN QUERY SELECT FALSE, 'PAUSED',
            COALESCE(v_settings.pause_reason,
                     'We have paused online bookings temporarily.')::text,
            (v_settings.bookings_paused_until AT TIME ZONE v_tz)::date;
        RETURN;
    END IF;

    SELECT * INTO v_closure FROM public.get_active_closure(p_branch_id, p_date);
    IF FOUND THEN
        RETURN QUERY SELECT FALSE,
            CASE WHEN v_closure.closure_type = 'PERMANENT'
                 THEN 'CLOSED_PERMANENTLY' ELSE 'CLOSED_TEMPORARILY' END,
            COALESCE(v_closure.public_message, 'We are closed on this date.')::text,
            CASE WHEN v_closure.ends_on IS NOT NULL
                 THEN v_closure.ends_on + 1 END;
        RETURN;
    END IF;

    IF p_date < v_today THEN
        RETURN QUERY SELECT FALSE, 'PAST_DATE', 'That date has passed.'::text, NULL::date;
        RETURN;
    END IF;
    IF p_date > v_today + v_settings.max_advance_days THEN
        RETURN QUERY SELECT FALSE, 'TOO_FAR_AHEAD',
            format('Bookings open %s days in advance.', v_settings.max_advance_days)::text,
            NULL::date;
        RETURN;
    END IF;

    SELECT * INTO v_override
      FROM public.branch_hour_overrides
     WHERE branch_id = p_branch_id AND override_date = p_date;

    IF FOUND AND v_override.is_closed THEN
        RETURN QUERY SELECT FALSE, 'HOLIDAY',
            COALESCE(v_override.reason, 'Closed for a holiday.')::text, p_date + 1;
        RETURN;
    END IF;

    IF NOT FOUND THEN
        v_dow := EXTRACT(DOW FROM p_date)::smallint;
        SELECT EXISTS (
            SELECT 1 FROM public.branch_operating_hours
             WHERE branch_id = p_branch_id AND day_of_week = v_dow AND is_closed IS FALSE
        ) INTO v_has_hours;

        IF NOT v_has_hours THEN
            RETURN QUERY SELECT FALSE, 'WEEKLY_OFF',
                'Closed on this day of the week.'::text, NULL::date;
            RETURN;
        END IF;
    END IF;

    RETURN QUERY SELECT TRUE, 'OPEN', NULL::text, NULL::date;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;


-- ====================================================================================
-- SECTION 4 — create_booking(): honour requires_approval + re-check closures
-- ====================================================================================
-- Two fixes over 001:
--   1. requires_approval (002a) was ignored — such salons silently auto-confirmed.
--   2. No closure re-check at insert time. The availability call inside now covers it,
--      but an explicit check gives a clearer error than "slot unavailable".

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
    v_tz TEXT;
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
    v_today DATE;
BEGIN
    SELECT b.org_id INTO v_org_id
      FROM public.branches b WHERE b.id = p_branch_id AND b.is_active IS NOT FALSE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'BRANCH_NOT_FOUND',
            'This salon is not available for booking.';
        RETURN;
    END IF;

    SELECT * INTO v_settings FROM public.branch_booking_settings WHERE branch_id = p_branch_id;
    IF NOT FOUND OR v_settings.is_booking_enabled IS NOT TRUE THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'BOOKING_DISABLED',
            'This salon is not accepting online bookings.';
        RETURN;
    END IF;

    -- 🆕 Explicit pause check, for a clear error message.
    IF v_settings.bookings_paused_until IS NOT NULL
       AND v_settings.bookings_paused_until > NOW() THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'BOOKINGS_PAUSED',
            COALESCE(v_settings.pause_reason, 'Online bookings are paused right now.');
        RETURN;
    END IF;

    -- 🆕 Explicit closure check.
    IF public.is_branch_closed_on(p_branch_id, p_date) THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'BRANCH_CLOSED',
            'The salon is closed on that date.';
        RETURN;
    END IF;

    IF v_settings.require_otp AND NOT p_is_phone_verified THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'PHONE_NOT_VERIFIED',
            'Please verify your phone number first.';
        RETURN;
    END IF;

    SELECT COALESCE(sp.timezone,'Asia/Kolkata') INTO v_tz
      FROM public.salon_profiles sp WHERE sp.branch_id = p_branch_id;
    v_tz := COALESCE(v_tz, 'Asia/Kolkata');
    v_today := (NOW() AT TIME ZONE v_tz)::date;

    PERFORM pg_advisory_xact_lock(hashtext(p_branch_id::text || p_date::text));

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
       AND appointment_date >= v_today;

    IF v_active_count >= COALESCE(v_settings.max_active_bookings_per_phone, 3) THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'ACTIVE_LIMIT',
            'You have too many upcoming bookings. Please complete or cancel one first.';
        RETURN;
    END IF;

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

    SELECT EXISTS (
        SELECT 1 FROM public.get_branch_availability(p_branch_id, p_date, v_duration) av
         WHERE av.slot_time = p_start_time AND av.is_available
    ) INTO v_slot_ok;

    IF NOT v_slot_ok THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'SLOT_UNAVAILABLE',
            'Sorry, that time was just taken. Please pick another slot.';
        RETURN;
    END IF;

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

    INSERT INTO public.customers AS c (org_id, branch_id, phone_number, full_name)
    VALUES (v_org_id, p_branch_id, p_customer_phone, NULLIF(btrim(COALESCE(p_customer_name,'')),''))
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
        NULLIF(btrim(COALESCE(p_customer_name,'')),''),
        p_date, p_start_time, v_end_time, v_duration,
        COALESCE(p_services,'[]'::jsonb), v_estimated,
        'SCHEDULED', p_source, p_is_phone_verified,
        NULLIF(btrim(COALESCE(p_customer_notes,'')),'')
    )
    RETURNING a.id, a.reference_code INTO v_new_id, v_new_ref;

    -- 🆕 requires_approval: surfaced to the caller so the portal can show
    -- "Requested — awaiting confirmation" instead of "Confirmed".
    -- NOTE: the row is still SCHEDULED. Introducing a PENDING status would require the
    -- optional PENDING_VERIFICATION enum value and a staff approval UI; both are
    -- deliberately out of scope here. The flag tells the portal what to render.
    IF COALESCE(v_settings.requires_approval, FALSE) THEN
        RETURN QUERY SELECT v_new_id, v_new_ref, TRUE, 'NEEDS_APPROVAL',
            'Your request has been sent. The salon will confirm shortly.';
        RETURN;
    END IF;

    RETURN QUERY SELECT v_new_id, v_new_ref, TRUE, NULL::text, NULL::text;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;


-- ====================================================================================
-- SECTION 5 — GRANTS (match 002d's policy: anon gets nothing)
-- ====================================================================================

REVOKE ALL ON FUNCTION public.get_branch_availability(UUID, DATE, INTEGER) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_day_status(UUID, DATE)                   FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.create_booking(UUID, DATE, TIME, TEXT, TEXT, JSONB, TEXT, booking_source, BOOLEAN)
    FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.get_branch_availability(UUID, DATE, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_day_status(UUID, DATE)                   TO authenticated;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1) Open day returns slots; every row shows capacity:
--    SELECT * FROM get_branch_availability(
--      (SELECT id FROM branches LIMIT 1),
--      ((NOW() AT TIME ZONE 'Asia/Kolkata')::date + 1), 60) LIMIT 5;
--
-- 2) Day status for the same date — expect is_open = true, status_code = 'OPEN':
--    SELECT * FROM get_day_status((SELECT id FROM branches LIMIT 1),
--      ((NOW() AT TIME ZONE 'Asia/Kolkata')::date + 1));
--
-- 3) Monday is the seeded weekly off — expect WEEKLY_OFF and zero slots:
--    WITH d AS (SELECT ((NOW() AT TIME ZONE 'Asia/Kolkata')::date
--                       + ((8 - EXTRACT(DOW FROM (NOW() AT TIME ZONE 'Asia/Kolkata')::date)::int) % 7)) AS mon)
--    SELECT (SELECT count(*) FROM get_branch_availability((SELECT id FROM branches LIMIT 1), mon)) AS slots,
--           (SELECT status_code FROM get_day_status((SELECT id FROM branches LIMIT 1), mon)) AS status
--      FROM d;
--
-- 4) 🔑 THE POINT OF THIS MIGRATION — a closure must zero out availability.
--    Run as a block; expect slots_before > 0, then slots_during = 0 with
--    status 'CLOSED_TEMPORARILY'.
--
--    DO $v$
--    DECLARE b UUID; c UUID; d DATE; n1 INT; n2 INT; st TEXT;
--    BEGIN
--        SELECT id INTO b FROM public.branches LIMIT 1;
--        d := (NOW() AT TIME ZONE 'Asia/Kolkata')::date + 3;
--        SELECT count(*) INTO n1 FROM public.get_branch_availability(b, d, 30);
--        c := public.create_branch_closure(b,'MAINTENANCE', d, d, 'availability test', 'Back soon', FALSE);
--        SELECT count(*) INTO n2 FROM public.get_branch_availability(b, d, 30);
--        SELECT status_code INTO st FROM public.get_day_status(b, d);
--        RAISE NOTICE 'slots before=% during=% status=%', n1, n2, st;
--        PERFORM public.cancel_branch_closure(c, 'test cleanup');
--        SELECT count(*) INTO n2 FROM public.get_branch_availability(b, d, 30);
--        RAISE NOTICE 'slots after cancel=% (should match before)', n2;
--    END $v$;
--
-- 5) Pause also zeroes availability:
--    SELECT public.set_bookings_pause((SELECT id FROM branches LIMIT 1), NOW() + INTERVAL '2 hours', 'Lunch');
--    SELECT count(*) AS should_be_zero FROM get_branch_availability(
--      (SELECT id FROM branches LIMIT 1), ((NOW() AT TIME ZONE 'Asia/Kolkata')::date + 1), 30);
--    SELECT public.set_bookings_pause((SELECT id FROM branches LIMIT 1), NULL, NULL);  -- resume
