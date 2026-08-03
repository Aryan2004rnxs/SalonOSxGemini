-- ====================================================================================
-- MIGRATION 012 — APPOINTMENT LIFECYCLE: URGENCY, QUEUE, REMINDERS, OVERDUE SWEEP
-- ====================================================================================
-- Migration 011 made it possible to resolve a booking. This one makes it IMPOSSIBLE TO
-- MISS that one needs resolving.
--
-- ------------------------------------------------------------------------------------
-- THE PROBLEM
-- ------------------------------------------------------------------------------------
-- appointment_status is SCHEDULED | COMPLETED | CANCELLED | NO_SHOW. Three are terminal
-- and human-set; SCHEDULED is the only live state, and nothing ever transitions out of it
-- on its own. So a 2pm booking nobody attends to stays SCHEDULED forever, and:
--
--   • at 14:01 the dashboard badge stops counting it (its filter is start_time >= now)
--   • the timeline stops scrolling to it (it targets the next FUTURE slot)
--   • at midnight the page auto-advances to the new day and the row is now on a past
--     date nobody will ever navigate back to
--
-- It is not deleted, not flagged, not counted — it is invisible. And because
-- get_branch_availability() counts SCHEDULED rows against capacity, that invisible row
-- permanently consumes a chair in every future availability calculation. A salon with a
-- few no-shows a week is quietly poisoning its own booking grid with no way to see it.
--
-- ------------------------------------------------------------------------------------
-- THE APPROACH: DERIVE URGENCY, DON'T STORE IT
-- ------------------------------------------------------------------------------------
-- The tempting fix is a new status like OVERDUE. That would be wrong: it needs a writer
-- for every transition, and the moment a write is missed the column lies. Worse, "is this
-- overdue" changes with the passage of time alone — no row changes, so no trigger fires
-- and no realtime event is emitted. A stored column would be stale by construction.
--
-- Urgency here is a PURE FUNCTION of (status, appointment_date, start_time, now) — so it
-- is computed on read and cannot drift. Section 1 is that function; Sections 3-4 are the
-- two queries the UI actually needs. Nothing about a booking's row changes as it becomes
-- urgent, which is exactly why it is safe.
--
-- The one thing that IS stored is what has been ACTED ON: reminder_sent_at (already in
-- 001, never written by anything until now) and overdue_notified_at (new). Those record
-- side effects that must happen at most once, which is precisely what a column is for.
--
-- ------------------------------------------------------------------------------------
-- WHO RUNS WHAT
-- ------------------------------------------------------------------------------------
-- Notifications are pure SQL, so pg_cron owns them end to end (Section 6). WhatsApp
-- reminders are NOT: sending one debits a message wallet, checks per-branch permissions
-- and picks a template — all of which live in the bridge. So the database decides WHO is
-- due and hands out atomically-claimed batches (Section 5); the bridge sends them. That
-- split replaces services/whatsapp-bridge/scheduler/reminderScheduler.js, which was a
-- setInterval whose body was a comment, running in a Cloud Run process that scales to
-- zero and takes the timer with it.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Safe to re-run.
-- Requires migration 011.
-- ====================================================================================


-- ====================================================================================
-- SECTION 0 — SETTINGS AND BOOKKEEPING COLUMNS
-- ====================================================================================

-- How long after start_time a SCHEDULED booking is still merely "waiting" rather than
-- "overdue". Real customers run late; 15 minutes is the default patience.
ALTER TABLE public.branch_booking_settings
    ADD COLUMN IF NOT EXISTS no_show_grace_minutes INTEGER DEFAULT 15;

-- How far ahead of a booking its WhatsApp reminder goes out. 0 disables reminders for
-- the branch entirely.
ALTER TABLE public.branch_booking_settings
    ADD COLUMN IF NOT EXISTS reminder_lead_hours INTEGER DEFAULT 24;

DO $$ BEGIN
    ALTER TABLE public.branch_booking_settings
        ADD CONSTRAINT bbs_grace CHECK (no_show_grace_minutes BETWEEN 0 AND 240);
EXCEPTION WHEN duplicate_object THEN NULL;
          WHEN check_violation THEN
              RAISE NOTICE 'Skipped bbs_grace: existing rows violate it.';
END $$;

DO $$ BEGIN
    ALTER TABLE public.branch_booking_settings
        ADD CONSTRAINT bbs_reminder_lead CHECK (reminder_lead_hours BETWEEN 0 AND 168);
EXCEPTION WHEN duplicate_object THEN NULL;
          WHEN check_violation THEN
              RAISE NOTICE 'Skipped bbs_reminder_lead: existing rows violate it.';
END $$;

-- At-most-once markers for the two side effects below. Nullable on purpose: NULL means
-- "not done yet", which is the only state the claim queries need to test.
ALTER TABLE public.appointments
    ADD COLUMN IF NOT EXISTS overdue_notified_at TIMESTAMPTZ;

COMMENT ON COLUMN public.appointments.overdue_notified_at IS
    'Set once the overdue sweep has alerted staff about this booking. Prevents re-alerting '
    'on every cron tick. See migration 012.';

COMMENT ON COLUMN public.appointments.reminder_sent_at IS
    'Set when the WhatsApp reminder for this booking was dispatched. Claimed atomically by '
    'claim_due_reminders() so two bridge instances cannot both send it. See migration 012.';

-- The sweep and the reminder claim both scan "live bookings whose marker is still unset".
-- Partial indexes keep those scans proportional to the work outstanding rather than to
-- the size of the table, which matters because they run every few minutes forever.
CREATE INDEX IF NOT EXISTS idx_appointments_pending_reminder
    ON public.appointments (appointment_date, start_time)
    WHERE status = 'SCHEDULED' AND reminder_sent_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_appointments_pending_overdue
    ON public.appointments (appointment_date, start_time)
    WHERE status = 'SCHEDULED' AND overdue_notified_at IS NULL;


-- ====================================================================================
-- SECTION 1 — THE URGENCY FUNCTION
-- ====================================================================================
-- One definition of "how much does this booking need me right now", used by the staff
-- queue, the overdue sweep and the summary counts alike. Defining it once is the point:
-- three separate near-identical time comparisons would drift apart, and a booking that
-- the list calls overdue while the sweep calls upcoming is worse than either answer.
--
-- Ordered by escalation so the caller can sort on it directly:
--   OVERDUE   past start + grace, still SCHEDULED — nobody has said what happened
--   STARTING  from 10 min before start until start + grace — they should be here now
--   DUE_SOON  within the next hour
--   UPCOMING  further out than that
--   RESOLVED  COMPLETED / CANCELLED / NO_SHOW — terminal, needs nothing
--
-- Time is compared in the SALON's timezone, not the server's. Supabase runs UTC, so
-- comparing a local appointment_date/start_time against NOW() directly would put every
-- Indian salon 5.5 hours out — the same class of bug lib/dates.ts exists to prevent on
-- the client. Migration 003 set this precedent with `NOW() AT TIME ZONE tz`.

-- STABLE, not IMMUTABLE: it reads the clock, so its result can change between statements
-- even for identical arguments. Volatility is a promise the planner acts on — marking this
-- IMMUTABLE would let Postgres cache "UPCOMING" for the lifetime of a query plan, and a
-- booking would never become overdue.
CREATE OR REPLACE FUNCTION public.appointment_urgency_now(
    p_status         appointment_status,
    p_date           DATE,
    p_start_time     TIME,
    p_timezone       TEXT DEFAULT 'Asia/Kolkata',
    p_grace_minutes  INTEGER DEFAULT 15
)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tz       TEXT := COALESCE(NULLIF(p_timezone, ''), 'Asia/Kolkata');
    v_grace    INTEGER := GREATEST(COALESCE(p_grace_minutes, 15), 0);
    v_now      TIMESTAMP;
    v_start    TIMESTAMP;
    v_minutes  NUMERIC;
BEGIN
    IF p_status IS DISTINCT FROM 'SCHEDULED' THEN
        RETURN 'RESOLVED';
    END IF;

    -- Both sides as naive local timestamps in the salon's zone, so the subtraction is a
    -- plain wall-clock difference with no offset arithmetic to get wrong.
    v_now   := NOW() AT TIME ZONE v_tz;
    v_start := (p_date + p_start_time);

    v_minutes := EXTRACT(EPOCH FROM (v_start - v_now)) / 60.0;

    IF v_minutes < -v_grace THEN RETURN 'OVERDUE';  END IF;
    IF v_minutes <= 10      THEN RETURN 'STARTING'; END IF;
    IF v_minutes <= 60      THEN RETURN 'DUE_SOON'; END IF;
    RETURN 'UPCOMING';
END;
$$;

COMMENT ON FUNCTION public.appointment_urgency_now(appointment_status, DATE, TIME, TEXT, INTEGER) IS
    'Derived urgency for one booking: OVERDUE | STARTING | DUE_SOON | UPCOMING | RESOLVED. '
    'Computed from the clock in the salon''s own timezone, never stored. See migration 012.';


-- ====================================================================================
-- SECTION 2 — RANK HELPER
-- ====================================================================================
-- Sorting by the urgency TEXT would order it alphabetically (DUE_SOON before OVERDUE),
-- which is the opposite of useful. This maps each level to its escalation order so both
-- the SQL and the client can sort the same way.

CREATE OR REPLACE FUNCTION public.appointment_urgency_rank(p_urgency TEXT)
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT CASE p_urgency
        WHEN 'OVERDUE'  THEN 0
        WHEN 'STARTING' THEN 1
        WHEN 'DUE_SOON' THEN 2
        WHEN 'UPCOMING' THEN 3
        ELSE 4                      -- RESOLVED and anything unrecognised sort last
    END
$$;


-- ====================================================================================
-- SECTION 3 — get_branch_appointment_queue(): the work list
-- ====================================================================================
-- Everything still live from `now` forward, in escalation order, across days — the query
-- AppointmentsPage never had. Its fetchAppointmentsForDate() filters
-- `appointment_date = <one day>`, which is why the staff app could only ever answer
-- "what's on this date" and never "what needs me".
--
-- Includes bookings whose start_time has already passed today (the OVERDUE ones), which
-- is the entire point: those are precisely the rows that fell through every existing
-- filter. `p_include_overdue_days` bounds how far back to look for them, so a salon that
-- ignored the app for a month gets a useful list rather than a year of ghosts.

CREATE OR REPLACE FUNCTION public.get_branch_appointment_queue(
    p_branch_id UUID,
    p_include_overdue_days INTEGER DEFAULT 3,
    p_horizon_days INTEGER DEFAULT 14,
    p_limit INTEGER DEFAULT 200
)
RETURNS TABLE (
    id UUID,
    customer_id UUID,
    customer_name TEXT,
    customer_phone TEXT,
    appointment_date DATE,
    start_time TIME,
    end_time TIME,
    total_duration_minutes INTEGER,
    status appointment_status,
    services JSONB,
    estimated_total NUMERIC,
    customer_notes TEXT,
    reference_code TEXT,
    source booking_source,
    intended_campaign_offer_id UUID,
    reminder_sent_at TIMESTAMPTZ,
    urgency TEXT,
    urgency_rank INTEGER,
    minutes_until NUMERIC
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tz    TEXT;
    v_grace INTEGER;
    v_today DATE;
BEGIN
    -- Read-scoped authorization: any member of this branch may see its own work list.
    -- APPRENTICE included deliberately — knowing who is due is not a privileged act, and
    -- 011 already governs who may RESOLVE a booking.
    PERFORM public.require_branch_role(
        p_branch_id, ARRAY['OWNER','MANAGER','STAFF','APPRENTICE']
    );

    SELECT COALESCE(sp.timezone, 'Asia/Kolkata') INTO v_tz
      FROM public.salon_profiles sp WHERE sp.branch_id = p_branch_id;
    v_tz := COALESCE(v_tz, 'Asia/Kolkata');

    SELECT COALESCE(bs.no_show_grace_minutes, 15) INTO v_grace
      FROM public.branch_booking_settings bs WHERE bs.branch_id = p_branch_id;
    v_grace := COALESCE(v_grace, 15);

    v_today := (NOW() AT TIME ZONE v_tz)::date;

    RETURN QUERY
    WITH live AS (
        SELECT a.*,
               public.appointment_urgency_now(
                   a.status, a.appointment_date, a.start_time, v_tz, v_grace
               ) AS u,
               EXTRACT(EPOCH FROM (
                   (a.appointment_date + a.start_time) - (NOW() AT TIME ZONE v_tz)
               )) / 60.0 AS mins
          FROM public.appointments a
         WHERE a.branch_id = p_branch_id
           AND a.status = 'SCHEDULED'
           AND a.appointment_date
               BETWEEN (v_today - GREATEST(COALESCE(p_include_overdue_days, 3), 0))
                   AND (v_today + GREATEST(COALESCE(p_horizon_days, 14), 0))
    )
    SELECT l.id, l.customer_id, l.customer_name::text, l.customer_phone::text,
           l.appointment_date, l.start_time, l.end_time, l.total_duration_minutes,
           l.status, l.services, l.estimated_total, l.customer_notes,
           l.reference_code, l.source, l.intended_campaign_offer_id, l.reminder_sent_at,
           l.u, public.appointment_urgency_rank(l.u), l.mins
      FROM live l
     -- Escalation first, then chronology within a level: an owner opening the app sees
     -- unresolved bookings above merely-upcoming ones regardless of date.
     ORDER BY public.appointment_urgency_rank(l.u), l.appointment_date, l.start_time
     LIMIT GREATEST(COALESCE(p_limit, 200), 1);
END;
$$;

COMMENT ON FUNCTION public.get_branch_appointment_queue(UUID, INTEGER, INTEGER, INTEGER) IS
    'Live bookings for a branch across days, ranked by derived urgency. Includes recent '
    'OVERDUE rows that every date-scoped query misses. See migration 012.';

REVOKE ALL ON FUNCTION public.get_branch_appointment_queue(UUID, INTEGER, INTEGER, INTEGER)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_branch_appointment_queue(UUID, INTEGER, INTEGER, INTEGER)
    TO authenticated;


-- ====================================================================================
-- SECTION 4 — get_branch_upcoming_summary(): per-day counts for navigation
-- ====================================================================================
-- So the day-stepper stops being blind. Previously the only way to learn whether Thursday
-- had bookings was to page to Thursday; this returns the whole horizon at once, which is
-- one round trip instead of fourteen.

CREATE OR REPLACE FUNCTION public.get_branch_upcoming_summary(
    p_branch_id UUID,
    p_horizon_days INTEGER DEFAULT 14
)
RETURNS TABLE (
    day DATE,
    scheduled_count INTEGER,
    completed_count INTEGER,
    cancelled_count INTEGER,
    no_show_count INTEGER,
    first_start_time TIME,
    last_start_time TIME,
    expected_revenue NUMERIC
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tz    TEXT;
    v_today DATE;
BEGIN
    PERFORM public.require_branch_role(
        p_branch_id, ARRAY['OWNER','MANAGER','STAFF','APPRENTICE']
    );

    SELECT COALESCE(sp.timezone, 'Asia/Kolkata') INTO v_tz
      FROM public.salon_profiles sp WHERE sp.branch_id = p_branch_id;
    v_tz := COALESCE(v_tz, 'Asia/Kolkata');
    v_today := (NOW() AT TIME ZONE v_tz)::date;

    RETURN QUERY
    -- generate_series, not a plain GROUP BY: a day with no bookings must still come back
    -- as a zero row. Otherwise the client cannot tell "nothing booked" from "not loaded",
    -- and an empty day would simply vanish from the strip.
    SELECT d::date,
           COUNT(*) FILTER (WHERE a.status = 'SCHEDULED')::int,
           COUNT(*) FILTER (WHERE a.status = 'COMPLETED')::int,
           COUNT(*) FILTER (WHERE a.status = 'CANCELLED')::int,
           COUNT(*) FILTER (WHERE a.status = 'NO_SHOW')::int,
           MIN(a.start_time) FILTER (WHERE a.status = 'SCHEDULED'),
           MAX(a.start_time) FILTER (WHERE a.status = 'SCHEDULED'),
           COALESCE(SUM(a.estimated_total) FILTER (WHERE a.status = 'SCHEDULED'), 0)
      FROM generate_series(
               v_today,
               v_today + GREATEST(COALESCE(p_horizon_days, 14), 0),
               INTERVAL '1 day'
           ) d
      LEFT JOIN public.appointments a
             ON a.branch_id = p_branch_id
            AND a.appointment_date = d::date
     GROUP BY d
     ORDER BY d;
END;
$$;

COMMENT ON FUNCTION public.get_branch_upcoming_summary(UUID, INTEGER) IS
    'Per-day booking counts across the horizon, including zero rows for empty days, so the '
    'date navigator can show density instead of requiring blind paging. See migration 012.';

REVOKE ALL ON FUNCTION public.get_branch_upcoming_summary(UUID, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_branch_upcoming_summary(UUID, INTEGER) TO authenticated;


-- ====================================================================================
-- SECTION 5 — claim_due_reminders(): atomic hand-off to the WhatsApp bridge
-- ====================================================================================
-- The database picks who is due; the bridge sends. Splitting it here is what makes the
-- send safe to retry and impossible to duplicate.
--
-- The UPDATE ... RETURNING is one statement, so claiming and marking happen atomically:
-- two bridge instances (or one restarting mid-batch) cannot both take the same row. Note
-- reminder_sent_at is stamped BEFORE the message goes out. That is the deliberate choice
-- — at-most-once, not at-least-once. A duplicate reminder costs the salon a wallet debit
-- and annoys their customer; a missed one is a customer who might still turn up. Given
-- those two failure modes, sending too few is the right way to be wrong.

-- Two steps rather than one UPDATE ... RETURNING: the RETURNING clause can only project
-- columns of the updated table, and the message needs the salon's display name, maps link
-- and contact number from salon_profiles/organizations. So step 1 claims (atomically, which
-- is the part that matters for correctness) and step 2 decorates the claimed ids.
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
    contact_number TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_claimed UUID[];
BEGIN
    IF public.current_org_id() IS NOT NULL OR public.current_role_name() IS NOT NULL THEN
        RAISE EXCEPTION 'claim_due_reminders is callable only by the service role'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Step 1: claim. One statement, so the mark and the selection are atomic.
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
         -- `OF a` is required, not stylistic: a bare FOR UPDATE would try to lock every
         -- table in the FROM, and Postgres refuses to lock the nullable side of an outer
         -- join (salon_profiles here) — "FOR UPDATE cannot be applied to the nullable side
         -- of an outer join". Only the appointment row needs locking anyway.
         -- SKIP LOCKED then steps over rows another worker is mid-claim on instead of
         -- queueing behind them, so two bridge instances divide the batch rather than
         -- serialising.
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
           COALESCE(NULLIF(btrim(sp.public_phone), ''), NULLIF(btrim(sp.whatsapp_number), ''))::text
      FROM public.appointments a
      JOIN public.organizations o        ON o.id = a.org_id
      LEFT JOIN public.salon_profiles sp ON sp.branch_id = a.branch_id
     WHERE a.id = ANY (v_claimed)
     ORDER BY a.appointment_date, a.start_time;
END;
$$;

COMMENT ON FUNCTION public.claim_due_reminders(INTEGER) IS
    'Atomically claim and stamp bookings due a WhatsApp reminder, returning everything the '
    'bridge needs to send. At-most-once by design: stamped before dispatch. Service role '
    'only. See migration 012.';

REVOKE ALL ON FUNCTION public.claim_due_reminders(INTEGER) FROM PUBLIC, anon, authenticated;


-- ====================================================================================
-- SECTION 6 — sweep_overdue_appointments(): tell staff a booking went unresolved
-- ====================================================================================
-- Pure SQL, so pg_cron can own it end to end. This is the piece that makes an unresolved
-- booking impossible to lose: it stops depending on somebody happening to look at the
-- right screen.
--
-- Notifies the same audience notify_new_appointment() does (branch staff plus all owners
-- of the org), and stamps overdue_notified_at so it alerts once per booking, not once per
-- tick. Returns the number of bookings alerted, so the cron log is meaningful.

CREATE OR REPLACE FUNCTION public.sweep_overdue_appointments(p_limit INTEGER DEFAULT 200)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_appt  RECORD;
    v_count INTEGER := 0;
BEGIN
    FOR v_appt IN
        SELECT a.id, a.org_id, a.branch_id, a.customer_name, a.customer_phone,
               a.appointment_date, a.start_time, a.reference_code,
               COALESCE(bs.no_show_grace_minutes, 15) AS grace,
               COALESCE(sp.timezone, 'Asia/Kolkata')  AS tz
          FROM public.appointments a
          LEFT JOIN public.branch_booking_settings bs ON bs.branch_id = a.branch_id
          LEFT JOIN public.salon_profiles sp          ON sp.branch_id = a.branch_id
         WHERE a.status = 'SCHEDULED'
           AND a.overdue_notified_at IS NULL
           -- Bound the lookback: a salon returning after a long absence should get a
           -- useful alert list, not one per forgotten booking since the dawn of time.
           AND a.appointment_date >= ((NOW() AT TIME ZONE COALESCE(sp.timezone, 'Asia/Kolkata'))::date - 7)
           AND public.appointment_urgency_now(
                   a.status, a.appointment_date, a.start_time,
                   COALESCE(sp.timezone, 'Asia/Kolkata'),
                   COALESCE(bs.no_show_grace_minutes, 15)
               ) = 'OVERDUE'
         ORDER BY a.appointment_date, a.start_time
         LIMIT GREATEST(COALESCE(p_limit, 200), 1)
    LOOP
        INSERT INTO public.app_notifications (
            org_id, branch_id, user_id, category, title, message, action_data
        )
        SELECT v_appt.org_id, v_appt.branch_id, m.user_id,
               'ALERT',
               'Booking needs an outcome',
               COALESCE(NULLIF(btrim(v_appt.customer_name), ''),
                        'A customer (' || v_appt.customer_phone || ')')
                   || ' was due at ' || to_char(v_appt.start_time, 'HH12:MI AM')
                   || ' on ' || to_char(v_appt.appointment_date, 'Mon DD')
                   || ' and is still unresolved. Mark them arrived, no-show, or reschedule.',
               jsonb_build_object(
                   'route', '/',
                   'tab', 'appointments',
                   'appointment_id', v_appt.id,
                   'appointment_date', v_appt.appointment_date,
                   'reference_code', v_appt.reference_code,
                   'urgency', 'OVERDUE'
               )
          FROM public.memberships m
          LEFT JOIN public.staff_branch_assignments sba
                 ON sba.user_id = m.user_id AND sba.branch_id = v_appt.branch_id
         WHERE m.org_id = v_appt.org_id
           AND m.is_active IS NOT FALSE
           AND (sba.id IS NOT NULL OR m.role = 'OWNER')
         GROUP BY m.user_id;   -- one row per user even if assigned twice

        UPDATE public.appointments
           SET overdue_notified_at = NOW()
         WHERE id = v_appt.id;

        v_count := v_count + 1;
    END LOOP;

    RETURN v_count;
END;
$$;

COMMENT ON FUNCTION public.sweep_overdue_appointments(INTEGER) IS
    'Alert branch staff about SCHEDULED bookings past their grace period. Once per booking '
    'via overdue_notified_at. Intended for pg_cron. See migration 012.';

REVOKE ALL ON FUNCTION public.sweep_overdue_appointments(INTEGER) FROM PUBLIC, anon, authenticated;


-- ====================================================================================
-- SECTION 7 — NOTIFY ON CANCELLATION
-- ====================================================================================
-- notify_new_appointment() fires AFTER INSERT only, so a customer cancellation (and, once
-- Phase 3 ships, a customer-initiated reschedule) reached nobody. A freed chair is
-- actionable news — it is a slot that can be resold.
--
-- Deliberately silent when a staff member cancels through the app: they performed the
-- action and already saw the toast, so notifying them is noise. Only cancellations with
-- no acting user — i.e. the portal / service role — are announced.

CREATE OR REPLACE FUNCTION public.notify_appointment_cancelled()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT (NEW.status = 'CANCELLED' AND OLD.status <> 'CANCELLED') THEN
        RETURN NEW;
    END IF;

    -- A staff member did this themselves; they don't need telling.
    IF auth.uid() IS NOT NULL THEN
        RETURN NEW;
    END IF;

    INSERT INTO public.app_notifications (
        org_id, branch_id, user_id, category, title, message, action_data
    )
    SELECT NEW.org_id, NEW.branch_id, m.user_id,
           'ALERT',
           'Booking cancelled',
           COALESCE(NULLIF(btrim(NEW.customer_name), ''),
                    'A customer (' || NEW.customer_phone || ')')
               || ' cancelled their ' || to_char(NEW.start_time, 'HH12:MI AM')
               || ' booking on ' || to_char(NEW.appointment_date, 'Mon DD')
               || '. That slot is free again.',
           jsonb_build_object(
               'route', '/',
               'tab', 'appointments',
               'appointment_id', NEW.id,
               'appointment_date', NEW.appointment_date,
               'reference_code', NEW.reference_code,
               'urgency', 'CANCELLED'
           )
      FROM public.memberships m
      LEFT JOIN public.staff_branch_assignments sba
             ON sba.user_id = m.user_id AND sba.branch_id = NEW.branch_id
     WHERE m.org_id = NEW.org_id
       AND m.is_active IS NOT FALSE
       AND (sba.id IS NOT NULL OR m.role = 'OWNER')
     GROUP BY m.user_id;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notify_appointment_cancelled ON public.appointments;
CREATE TRIGGER trg_notify_appointment_cancelled
    AFTER UPDATE OF status ON public.appointments
    FOR EACH ROW EXECUTE FUNCTION public.notify_appointment_cancelled();


-- ====================================================================================
-- SECTION 8 — RESCHEDULE CLEARS THE MARKERS
-- ====================================================================================
-- A booking moved to a new time is due a NEW reminder, and is no longer the overdue thing
-- it may have been a moment ago. Without this, rescheduling a missed 2pm booking to
-- tomorrow would leave both markers set: the customer would never be reminded, and if it
-- were missed again nobody would be told. Migration 011's reschedule_appointment() does
-- not touch these columns, so the rule lives here where it applies to any writer.

CREATE OR REPLACE FUNCTION public.reset_appointment_markers_on_move()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.appointment_date IS DISTINCT FROM OLD.appointment_date
       OR NEW.start_time IS DISTINCT FROM OLD.start_time THEN
        NEW.reminder_sent_at    := NULL;
        NEW.overdue_notified_at := NULL;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_reset_appointment_markers ON public.appointments;
CREATE TRIGGER trg_reset_appointment_markers
    BEFORE UPDATE OF appointment_date, start_time ON public.appointments
    FOR EACH ROW EXECUTE FUNCTION public.reset_appointment_markers_on_move();


-- ====================================================================================
-- SECTION 9 — SCHEDULE THE SWEEP (pg_cron)
-- ====================================================================================
-- Guarded rather than assumed: pg_cron is available on Supabase but must be enabled, and
-- a migration that hard-fails on a missing extension is a migration nobody can run. If it
-- is absent this reports what to do and everything else in the file still applies — the
-- sweep function simply has no caller until someone schedules it.
--
-- Every 10 minutes: frequent enough that "overdue" is noticed while the customer might
-- still be reachable, infrequent enough to be free.
--
-- The reminder job is NOT scheduled here — it needs the bridge to send. See
-- services/whatsapp-bridge/scheduler/reminderScheduler.js.

DO $$
DECLARE
    v_has_cron BOOLEAN;
BEGIN
    SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') INTO v_has_cron;

    IF NOT v_has_cron THEN
        RAISE NOTICE '---------------------------------------------------------------';
        RAISE NOTICE 'pg_cron is not enabled, so the overdue sweep has no scheduler.';
        RAISE NOTICE 'Enable it (Dashboard > Database > Extensions > pg_cron), then run:';
        RAISE NOTICE '  SELECT cron.schedule(''hivance-overdue-sweep'', ''*/10 * * * *'',';
        RAISE NOTICE '                       $$SELECT public.sweep_overdue_appointments()$$);';
        RAISE NOTICE 'Everything else in migration 012 is installed and working.';
        RAISE NOTICE '---------------------------------------------------------------';
        RETURN;
    END IF;

    -- Unschedule first: cron.schedule() on an existing name updates in place on newer
    -- pg_cron but errors on older ones, and this file must stay re-runnable.
    BEGIN
        PERFORM cron.unschedule('hivance-overdue-sweep');
    EXCEPTION WHEN OTHERS THEN
        NULL;  -- not scheduled yet, which is the normal first-run case
    END;

    PERFORM cron.schedule(
        'hivance-overdue-sweep',
        '*/10 * * * *',
        $job$SELECT public.sweep_overdue_appointments()$job$
    );

    RAISE NOTICE 'Scheduled hivance-overdue-sweep (every 10 minutes).';
END $$;


-- ====================================================================================
-- SECTION 10 — VERIFY
-- ====================================================================================

DO $$
DECLARE
    v_missing TEXT[] := ARRAY[]::TEXT[];
    f TEXT;
BEGIN
    FOREACH f IN ARRAY ARRAY[
        'appointment_urgency_now', 'appointment_urgency_rank',
        'get_branch_appointment_queue', 'get_branch_upcoming_summary',
        'claim_due_reminders', 'sweep_overdue_appointments'
    ] LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public' AND p.proname = f
        ) THEN
            v_missing := array_append(v_missing, f);
        END IF;
    END LOOP;

    IF array_length(v_missing, 1) > 0 THEN
        RAISE EXCEPTION 'Migration 012 FAILED: missing %', array_to_string(v_missing, ', ');
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgname = 'trg_notify_appointment_cancelled'
           AND tgrelid = 'public.appointments'::regclass
    ) THEN
        RAISE EXCEPTION 'Migration 012 FAILED: cancellation trigger missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgname = 'trg_reset_appointment_markers'
           AND tgrelid = 'public.appointments'::regclass
    ) THEN
        RAISE EXCEPTION 'Migration 012 FAILED: marker-reset trigger missing';
    END IF;

    RAISE NOTICE 'Migration 012 OK — urgency, queue, summary, reminders and sweep installed.';
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECKS (optional, run by hand)
-- ====================================================================================
-- 1) Urgency of a booking two hours out, then two hours ago:
--      select public.appointment_urgency_now('SCHEDULED', current_date, '23:59:00');
--      -- expect UPCOMING (or DUE_SOON/STARTING depending on the clock)
--
-- 2) The work list, as a staff member of the branch:
--      select urgency, appointment_date, start_time, customer_name
--        from public.get_branch_appointment_queue('<branch-id>');
--      -- expect OVERDUE rows first, then STARTING, DUE_SOON, UPCOMING
--
-- 3) The day strip, including empty days:
--      select day, scheduled_count from public.get_branch_upcoming_summary('<branch-id>', 7);
--      -- expect exactly 8 rows (today + 7), zeros included
--
-- 4) The sweep is idempotent — run it twice:
--      select public.sweep_overdue_appointments();   -- e.g. 3
--      select public.sweep_overdue_appointments();   -- expect 0
--
-- 5) Rescheduling clears the markers:
--      select reminder_sent_at, overdue_notified_at from appointments where id = '<id>';
--      select * from public.reschedule_appointment('<id>', current_date + 1, '11:00:00');
--      select reminder_sent_at, overdue_notified_at from appointments where id = '<id>';
--      -- expect both NULL afterwards
--
-- 6) Confirm the cron job exists:
--      select jobname, schedule, active from cron.job where jobname = 'hivance-overdue-sweep';
-- ====================================================================================
