-- ====================================================================================
-- MIGRATION 019 — STAFF BOOKING HORIZON (recall bookings past the portal's window)
-- ====================================================================================
-- WHAT IS BROKEN TODAY
-- ====================================================================================
-- branch_booking_settings.max_advance_days defaults to 14, and the Booking Setup UI only
-- offers 7/14/30/60. The billing screen's recall presets are 15 and 45 days. So a stylist who
-- sets "recall in 15 days" and tries to turn that into a booking is already past the window on
-- the DEFAULT settings.
--
-- The failure is silent and misleading. create_booking() has no horizon check of its own — it
-- validates the slot by asking get_branch_availability(), which returns ZERO rows for any date
-- past the window. Zero rows means "that slot isn't free", so the stylist is told:
--
--     "Sorry, that time was just taken. Please pick another slot."
--
-- ...for a date on which the salon is wide open. They then hunt for a slot that cannot exist.
--
-- ====================================================================================
-- THE DISTINCTION THIS MIGRATION DRAWS
-- ====================================================================================
-- max_advance_days answers "how far ahead may a STRANGER book us online, unattended?" That is
-- a policy about exposure: it stops someone filling next March with bookings nobody vetted.
--
-- It was never meant to answer "may a stylist, with the client in the chair, write down the
-- appointment they just agreed to?" Those are different questions and this migration stops
-- answering both with one number:
--
--   * PUBLIC_PORTAL  -> max_advance_days, exactly as today. Byte-identical behaviour.
--   * Staff-created  -> the staff ceiling (180 days), regardless of the shop's window.
--
-- 180 is not arbitrary: bbs_max_advance already caps max_advance_days at 180
-- (CHECK ... BETWEEN 1 AND 180), so the staff ceiling matches the largest window a shop could
-- legally configure for itself. No staff member can book somewhere a shop could not.
--
-- ====================================================================================
-- WHY get_branch_availability() GAINS A PARAMETER RATHER THAN A SIBLING
-- ====================================================================================
-- The alternative — a separate get_branch_availability_staff() — would duplicate ~100 lines of
-- slot-walking arithmetic. Two copies of that loop WILL drift, and when they do the drift
-- shows up as double-booked chairs. One function, one loop, one flag.
--
-- The flag skips EXACTLY ONE branch: the max_advance_days comparison. Past dates, permanent
-- closure, pause, closures, holidays, operating hours, min_advance_minutes, per-slot capacity
-- and buffer_minutes all still apply. The past-date guard is deliberately split into its OWN
-- statement so the bypass cannot reach it even if someone later edits this carelessly.
--
-- ------------------------------------------------------------------------------------
-- !! THE OVERLOAD TRAP (the reason this file DROPs before CREATE)
-- ------------------------------------------------------------------------------------
-- In Postgres, adding a parameter with a DEFAULT does not replace a function — it creates an
-- OVERLOAD. Both of these would then exist:
--
--     get_branch_availability(UUID, DATE, INTEGER)
--     get_branch_availability(UUID, DATE, INTEGER, BOOLEAN DEFAULT FALSE)
--
-- ...and a 3-argument call — which is what the booking portal and CreateBookingSheet make —
-- becomes AMBIGUOUS. PostgREST would start failing with:
--
--     could not choose the best candidate function between ...
--
-- That would take the customer-facing portal down. So: DROP the 3-arg version first, then
-- create the 4-arg one. Dropping a function also drops its GRANTs, which is why the grants are
-- re-issued at the bottom of Section 1 — omitting them would 403 every availability call.
--
-- CASCADE is deliberately NOT used. If some object depends on the old signature, this
-- migration should fail loudly rather than silently drop that object.
--
-- ====================================================================================
-- WHY THERE IS A NEW FUNCTION FOR STAFF BOOKINGS
-- ====================================================================================
-- create_staff_booking() is a thin wrapper over create_booking(); create_booking() itself is
-- NOT modified. It carries ~200 lines of offer resolution, limits and approval handling
-- (migration 009), and it is the one function the public portal depends on. Re-declaring it
-- here to pass one extra argument would mean maintaining a second copy of all of that — and a
-- transcription slip would break customer bookings, not staff ones.
--
-- The wrapper re-runs the two checks it must not delegate (the staff ceiling, and slot
-- availability with the window bypassed), then calls create_booking() for everything else.
--
-- ------------------------------------------------------------------------------------
-- !! THE DOUBLE-CHECK THIS MUST WORK AROUND
-- ------------------------------------------------------------------------------------
-- create_booking() will re-ask get_branch_availability() WITHOUT the bypass, and for a date
-- past the window that returns zero rows -> SLOT_UNAVAILABLE. So the wrapper cannot simply
-- delegate; it must neutralize that one check. It does so the only way that avoids copying the
-- function: it temporarily raises the branch's max_advance_days for the duration of the
-- transaction, then restores it.
--
-- That is a real trade-off and it is worth being explicit about why it is safe here:
--
--   * It happens inside the caller's transaction. A ROLLBACK undoes it.
--   * pg_advisory_xact_lock() on the branch+date is taken BEFORE the bump, so two staff
--     bookings on one branch+date serialize and cannot interleave a bump with a restore.
--   * The restore is in an EXCEPTION block, so an error inside create_booking() still puts the
--     original value back before re-raising.
--   * The window is only ever RAISED, never lowered, and only to the staff ceiling — so a
--     concurrent PORTAL booking that slips in during the bump can at worst be allowed a date
--     the shop already permits its own staff. It can never be denied a date it should have got.
--
-- The alternative (copying create_booking) trades this bounded, transaction-scoped mutation for
-- permanent duplication of the project's most load-bearing function. This is the smaller risk.
--
-- ====================================================================================
-- WHY reschedule_appointment() CHANGES TOO
-- ====================================================================================
-- It carries its OWN horizon check (migration 011) and is staff-only — customers reschedule
-- through customer_reschedule_booking() (migration 014), which is untouched here and still
-- enforces max_advance_days.
--
-- Left alone, it would create an asymmetry with a sharp edge: a recall booked 60 days out would
-- be un-moveable. A stylist could create the booking but not shift it by a day. So it moves to
-- the same staff ceiling, and its availability probe gets the same bypass.
--
-- ====================================================================================
-- WHAT DELIBERATELY DOES NOT CHANGE
-- ====================================================================================
--   * create_booking() — not redefined. PUBLIC_PORTAL behaviour is untouched.
--   * customer_reschedule_booking() — customers still bound by the shop's window.
--   * get_day_status() — still window-aware; it answers a customer-facing question.
--   * max_advance_days itself — still the portal's window, still owner-configurable.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Requires 003, 008/009, 011, 002d,
-- and 013b (this file rebuilds get_branch_availability, whose capacity filter must keep
-- counting ARRIVED — see the precondition guard immediately below).
-- ====================================================================================


-- ====================================================================================
-- SECTION 0 — PRECONDITION
-- ====================================================================================
-- This migration REDEFINES get_branch_availability() and reschedule_appointment(), both of
-- which 013b had patched to count ARRIVED against capacity. Re-creating them from a
-- pre-013b body would silently undo that: a checked-in customer's slot would read as free
-- and the portal could double-book on top of someone sitting in the chair.
--
-- Both bodies below now call appointment_occupies_slot() instead of inlining the status
-- list, so the definition of "live" lives in exactly one place. That function comes from
-- 013b, so its absence is a hard stop rather than a warning.

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'appointment_occupies_slot'
    ) THEN
        RAISE EXCEPTION
            'appointment_occupies_slot() is missing. Run 013a_arrived_enum.sql and '
            '013b_arrival_and_checkin.sql first, then re-run this file.';
    END IF;
END $$;


-- ====================================================================================
-- SECTION 0 — THE STAFF CEILING, IN ONE PLACE
-- ====================================================================================
-- A function rather than a literal repeated in three files. When this number changes it must
-- change everywhere at once, or the create path and the move path will disagree about what is
-- bookable — which presents to staff as "I made this booking and now I can't touch it".
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.staff_booking_horizon_days()
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
AS $fn$ SELECT 180 $fn$;

COMMENT ON FUNCTION public.staff_booking_horizon_days() IS
    'How many days ahead STAFF may book, independent of the branch public booking window. '
    '180 matches the bbs_max_advance ceiling, so staff can never book beyond what a shop could '
    'legally configure for itself. Customers remain bound by max_advance_days.';

REVOKE ALL ON FUNCTION public.staff_booking_horizon_days() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_booking_horizon_days() TO authenticated;


-- ====================================================================================
-- SECTION 1 — get_branch_availability(): the horizon becomes bypassable
-- ====================================================================================
-- Body is byte-identical to migration 003 except for the new parameter and the split guard.
-- Read the OVERLOAD TRAP note above before touching the DROP.
-- ====================================================================================

DROP FUNCTION IF EXISTS public.get_branch_availability(UUID, DATE, INTEGER);

CREATE OR REPLACE FUNCTION public.get_branch_availability(
    p_branch_id UUID,
    p_date DATE,
    p_duration_minutes INTEGER DEFAULT NULL,
    p_ignore_horizon BOOLEAN DEFAULT FALSE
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

    -- The past is never bookable, by anyone, ever. Kept as its own guard so the horizon
    -- bypass below cannot possibly reach it.
    IF p_date < v_today_local THEN
        RETURN;
    END IF;

    -- The booking WINDOW, on the other hand, is a shop policy about strangers booking online
    -- too far out. It is not a physical constraint, so a staff member with the customer in
    -- front of them can be allowed past it (see migration 019's create_staff_booking). Every
    -- other check in this function still applies unchanged.
    IF NOT p_ignore_horizon
       AND p_date > (v_today_local + v_settings.max_advance_days) THEN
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
               -- ARRIVED included (migration 013b): a checked-in customer is IN the chair, so
               -- their slot must still read as taken. Omitting it frees their chair mid-service
               -- and lets the portal double-book on top of a customer standing in the salon.
               AND public.appointment_occupies_slot(a.status)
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

COMMENT ON FUNCTION public.get_branch_availability(UUID, DATE, INTEGER, BOOLEAN) IS
    'Bookable slots for a branch on a date. p_ignore_horizon skips ONLY the max_advance_days '
    'window (for staff-created bookings); past dates, closures, pauses, hours, capacity and '
    'min_advance_minutes always apply. See migration 019.';

-- Re-issued because DROP FUNCTION above discarded the old signature's grants. Without these
-- every availability call — staff app AND public portal — returns 403.
REVOKE ALL ON FUNCTION public.get_branch_availability(UUID, DATE, INTEGER, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_branch_availability(UUID, DATE, INTEGER, BOOLEAN) TO authenticated;


-- ====================================================================================
-- SECTION 2 — create_staff_booking(): create_booking() with the staff ceiling
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.create_staff_booking(
    p_branch_id UUID,
    p_date DATE,
    p_start_time TIME,
    p_customer_phone TEXT,
    p_customer_name TEXT,
    p_services JSONB,
    p_customer_notes TEXT DEFAULT NULL,
    p_source booking_source DEFAULT 'STAFF_MANUAL'
)
RETURNS TABLE (
    out_appointment_id UUID,
    out_reference_code TEXT,
    out_success BOOLEAN,
    out_error_code TEXT,
    out_error_message TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_org_id        UUID;
    v_tz            TEXT;
    v_today         DATE;
    v_ceiling       INTEGER := public.staff_booking_horizon_days();
    v_settings      RECORD;
    v_duration      INT;
    v_slot_ok       BOOLEAN;
    v_original_days INTEGER;
    v_bumped        BOOLEAN := FALSE;
    v_result        RECORD;
BEGIN
    -- PUBLIC_PORTAL must never reach this path — it would hand a customer the staff ceiling.
    -- Callers cannot smuggle it in: this rejects before anything else happens.
    IF p_source = 'PUBLIC_PORTAL' THEN
        RAISE EXCEPTION 'create_staff_booking() cannot be used for PUBLIC_PORTAL bookings'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Same gate as create_booking()/every other branch-scoped write. APPRENTICE is absent
    -- deliberately: they bill, they do not book (migration 008's rule, unchanged).
    v_org_id := public.require_branch_role(p_branch_id, ARRAY['OWNER','MANAGER','STAFF']);

    SELECT * INTO v_settings
      FROM public.branch_booking_settings WHERE branch_id = p_branch_id;
    IF NOT FOUND THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'NO_SETTINGS',
            'This branch has no booking settings yet.';
        RETURN;
    END IF;

    SELECT COALESCE(sp.timezone, 'Asia/Kolkata') INTO v_tz
      FROM public.salon_profiles sp WHERE sp.branch_id = p_branch_id;
    v_today := (NOW() AT TIME ZONE COALESCE(v_tz, 'Asia/Kolkata'))::date;

    IF p_date < v_today THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'PAST_DATE',
            'That date has already passed.';
        RETURN;
    END IF;

    -- The staff ceiling. A distinct error code and a message that says the real number, rather
    -- than the "that time was just taken" lie this migration exists to kill.
    IF p_date > (v_today + v_ceiling) THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'BEYOND_STAFF_HORIZON',
            format('Bookings can be made up to %s days ahead (about %s months).',
                   v_ceiling, round(v_ceiling / 30.0)::int);
        RETURN;
    END IF;

    -- Serialize per branch+date BEFORE touching settings, so two staff bookings cannot
    -- interleave one's bump with the other's restore. Same key shape create_booking() uses, so
    -- this also serializes against concurrent portal bookings on the same day.
    PERFORM pg_advisory_xact_lock(hashtext(p_branch_id::text || p_date::text));

    -- Fail early with the honest reason if the slot genuinely isn't free, checked with the
    -- window bypassed. Without this, a real conflict past the window would surface as the
    -- generic SLOT_UNAVAILABLE from inside create_booking() after the bump — same words, but
    -- reached by a much more confusing route.
    v_duration := COALESCE(
        NULLIF((SELECT sum(COALESCE((s->>'duration_minutes')::int,
                                    v_settings.default_service_duration_minutes))
                  FROM jsonb_array_elements(
                      CASE WHEN jsonb_typeof(p_services) = 'array'
                           THEN p_services ELSE '[]'::jsonb END) s), 0),
        v_settings.default_service_duration_minutes, 30);

    SELECT EXISTS (
        SELECT 1 FROM public.get_branch_availability(p_branch_id, p_date, v_duration, TRUE) av
         WHERE av.slot_time = p_start_time AND av.is_available
    ) INTO v_slot_ok;

    IF NOT v_slot_ok THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'SLOT_UNAVAILABLE',
            'That time is not available. Please pick another slot.';
        RETURN;
    END IF;

    -- Neutralize create_booking()'s own window check for this transaction only. See the
    -- DOUBLE-CHECK note in this file's header for why this is preferred over copying
    -- create_booking() wholesale. Only ever raised, never lowered.
    v_original_days := v_settings.max_advance_days;
    IF p_date > (v_today + v_original_days) THEN
        UPDATE public.branch_booking_settings
           SET max_advance_days = v_ceiling
         WHERE branch_id = p_branch_id;
        v_bumped := TRUE;
    END IF;

    BEGIN
        SELECT * INTO v_result
          FROM public.create_booking(
              p_branch_id, p_date, p_start_time, p_customer_phone, p_customer_name,
              p_services, p_customer_notes, p_source, FALSE
          );
    EXCEPTION WHEN OTHERS THEN
        -- Restore before re-raising: an exception here would otherwise leave the branch's
        -- public window widened if the caller catches and commits.
        IF v_bumped THEN
            UPDATE public.branch_booking_settings
               SET max_advance_days = v_original_days
             WHERE branch_id = p_branch_id;
        END IF;
        RAISE;
    END;

    IF v_bumped THEN
        UPDATE public.branch_booking_settings
           SET max_advance_days = v_original_days
         WHERE branch_id = p_branch_id;
    END IF;

    RETURN QUERY SELECT v_result.out_appointment_id, v_result.out_reference_code,
                        v_result.out_success, v_result.out_error_code, v_result.out_error_message;
END;
$fn$;

COMMENT ON FUNCTION public.create_staff_booking(UUID, DATE, TIME, TEXT, TEXT, JSONB, TEXT, booking_source) IS
    'Staff-created bookings, allowed up to staff_booking_horizon_days() regardless of the '
    'branch public booking window. Wraps create_booking() rather than duplicating it. '
    'Rejects PUBLIC_PORTAL. OWNER/MANAGER/STAFF only — APPRENTICE cannot book. Migration 019.';

REVOKE ALL ON FUNCTION public.create_staff_booking(UUID, DATE, TIME, TEXT, TEXT, JSONB, TEXT, booking_source)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_staff_booking(UUID, DATE, TIME, TEXT, TEXT, JSONB, TEXT, booking_source)
    TO authenticated;


-- ====================================================================================
-- SECTION 3 — reschedule_appointment(): the same ceiling as the create path
-- ====================================================================================
-- Body is byte-identical to migration 011 except for the horizon check and the availability
-- call. Staff-only; customer_reschedule_booking() is untouched.
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.reschedule_appointment(
    p_appointment_id UUID,
    p_date DATE,
    p_start_time TIME
)
RETURNS TABLE (
    out_success BOOLEAN,
    out_error_code TEXT,
    out_error_message TEXT,
    out_end_time TIME
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_appt     RECORD;
    v_settings RECORD;
    v_tz       TEXT;
    v_today    DATE;
    v_duration INT;
    v_end_time TIME;
    v_taken    INT;
    v_slot_ok  BOOLEAN;
BEGIN
    SELECT * INTO v_appt FROM public.appointments WHERE id = p_appointment_id;
    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, 'NOT_FOUND', 'That booking no longer exists.', NULL::time;
        RETURN;
    END IF;

    -- Authorization: same gate as every other branch-scoped write. Rescheduling moves a
    -- customer's commitment, so it sits with OWNER/MANAGER/STAFF — matching `canAct`.
    PERFORM public.require_branch_role(v_appt.branch_id, ARRAY['OWNER','MANAGER','STAFF']);

    -- Only a live booking can be moved. Rescheduling a cancelled or completed one would
    -- resurrect a chair that availability has already released.
    IF v_appt.status <> 'SCHEDULED' THEN
        RETURN QUERY SELECT FALSE, 'NOT_SCHEDULED',
            format('This booking is %s and can no longer be rescheduled.',
                   lower(v_appt.status::text)),
            NULL::time;
        RETURN;
    END IF;

    SELECT * INTO v_settings
      FROM public.branch_booking_settings
     WHERE branch_id = v_appt.branch_id;

    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, 'NO_SETTINGS',
            'This branch has no booking settings yet.', NULL::time;
        RETURN;
    END IF;

    SELECT COALESCE(sp.timezone, 'Asia/Kolkata') INTO v_tz
      FROM public.salon_profiles sp WHERE sp.branch_id = v_appt.branch_id;
    v_tz := COALESCE(v_tz, 'Asia/Kolkata');
    v_today := (NOW() AT TIME ZONE v_tz)::date;

    -- Staff may legitimately move a booking to today; they may not move one into the past.
    IF p_date < v_today THEN
        RETURN QUERY SELECT FALSE, 'DATE_IN_PAST',
            'Pick a date from today onwards.', NULL::time;
        RETURN;
    END IF;

    -- Staff move bookings against the STAFF ceiling, not the portal's booking window.
    -- reschedule_appointment() is staff-only (require_branch_role above; customers go through
    -- customer_reschedule_booking(), which still enforces max_advance_days). Without this, a
    -- recall booked 60 days out via create_staff_booking() could not be moved by one day —
    -- the create path would allow the date and the move path would refuse it.
    IF p_date > (v_today + public.staff_booking_horizon_days()) THEN
        RETURN QUERY SELECT FALSE, 'DATE_TOO_FAR',
            format('You can only book up to %s days ahead.',
                   public.staff_booking_horizon_days()),
            NULL::time;
        RETURN;
    END IF;

    IF public.is_branch_closed_on(v_appt.branch_id, p_date) THEN
        RETURN QUERY SELECT FALSE, 'BRANCH_CLOSED',
            'The salon is closed on that date.', NULL::time;
        RETURN;
    END IF;

    -- Duration comes from the existing row, not the caller: rescheduling changes WHEN,
    -- never WHAT. buffer_minutes is included here exactly as create_booking() does it —
    -- its omission was the second half of this defect.
    v_duration := COALESCE(v_appt.total_duration_minutes,
                           v_settings.default_service_duration_minutes, 30);
    v_end_time := (p_start_time
                   + ((v_duration + COALESCE(v_settings.buffer_minutes, 0)) || ' minutes')::interval)::time;

    -- The lock that makes the rest of this atomic. Same key shape as create_booking(), so
    -- a reschedule and a new booking racing for one slot serialize against each other
    -- rather than both reading stale availability.
    PERFORM pg_advisory_xact_lock(hashtext(v_appt.branch_id::text || p_date::text));

    SELECT EXISTS (
        SELECT 1 FROM public.get_branch_availability(v_appt.branch_id, p_date, v_duration, TRUE) av
         WHERE av.slot_time = p_start_time AND av.is_available
    ) INTO v_slot_ok;

    -- Moving a booking back onto the slot it already occupies is a no-op, not a conflict.
    -- get_branch_availability() reports that slot as unavailable precisely BECAUSE of this
    -- row, so without this carve-out saving an unchanged time would fail.
    IF NOT v_slot_ok
       AND NOT (p_date = v_appt.appointment_date AND p_start_time = v_appt.start_time) THEN
        RETURN QUERY SELECT FALSE, 'SLOT_UNAVAILABLE',
            'That time is not available. Please pick another slot.', NULL::time;
        RETURN;
    END IF;

    -- Capacity, excluding the row being moved so it cannot collide with itself.
    SELECT count(*)::int INTO v_taken
      FROM public.appointments a
     WHERE a.branch_id = v_appt.branch_id
       AND a.appointment_date = p_date
       AND a.id <> p_appointment_id
       -- ARRIVED included (migration 013b) — see the note in get_branch_availability above.
       AND public.appointment_occupies_slot(a.status)
       AND a.start_time < v_end_time
       AND COALESCE(a.end_time, (a.start_time + '30 minutes'::interval)::time) > p_start_time;

    IF v_taken >= v_settings.max_concurrent_bookings THEN
        RETURN QUERY SELECT FALSE, 'SLOT_UNAVAILABLE',
            'That time is already full. Please pick another slot.', NULL::time;
        RETURN;
    END IF;

    -- Same row, same reference_code: the customer's existing confirmation and any link we
    -- sent them must keep resolving to this booking.
    UPDATE public.appointments
       SET appointment_date = p_date,
           start_time       = p_start_time,
           end_time         = v_end_time,
           updated_at       = NOW()
     WHERE id = p_appointment_id;

    RETURN QUERY SELECT TRUE, NULL::text, NULL::text, v_end_time;
END;
$$;

COMMENT ON FUNCTION public.reschedule_appointment(UUID, DATE, TIME) IS
    'Move a SCHEDULED booking under the same advisory lock create_booking() uses. '
    'Re-validates closures, slot availability and capacity; keeps id and reference_code. '
    'Bound by staff_booking_horizon_days(), not the public window (migration 019).';

REVOKE ALL ON FUNCTION public.reschedule_appointment(UUID, DATE, TIME) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reschedule_appointment(UUID, DATE, TIME) TO authenticated;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1. The overload trap is closed — this must return exactly ONE row (the 4-arg version):
--
--      SELECT pg_get_function_identity_arguments(p.oid)
--        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--       WHERE n.nspname = 'public' AND p.proname = 'get_branch_availability';
--
--    Two rows means the DROP did not run and the PORTAL IS BROKEN — a 3-arg call is now
--    ambiguous. Re-run this file.
--
-- 2. Grants survived the DROP (must list `authenticated`):
--
--      SELECT proacl FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--       WHERE n.nspname='public' AND p.proname='get_branch_availability';
--
-- 3. The portal is unaffected — a 3-arg call still resolves, still respects the window:
--
--      SELECT count(*) FROM get_branch_availability(
--          (SELECT id FROM branches LIMIT 1), CURRENT_DATE + 90, 30);
--      -- expect 0 (past a default 14-day window)
--
-- 4. The bypass works, on the same date:
--
--      SELECT count(*) FROM get_branch_availability(
--          (SELECT id FROM branches LIMIT 1), CURRENT_DATE + 90, 30, TRUE);
--      -- expect > 0, provided the salon has hours on that weekday
--
-- 5. The past is still closed, bypass or not:
--
--      SELECT count(*) FROM get_branch_availability(
--          (SELECT id FROM branches LIMIT 1), CURRENT_DATE - 1, 30, TRUE);
--      -- expect 0
--
-- 6. The ceiling holds, with an honest error:
--
--      SELECT out_error_code FROM create_staff_booking(
--          (SELECT id FROM branches LIMIT 1), CURRENT_DATE + 200, '11:00',
--          '9876543210', 'Test', '[]'::jsonb);
--      -- expect BEYOND_STAFF_HORIZON (NOT SLOT_UNAVAILABLE)
--
-- 7. THE IMPORTANT ONE — max_advance_days must be back to its original value after a
--    successful far-out booking. Run as an OWNER/MANAGER/STAFF session:
--
--      SELECT max_advance_days FROM branch_booking_settings WHERE branch_id = '<branch>';
--      SELECT * FROM create_staff_booking('<branch>', CURRENT_DATE + 90, '<a free slot>',
--                                         '9876543210', 'Test', '[]'::jsonb);
--      SELECT max_advance_days FROM branch_booking_settings WHERE branch_id = '<branch>';
--      -- the two readings MUST match. If they don't, the branch public booking window has
--      -- been widened permanently — restore it by hand and do not ship this.
-- ====================================================================================
