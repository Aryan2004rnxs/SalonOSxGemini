-- ====================================================================================
-- MIGRATION 022 — AUTO-CLEAR THE OVERDUE ALERT ONCE A BOOKING HAS AN OUTCOME
-- ====================================================================================
-- THE BUG
-- ------------------------------------------------------------------------------------
-- sweep_overdue_appointments() (migration 012) inserts one "Booking needs an outcome"
-- app_notifications row per affected staff member/owner when a SCHEDULED booking runs
-- past its grace period. Nothing ever marks that row read as a side effect of actually
-- giving the booking an outcome. Staff tap "No Show" (or check the customer in, or
-- cancel it) on the exact booking the alert is about, the booking is correctly
-- resolved — and the alert that told them to do exactly that sits in the bell, unread,
-- forever.
--
-- There are at least three separate writers of appointments.status — the direct update
-- in updateAppointmentStatus(), check_in_appointment() (migration 013b), and the
-- invoice-completion trigger (migration 013b again) — so patching one frontend call
-- site would leave the next one broken the same way. This fixes it once, at the row,
-- for every writer, present and future.
--
-- THE FIX
-- ------------------------------------------------------------------------------------
-- A trigger on appointments: the instant status leaves SCHEDULED, mark every unread
-- "OVERDUE" alert that names this appointment as read — for every recipient, not just
-- whoever performed the action, since the alert was fanned out to the whole branch
-- (migration 012 Section 6) and the request it represents is equally resolved for all
-- of them. SECURITY DEFINER for the same reason sweep_overdue_appointments() itself is:
-- the notification row being cleared may belong to a user_id other than the one making
-- this change, and app_notifications' own UPDATE policy is `user_id = auth.uid()` only.
--
-- Scoped narrowly by action_data->>'urgency' = 'OVERDUE' so this never touches the
-- "Booking cancelled" or "New Appointment Booked" alerts, which are historical record
-- rather than an open request — nothing about resolving a booking makes "a new booking
-- was made" untrue.
--
-- Also backfills every alert that is ALREADY stuck this way right now (Section 2),
-- since the point is fixing the one sitting in someone's bell today, not only
-- preventing the next one.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Safe to re-run.
-- Requires migrations 011 and 012.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — THE TRIGGER
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.resolve_overdue_alert_on_outcome()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    -- Only the moment a booking LEAVES the unresolved state — not on every update, and
    -- not on a reschedule (which touches appointment_date/start_time, never status).
    IF OLD.status = 'SCHEDULED' AND NEW.status IS DISTINCT FROM 'SCHEDULED' THEN
        UPDATE public.app_notifications
           SET is_read = true
         WHERE is_read = false
           AND action_data ->> 'urgency' = 'OVERDUE'
           AND action_data ->> 'appointment_id' = NEW.id::text;
    END IF;
    RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.resolve_overdue_alert_on_outcome() IS
    'Clears every recipient''s "Booking needs an outcome" alert the instant a SCHEDULED '
    'booking is given a real outcome (arrived, no-show, cancelled, completed). See migration 022.';

DROP TRIGGER IF EXISTS trg_resolve_overdue_alert_on_outcome ON public.appointments;
CREATE TRIGGER trg_resolve_overdue_alert_on_outcome
    AFTER UPDATE OF status ON public.appointments
    FOR EACH ROW EXECUTE FUNCTION public.resolve_overdue_alert_on_outcome();


-- ====================================================================================
-- SECTION 2 — BACKFILL: CLEAR THE ONES ALREADY STUCK
-- ====================================================================================
-- Every existing unread OVERDUE alert whose booking has, in fact, already been
-- resolved — the trigger above simply did not exist yet when that resolution happened.

UPDATE public.app_notifications an
   SET is_read = true
 WHERE an.is_read = false
   AND an.action_data ->> 'urgency' = 'OVERDUE'
   AND EXISTS (
       SELECT 1 FROM public.appointments a
        WHERE a.id::text = an.action_data ->> 'appointment_id'
          AND a.status IS DISTINCT FROM 'SCHEDULED'
   );


-- ====================================================================================
-- SECTION 3 — VERIFY
-- ====================================================================================

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'resolve_overdue_alert_on_outcome'
    ) THEN
        RAISE EXCEPTION 'Migration 022 FAILED: resolve_overdue_alert_on_outcome() missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgname = 'trg_resolve_overdue_alert_on_outcome'
           AND tgrelid = 'public.appointments'::regclass
    ) THEN
        RAISE EXCEPTION 'Migration 022 FAILED: trigger missing';
    END IF;

    RAISE NOTICE 'Migration 022 OK — overdue alerts now auto-clear when a booking gets an outcome.';
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECKS (run these by hand)
-- ====================================================================================
-- 1) Find a SCHEDULED booking with an unread overdue alert, resolve it, confirm the
--    alert clears:
--      SELECT an.id, an.title, an.is_read, an.action_data->>'appointment_id'
--        FROM app_notifications an
--       WHERE an.action_data->>'urgency' = 'OVERDUE' AND an.is_read = false;
--      UPDATE appointments SET status = 'NO_SHOW' WHERE id = '<appointment_id above>';
--      SELECT is_read FROM app_notifications WHERE id = '<notification id above>';
--      -- expect true
--
-- 2) Confirm it does NOT fire on a reschedule (status unchanged):
--      -- pick a SCHEDULED booking with an unread overdue alert, then:
--      SELECT * FROM reschedule_appointment('<id>', current_date + 3, '11:00:00');
--      SELECT is_read FROM app_notifications WHERE action_data->>'appointment_id' = '<id>';
--      -- expect still false — a reschedule alone is not an outcome
--
-- 3) Confirm "Booking cancelled" / "New Appointment Booked" alerts are untouched (no
--    'urgency':'OVERDUE' key, or a different value):
--      SELECT title, action_data->>'urgency' FROM app_notifications
--       ORDER BY created_at DESC LIMIT 20;
-- ====================================================================================
