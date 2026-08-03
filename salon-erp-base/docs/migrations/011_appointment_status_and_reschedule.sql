-- ====================================================================================
-- MIGRATION 011 — APPOINTMENT STATUS WRITES + SAFE RESCHEDULE
-- ====================================================================================
-- Two defects on the staff-side appointment write path. Both are silent, which is what
-- makes them worth a migration of their own rather than a frontend patch.
--
-- ------------------------------------------------------------------------------------
-- DEFECT 1 — STAFF cannot change an appointment's status, and nothing says so.
-- ------------------------------------------------------------------------------------
-- The only UPDATE policy on appointments (salonos_rls.sql) allows MANAGER and OWNER.
-- Migration 001 (Section 10d) carries the comment "Staff can now also INSERT appointments
-- (walk-in → booking) and mark COMPLETED" — but only the INSERT policy was ever written
-- underneath it. The UPDATE half was never created.
--
-- Meanwhile BookingDetailSheet.tsx offers Mark Completed / Mark No-show to STAFF, and
-- updateAppointmentStatus() issues a bare `.update()` with no `.select()`. Under RLS an
-- unauthorized UPDATE matches zero rows and returns NO ERROR. So a STAFF member taps
-- "Mark Completed", sees a green success toast, and nothing is written. The booking stays
-- SCHEDULED forever — and because get_branch_availability() counts SCHEDULED rows against
-- capacity, that phantom row quietly consumes a chair in every future availability query.
--
-- Fixed here as intended in 001: STAFF may resolve the OUTCOME of a booking in their own
-- branch (COMPLETED / NO_SHOW), because that is the job of whoever is on the floor.
-- CANCELLED remains MANAGER/OWNER — cancelling is a commercial decision and it is the one
-- transition that messages the customer an apology. That split matches the existing UI
-- (canCancel vs canAct in BookingDetailSheet.tsx).
--
-- Enforcing "which status may this role set" needs to compare OLD.status to NEW.status,
-- which an RLS policy cannot see. So the column-level rule lives in a BEFORE UPDATE
-- trigger, and RLS stays responsible for row visibility (tenant isolation) only. That is
-- the same division 002d uses everywhere else: RLS for reach, functions/triggers for rules.
--
-- ------------------------------------------------------------------------------------
-- DEFECT 2 — reschedule bypasses every check create_booking() performs.
-- ------------------------------------------------------------------------------------
-- rescheduleAppointment() in bookingService.ts is a raw UPDATE of appointment_date /
-- start_time / end_time. Its own comment concedes capacity is not re-validated, on the
-- theory that the UI only offers open slots. That is a time-of-check/time-of-use window:
-- availability is read when the sheet opens and acted on when Save is tapped, so two staff
-- members can move two bookings into the same last chair and both succeed. create_booking()
-- takes pg_advisory_xact_lock() specifically to make that impossible; the reschedule path
-- discarded the guarantee.
--
-- It also recomputed end_time as start + total_duration_minutes, omitting
-- branch_booking_settings.buffer_minutes, which create_booking() does include. Every
-- rescheduled booking therefore under-reserved its turnover gap and let the next customer
-- be booked too close.
--
-- reschedule_appointment() below re-uses the real checks under the same advisory lock, and
-- excludes the row being moved from its own capacity count (otherwise moving a booking
-- 30 minutes later would collide with itself).
--
-- HOW TO RUN: whole file, one execution. Idempotent. Safe to re-run.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — RLS: let STAFF update appointments in their own branch
-- ====================================================================================
-- Row REACH only. Which transitions each role may perform is enforced by the trigger in
-- Section 2, because that requires comparing OLD to NEW.

DROP POLICY IF EXISTS "Managers and Owners can update appointments" ON public.appointments;
DROP POLICY IF EXISTS "Staff can update branch appointments"        ON public.appointments;

CREATE POLICY "Staff can update branch appointments"
ON public.appointments FOR UPDATE
USING (
    (
        branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
        AND auth.jwt() -> 'app_metadata' ->> 'role' IN ('MANAGER', 'STAFF')
    )
    OR (
        org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
        AND auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
    )
)
WITH CHECK (
    -- Same predicate on the post-image: without this, an authorized row could be updated
    -- to point at another branch or org, which USING alone does not prevent.
    (
        branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
        AND auth.jwt() -> 'app_metadata' ->> 'role' IN ('MANAGER', 'STAFF')
    )
    OR (
        org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
        AND auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
    )
);


-- ====================================================================================
-- SECTION 2 — TRIGGER: which role may make which status transition
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.enforce_appointment_status_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER          -- must run as the caller; the whole point is reading their role
SET search_path = public, pg_temp
AS $$
DECLARE
    v_role TEXT := public.current_role_name();
BEGIN
    -- Status unchanged: nothing to police here.
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
        RETURN NEW;
    END IF;

    -- No JWT claims at all = service role / trusted server context (the booking portal's
    -- Route Handlers, migrations, pg_cron). Same carve-out require_branch_role() makes.
    IF v_role IS NULL THEN
        RETURN NEW;
    END IF;

    -- Cancelling is a commercial decision and the one transition that sends the customer
    -- an apology, so it stays with MANAGER/OWNER — mirroring `canCancel` in the UI.
    IF NEW.status = 'CANCELLED' AND v_role NOT IN ('OWNER', 'MANAGER') THEN
        RAISE EXCEPTION 'not authorized: role % may not cancel a booking', v_role
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- APPRENTICE (and any future low-trust role) may not resolve bookings at all.
    IF v_role NOT IN ('OWNER', 'MANAGER', 'STAFF') THEN
        RAISE EXCEPTION 'not authorized: role % may not change a booking''s status', v_role
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Terminal states are terminal. Re-opening a resolved booking would silently take back
    -- a chair that availability has already released, so it must go through a new booking.
    IF OLD.status IN ('COMPLETED', 'CANCELLED') AND NEW.status = 'SCHEDULED' THEN
        RAISE EXCEPTION 'a % booking cannot be moved back to SCHEDULED', OLD.status
            USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.enforce_appointment_status_transition() IS
    'Role gate for appointments.status transitions. RLS controls which rows are reachable; '
    'this controls which transitions are legal, which needs OLD vs NEW. See migration 011.';

DROP TRIGGER IF EXISTS trg_appointment_status_transition ON public.appointments;
CREATE TRIGGER trg_appointment_status_transition
    BEFORE UPDATE OF status ON public.appointments
    FOR EACH ROW EXECUTE FUNCTION public.enforce_appointment_status_transition();


-- ====================================================================================
-- SECTION 3 — cancelled_by / no-show attribution
-- ====================================================================================
-- cancelled_at is already stamped by appointments_before_write() (migration 001), but
-- cancelled_by was never populated by anything. Stamp it from the JWT so an audit can
-- answer "who cancelled this", and record no-shows on the same timestamp column family.

ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS no_show_at TIMESTAMPTZ;
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS status_changed_by UUID
    REFERENCES public.users(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION public.stamp_appointment_status_actor()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.status IS DISTINCT FROM OLD.status THEN
        NEW.status_changed_by := COALESCE(auth.uid(), NEW.status_changed_by);

        IF NEW.status = 'NO_SHOW' AND NEW.no_show_at IS NULL THEN
            NEW.no_show_at := NOW();
        END IF;

        IF NEW.status = 'CANCELLED' AND NEW.cancelled_by IS NULL THEN
            NEW.cancelled_by := auth.uid();
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_stamp_appointment_status_actor ON public.appointments;
CREATE TRIGGER trg_stamp_appointment_status_actor
    BEFORE UPDATE OF status ON public.appointments
    FOR EACH ROW EXECUTE FUNCTION public.stamp_appointment_status_actor();


-- ====================================================================================
-- SECTION 4 — reschedule_appointment(): the same checks create_booking() runs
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

    IF p_date > (v_today + COALESCE(v_settings.max_advance_days, 14)) THEN
        RETURN QUERY SELECT FALSE, 'DATE_TOO_FAR',
            format('You can only book up to %s days ahead.',
                   COALESCE(v_settings.max_advance_days, 14)),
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
        SELECT 1 FROM public.get_branch_availability(v_appt.branch_id, p_date, v_duration) av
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
       AND a.status IN ('SCHEDULED', 'COMPLETED')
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
    'Re-validates closures, horizon, slot availability and capacity; keeps id and '
    'reference_code. Replaces the unvalidated client-side UPDATE. See migration 011.';

REVOKE ALL ON FUNCTION public.reschedule_appointment(UUID, DATE, TIME) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reschedule_appointment(UUID, DATE, TIME) TO authenticated;


-- ====================================================================================
-- SECTION 5 — VERIFY
-- ====================================================================================

DO $$
DECLARE
    v_policy_ok  BOOLEAN;
    v_trigger_ok BOOLEAN;
    v_fn_ok      BOOLEAN;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM pg_policies
         WHERE schemaname = 'public' AND tablename = 'appointments'
           AND policyname = 'Staff can update branch appointments'
    ) INTO v_policy_ok;

    SELECT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgname = 'trg_appointment_status_transition'
           AND tgrelid = 'public.appointments'::regclass
    ) INTO v_trigger_ok;

    SELECT EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'reschedule_appointment'
    ) INTO v_fn_ok;

    IF NOT v_policy_ok  THEN RAISE EXCEPTION 'Migration 011 FAILED: UPDATE policy missing'; END IF;
    IF NOT v_trigger_ok THEN RAISE EXCEPTION 'Migration 011 FAILED: status trigger missing'; END IF;
    IF NOT v_fn_ok      THEN RAISE EXCEPTION 'Migration 011 FAILED: reschedule_appointment missing'; END IF;

    RAISE NOTICE 'Migration 011 OK — STAFF status writes enabled, reschedule is validated.';
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECKS (optional, run by hand)
-- ====================================================================================
-- 1) A STAFF member can now resolve a booking in their own branch:
--      -- as a STAFF JWT
--      update appointments set status = 'COMPLETED' where id = '<id>' returning status;
--      -- expect: 1 row. Before 011 this returned 0 rows and no error.
--
-- 2) A STAFF member still cannot cancel:
--      update appointments set status = 'CANCELLED' where id = '<id>';
--      -- expect: ERROR 42501 "role STAFF may not cancel a booking"
--
-- 3) Reschedule into a full slot is refused rather than silently overbooking:
--      select * from reschedule_appointment('<id>', current_date, '14:00:00');
--      -- expect: out_success = false, out_error_code = 'SLOT_UNAVAILABLE'
--
-- 4) Rescheduling onto its own existing time succeeds as a no-op:
--      select * from reschedule_appointment('<id>', <its own date>, <its own start_time>);
--      -- expect: out_success = true
-- ====================================================================================
