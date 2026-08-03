-- ====================================================================================
-- MIGRATION 014 — CUSTOMER SELF-SERVICE: MANAGE TOKENS, RESCHEDULE, CANCEL, HISTORY
-- ====================================================================================
-- Until now the booking portal has been write-only. phone-session.ts states it as a
-- security property:
--
--     "an attacker could create a booking in that person's name at a salon. They could
--      not read booking history (no such endpoint), could not cancel anything (no such
--      endpoint)"
--
-- That was accurate. There is no GET for a customer's bookings, no cancel, no reschedule —
-- Confirmation.tsx just says "Need to change or cancel? Call the salon and quote {ref}."
--
-- ------------------------------------------------------------------------------------
-- WHY NOT JUST REUSE THE 30-DAY hv_phone COOKIE
-- ------------------------------------------------------------------------------------
-- Because that cookie is a VERIFICATION RECEIPT, not a session. Its safety argument is
-- precisely that it grants nothing: it only pre-fills "this number is verified" so a
-- returning customer skips an SMS. The moment it also authorises reading history and
-- cancelling appointments, it becomes a bearer credential for someone's salon visit
-- history — and on a shared or handed-down phone (extremely common in this market) that
-- leaks one person's data to the next and lets them cancel a stranger's booking.
--
-- So this migration adds TWO capabilities at TWO different sensitivities:
--
--   1. MANAGE TOKEN (this file, Sections 1–5)
--      A signed, single-appointment token sent in the WhatsApp confirmation. Scope is
--      exactly one booking: no enumeration, no history, no other customer. It rides a
--      message the customer already received, so managing the booking in front of them
--      costs zero friction. This is the 95% case.
--
--   2. FRESH-OTP HISTORY (Section 6)
--      Listing every booking for a phone number is strictly more sensitive than acting on
--      one booking you were handed a link to, so it demands a fresh SMS verification —
--      never the long-lived cookie. Same reasoning the cookie's own comment applies to
--      itself.
--
-- ------------------------------------------------------------------------------------
-- WHY CANCELLATION IS OPT-IN PER SALON
-- ------------------------------------------------------------------------------------
-- branch_booking_settings.cancellation_policy already exists but is free TEXT, rendered
-- for display only (VisitDetails.tsx) and edited as prose (RulesTab.tsx). There is no
-- boolean, so "may this customer cancel?" is currently unanswerable.
--
-- allow_customer_cancellation defaults FALSE. A salon that has not thought about it does
-- not silently gain a feature where customers can drop bookings — and for a salon running
-- near capacity, a self-serve cancel button is a real revenue decision, not a convenience
-- toggle. Rescheduling is different: it keeps the customer, so it is allowed by default.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Requires migrations 011–013.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — SETTINGS
-- ====================================================================================

ALTER TABLE public.branch_booking_settings
    ADD COLUMN IF NOT EXISTS allow_customer_cancellation BOOLEAN DEFAULT FALSE;

ALTER TABLE public.branch_booking_settings
    ADD COLUMN IF NOT EXISTS allow_customer_reschedule BOOLEAN DEFAULT TRUE;

-- How close to the appointment a customer may still change it themselves. Past this, the
-- salon is already holding a chair and staffing for them, so the change has to be a
-- conversation — the link starts telling them to call instead.
ALTER TABLE public.branch_booking_settings
    ADD COLUMN IF NOT EXISTS customer_change_cutoff_hours INTEGER DEFAULT 2;

DO $$ BEGIN
    ALTER TABLE public.branch_booking_settings
        ADD CONSTRAINT bbs_change_cutoff CHECK (customer_change_cutoff_hours BETWEEN 0 AND 168);
EXCEPTION WHEN duplicate_object THEN NULL;
          WHEN check_violation THEN
              RAISE NOTICE 'Skipped bbs_change_cutoff: existing rows violate it.';
END $$;

COMMENT ON COLUMN public.branch_booking_settings.allow_customer_cancellation IS
    'Whether a customer may cancel their own booking from the manage link. FALSE by default: '
    'for a salon near capacity this is a revenue decision, not a convenience toggle. '
    'See migration 014.';

COMMENT ON COLUMN public.branch_booking_settings.customer_change_cutoff_hours IS
    'How close to the start time a customer may still self-serve a change. Inside this window '
    'the manage page routes them to the phone instead. See migration 014.';


-- ====================================================================================
-- SECTION 2 — MANAGE TOKENS
-- ====================================================================================
-- Modelled on booking_preview_tokens (migration 007), which solved the same shape of
-- problem: hand out a URL that grants narrow, time-boxed, read-mostly access to exactly
-- one row, with no login.
--
-- Differences from that table, each deliberate:
--   • Lives as long as the booking is actionable (start + 1 day), not 15 minutes — the
--     customer receives this in a WhatsApp days ahead and must be able to use it then.
--   • Permits two specific WRITES (reschedule, cancel), so every use is logged.
--   • One token per appointment, reused on resend, so a customer who gets a confirmation
--     and then a reminder sees the same link rather than accumulating live credentials.

CREATE TABLE IF NOT EXISTS public.booking_manage_tokens (
    -- hex, like 007: guaranteed URL-safe as a path segment with no encoding surprises.
    -- 32 bytes rather than 007's 24 — this one authorises writes and lives for days.
    token TEXT PRIMARY KEY DEFAULT encode(extensions.gen_random_bytes(32), 'hex'),
    appointment_id UUID NOT NULL REFERENCES public.appointments(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    -- Observability for a credential that travels over WhatsApp: if one is ever abused, the
    -- counters are how we notice.
    last_used_at TIMESTAMPTZ,
    use_count INTEGER NOT NULL DEFAULT 0,
    revoked_at TIMESTAMPTZ,

    -- One live token per booking. Resending a link returns the existing one instead of
    -- minting a second — fewer live credentials for the same capability.
    CONSTRAINT bmt_appointment_unique UNIQUE (appointment_id)
);

CREATE INDEX IF NOT EXISTS idx_bmt_appointment ON public.booking_manage_tokens (appointment_id);
CREATE INDEX IF NOT EXISTS idx_bmt_expiry ON public.booking_manage_tokens (expires_at);

COMMENT ON TABLE public.booking_manage_tokens IS
    'Single-appointment tokens letting a customer view and change one booking without an '
    'account. Scope is exactly one row — no enumeration, no history. See migration 014.';

ALTER TABLE public.booking_manage_tokens ENABLE ROW LEVEL SECURITY;

-- No direct grants at all: every access goes through the SECURITY DEFINER functions below,
-- the same RPC-only pattern booking_preview_tokens and branch_closures use.
REVOKE ALL ON public.booking_manage_tokens FROM PUBLIC, anon, authenticated;


-- ====================================================================================
-- SECTION 3 — MINT
-- ====================================================================================
-- Called by the portal (service role) when sending a confirmation or reminder, and by the
-- staff app if someone needs the link resent.

CREATE OR REPLACE FUNCTION public.issue_booking_manage_token(p_appointment_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_appt    RECORD;
    v_token   TEXT;
    v_expires TIMESTAMPTZ;
BEGIN
    SELECT a.id, a.branch_id, a.appointment_date, a.start_time, a.status
      INTO v_appt
      FROM public.appointments a
     WHERE a.id = p_appointment_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'appointment % not found', p_appointment_id
            USING ERRCODE = 'no_data_found';
    END IF;

    -- Staff may mint one to resend a link; the portal's service role has no JWT claims and
    -- passes through require_branch_role()'s trusted-server carve-out.
    PERFORM public.require_branch_role(
        v_appt.branch_id, ARRAY['OWNER','MANAGER','STAFF']
    );

    -- Valid until a day after the appointment. Not "forever": a token that outlives the
    -- booking is a credential with no purpose left to serve. Not "until start" either —
    -- someone arriving to a mix-up wants the link to still open.
    v_expires := (v_appt.appointment_date + v_appt.start_time + INTERVAL '1 day')
                 AT TIME ZONE COALESCE(
                     (SELECT sp.timezone FROM public.salon_profiles sp
                       WHERE sp.branch_id = v_appt.branch_id),
                     'Asia/Kolkata'
                 );

    -- Opportunistic sweep: this table has no scheduled job, so each mint clears its own
    -- dead rows rather than growing without bound (same approach as migration 007).
    DELETE FROM public.booking_manage_tokens
     WHERE expires_at < NOW() - INTERVAL '7 days';

    INSERT INTO public.booking_manage_tokens (appointment_id, expires_at)
    VALUES (p_appointment_id, v_expires)
    ON CONFLICT (appointment_id) DO UPDATE
        -- Reuse the same token, but refresh the window and un-revoke: a rescheduled booking
        -- has a new date, so its link must outlive the original expiry.
        SET expires_at = EXCLUDED.expires_at,
            revoked_at = NULL
    RETURNING token INTO v_token;

    RETURN v_token;
END;
$$;

COMMENT ON FUNCTION public.issue_booking_manage_token(UUID) IS
    'Mint (or refresh) the single manage token for one booking. See migration 014.';

REVOKE ALL ON FUNCTION public.issue_booking_manage_token(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.issue_booking_manage_token(UUID) TO authenticated;


-- ====================================================================================
-- SECTION 4 — RESOLVE
-- ====================================================================================
-- What the manage page renders. Returns the booking plus what the customer is PERMITTED
-- to do with it, so the page never has to infer policy — and so a UI bug cannot offer an
-- action the server would refuse.
--
-- Deliberately returns NO other customer's data and no branch-internal fields. The phone
-- is returned MASKED: the page needs to show "we'll message ••••43210" for confidence,
-- and a full number in a response is one screenshot away from being someone's contact
-- details.

CREATE OR REPLACE FUNCTION public.resolve_booking_manage_token(p_token TEXT)
RETURNS TABLE (
    appointment_id UUID,
    branch_id UUID,
    slug TEXT,
    salon_name TEXT,
    where_label TEXT,
    google_maps_url TEXT,
    contact_phone TEXT,
    customer_name TEXT,
    phone_masked TEXT,
    appointment_date DATE,
    start_time TIME,
    total_duration_minutes INTEGER,
    status appointment_status,
    services JSONB,
    estimated_total NUMERIC,
    reference_code TEXT,
    can_reschedule BOOLEAN,
    can_cancel BOOLEAN,
    cutoff_passed BOOLEAN,
    cancellation_policy TEXT,
    max_advance_days INTEGER,
    timezone TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tok RECORD;
    v_tz  TEXT;
BEGIN
    SELECT t.* INTO v_tok
      FROM public.booking_manage_tokens t
     WHERE t.token = p_token
       AND t.revoked_at IS NULL
       AND t.expires_at > NOW();

    IF NOT FOUND THEN
        RETURN;
    END IF;

    UPDATE public.booking_manage_tokens
       SET last_used_at = NOW(), use_count = use_count + 1
     WHERE token = p_token;

    SELECT COALESCE(sp.timezone, 'Asia/Kolkata') INTO v_tz
      FROM public.appointments a
      LEFT JOIN public.salon_profiles sp ON sp.branch_id = a.branch_id
     WHERE a.id = v_tok.appointment_id;
    v_tz := COALESCE(v_tz, 'Asia/Kolkata');

    RETURN QUERY
    SELECT a.id,
           a.branch_id,
           b.slug::text,
           COALESCE(NULLIF(btrim(sp.display_name), ''), o.name)::text,
           NULLIF(concat_ws(', ',
               NULLIF(btrim(sp.address_line1), ''),
               NULLIF(btrim(sp.landmark), ''),
               NULLIF(btrim(sp.city), '')
           ), '')::text,
           sp.google_maps_url::text,
           COALESCE(NULLIF(btrim(sp.public_phone), ''), NULLIF(btrim(sp.whatsapp_number), ''))::text,
           a.customer_name::text,
           ('•••••' || right(a.customer_phone, 5))::text,
           a.appointment_date,
           a.start_time,
           a.total_duration_minutes,
           a.status,
           a.services,
           a.estimated_total,
           a.reference_code,
           (a.status = 'SCHEDULED'
             AND COALESCE(bs.allow_customer_reschedule, TRUE)
             AND NOT cut.passed),
           (a.status = 'SCHEDULED'
             AND COALESCE(bs.allow_customer_cancellation, FALSE)
             AND NOT cut.passed),
           cut.passed,
           bs.cancellation_policy::text,
           COALESCE(bs.max_advance_days, 14),
           v_tz
      FROM public.appointments a
      JOIN public.branches b                     ON b.id = a.branch_id
      JOIN public.organizations o                ON o.id = a.org_id
      LEFT JOIN public.salon_profiles sp          ON sp.branch_id = a.branch_id
      LEFT JOIN public.branch_booking_settings bs ON bs.branch_id = a.branch_id
      CROSS JOIN LATERAL (
          SELECT ((a.appointment_date + a.start_time)
                  - (COALESCE(bs.customer_change_cutoff_hours, 2) || ' hours')::interval)
                 <= (NOW() AT TIME ZONE v_tz) AS passed
      ) cut
     WHERE a.id = v_tok.appointment_id;
END;
$$;

COMMENT ON FUNCTION public.resolve_booking_manage_token(TEXT) IS
    'The booking behind a manage token, plus what the customer may do with it. Phone is '
    'masked; no other customer''s data is reachable. See migration 014.';

-- Service role only: the portal's Route Handlers are the only intended caller, and this
-- both mutates use counters and returns customer detail.
REVOKE ALL ON FUNCTION public.resolve_booking_manage_token(TEXT) FROM PUBLIC, anon, authenticated;


-- ====================================================================================
-- SECTION 5 — CUSTOMER WRITES
-- ====================================================================================
-- Why these cannot reuse migration 011's reschedule_appointment():
--
--   1. It calls require_branch_role(branch_id, ['OWNER','MANAGER','STAFF']). A customer is
--      none of those. The service role's carve-out would let the PORTAL through, but then
--      the RPC applies no customer-specific rule at all.
--   2. Staff rules and customer rules genuinely differ: staff may move a booking to any
--      open slot including one 20 minutes away; a customer must respect the cutoff and the
--      branch's allow_customer_* flags.
--
-- Same lock, same capacity checks, different authorisation and different policy. The token
-- IS the authorisation, which is why both functions take it rather than an appointment id —
-- there is no argument a caller can substitute to reach another booking.

CREATE OR REPLACE FUNCTION public.customer_reschedule_booking(
    p_token TEXT,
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
    v_tok      RECORD;
    v_appt     RECORD;
    v_settings RECORD;
    v_tz       TEXT;
    v_now      TIMESTAMP;
    v_today    DATE;
    v_duration INT;
    v_end_time TIME;
    v_taken    INT;
    v_slot_ok  BOOLEAN;
BEGIN
    SELECT t.* INTO v_tok
      FROM public.booking_manage_tokens t
     WHERE t.token = p_token AND t.revoked_at IS NULL AND t.expires_at > NOW();

    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, 'INVALID_TOKEN',
            'This link has expired. Please contact the salon.', NULL::time;
        RETURN;
    END IF;

    SELECT * INTO v_appt FROM public.appointments WHERE id = v_tok.appointment_id;
    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, 'NOT_FOUND',
            'That booking no longer exists.', NULL::time;
        RETURN;
    END IF;

    IF v_appt.status <> 'SCHEDULED' THEN
        RETURN QUERY SELECT FALSE, 'NOT_SCHEDULED',
            format('This booking is already marked %s. Please contact the salon.',
                   lower(v_appt.status::text)),
            NULL::time;
        RETURN;
    END IF;

    SELECT * INTO v_settings
      FROM public.branch_booking_settings WHERE branch_id = v_appt.branch_id;

    IF NOT COALESCE(v_settings.allow_customer_reschedule, TRUE) THEN
        RETURN QUERY SELECT FALSE, 'NOT_PERMITTED',
            'This salon asks that changes are made over the phone.', NULL::time;
        RETURN;
    END IF;

    SELECT COALESCE(sp.timezone, 'Asia/Kolkata') INTO v_tz
      FROM public.salon_profiles sp WHERE sp.branch_id = v_appt.branch_id;
    v_tz := COALESCE(v_tz, 'Asia/Kolkata');
    v_now := NOW() AT TIME ZONE v_tz;
    v_today := v_now::date;

    -- The cutoff, re-checked here and not merely in the UI. resolve_...() returns
    -- can_reschedule for rendering, but a page left open past the cutoff would still have
    -- a live button, so this is where it actually binds.
    IF ((v_appt.appointment_date + v_appt.start_time)
        - (COALESCE(v_settings.customer_change_cutoff_hours, 2) || ' hours')::interval) <= v_now THEN
        RETURN QUERY SELECT FALSE, 'CUTOFF_PASSED',
            'It''s too close to your appointment to change it online. Please call the salon.',
            NULL::time;
        RETURN;
    END IF;

    IF p_date < v_today THEN
        RETURN QUERY SELECT FALSE, 'DATE_IN_PAST', 'Please pick a future date.', NULL::time;
        RETURN;
    END IF;

    IF p_date > (v_today + COALESCE(v_settings.max_advance_days, 14)) THEN
        RETURN QUERY SELECT FALSE, 'DATE_TOO_FAR',
            format('You can only book up to %s days ahead.',
                   COALESCE(v_settings.max_advance_days, 14)), NULL::time;
        RETURN;
    END IF;

    -- The NEW slot must also respect min_advance_minutes: a customer must not be able to
    -- move a booking to 10 minutes from now when the branch requires an hour's notice.
    IF (p_date + p_start_time)
       < (v_now + (COALESCE(v_settings.min_advance_minutes, 60) || ' minutes')::interval) THEN
        RETURN QUERY SELECT FALSE, 'TOO_SOON',
            'Please choose a time a little further ahead.', NULL::time;
        RETURN;
    END IF;

    IF public.is_branch_closed_on(v_appt.branch_id, p_date) THEN
        RETURN QUERY SELECT FALSE, 'BRANCH_CLOSED',
            'The salon is closed on that date.', NULL::time;
        RETURN;
    END IF;

    -- Duration comes from the existing row: rescheduling changes WHEN, never WHAT. Buffer
    -- included exactly as create_booking() does it.
    v_duration := COALESCE(v_appt.total_duration_minutes,
                           v_settings.default_service_duration_minutes, 30);
    v_end_time := (p_start_time
                   + ((v_duration + COALESCE(v_settings.buffer_minutes, 0)) || ' minutes')::interval)::time;

    -- Same lock key create_booking() and reschedule_appointment() use, so a customer moving
    -- into the last chair serialises against a staff member booking it.
    PERFORM pg_advisory_xact_lock(hashtext(v_appt.branch_id::text || p_date::text));

    SELECT EXISTS (
        SELECT 1 FROM public.get_branch_availability(v_appt.branch_id, p_date, v_duration) av
         WHERE av.slot_time = p_start_time AND av.is_available
    ) INTO v_slot_ok;

    IF NOT v_slot_ok
       AND NOT (p_date = v_appt.appointment_date AND p_start_time = v_appt.start_time) THEN
        RETURN QUERY SELECT FALSE, 'SLOT_UNAVAILABLE',
            'Sorry, that time was just taken. Please pick another.', NULL::time;
        RETURN;
    END IF;

    SELECT count(*)::int INTO v_taken
      FROM public.appointments a
     WHERE a.branch_id = v_appt.branch_id
       AND a.appointment_date = p_date
       AND a.id <> v_appt.id
       AND public.appointment_occupies_slot(a.status)
       AND a.start_time < v_end_time
       AND COALESCE(a.end_time, (a.start_time + '30 minutes'::interval)::time) > p_start_time;

    IF v_taken >= v_settings.max_concurrent_bookings THEN
        RETURN QUERY SELECT FALSE, 'SLOT_UNAVAILABLE',
            'Sorry, that time is full. Please pick another.', NULL::time;
        RETURN;
    END IF;

    -- Same row, same reference_code, same token: everything the customer already holds
    -- keeps working. The 012 trigger clears reminder_sent_at so they're reminded about the
    -- NEW time.
    UPDATE public.appointments
       SET appointment_date = p_date,
           start_time       = p_start_time,
           end_time         = v_end_time,
           updated_at       = NOW()
     WHERE id = v_appt.id;

    -- Extend the token past the new date, or a booking moved later would outlive its link.
    UPDATE public.booking_manage_tokens
       SET expires_at = (p_date + p_start_time + INTERVAL '1 day') AT TIME ZONE v_tz
     WHERE token = p_token;

    -- Tell the salon. A customer moving their own booking is exactly the kind of change
    -- staff must not discover by noticing an empty chair.
    INSERT INTO public.app_notifications (
        org_id, branch_id, user_id, category, title, message, action_data
    )
    SELECT v_appt.org_id, v_appt.branch_id, m.user_id,
           'ALERT',
           'Booking moved by customer',
           COALESCE(NULLIF(btrim(v_appt.customer_name), ''),
                    'A customer (' || v_appt.customer_phone || ')')
               || ' moved their booking from '
               || to_char(v_appt.start_time, 'HH12:MI AM') || ' on '
               || to_char(v_appt.appointment_date, 'Mon DD') || ' to '
               || to_char(p_start_time, 'HH12:MI AM') || ' on '
               || to_char(p_date, 'Mon DD') || '.',
           jsonb_build_object(
               'route', '/', 'tab', 'appointments',
               'appointment_id', v_appt.id,
               'appointment_date', p_date,
               'reference_code', v_appt.reference_code,
               'urgency', 'RESCHEDULED'
           )
      FROM public.memberships m
      LEFT JOIN public.staff_branch_assignments sba
             ON sba.user_id = m.user_id AND sba.branch_id = v_appt.branch_id
     WHERE m.org_id = v_appt.org_id
       AND m.is_active IS NOT FALSE
       AND (sba.id IS NOT NULL OR m.role = 'OWNER')
     GROUP BY m.user_id;

    RETURN QUERY SELECT TRUE, NULL::text, NULL::text, v_end_time;
END;
$$;

COMMENT ON FUNCTION public.customer_reschedule_booking(TEXT, DATE, TIME) IS
    'Customer-initiated reschedule via manage token. Enforces the branch''s cutoff, notice '
    'and permission flags, under the same advisory lock as create_booking(). Notifies staff. '
    'See migration 014.';

REVOKE ALL ON FUNCTION public.customer_reschedule_booking(TEXT, DATE, TIME)
    FROM PUBLIC, anon, authenticated;


CREATE OR REPLACE FUNCTION public.customer_cancel_booking(
    p_token TEXT,
    p_reason TEXT DEFAULT NULL
)
RETURNS TABLE (
    out_success BOOLEAN,
    out_error_code TEXT,
    out_error_message TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tok      RECORD;
    v_appt     RECORD;
    v_settings RECORD;
    v_tz       TEXT;
    v_now      TIMESTAMP;
BEGIN
    SELECT t.* INTO v_tok
      FROM public.booking_manage_tokens t
     WHERE t.token = p_token AND t.revoked_at IS NULL AND t.expires_at > NOW();

    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, 'INVALID_TOKEN',
            'This link has expired. Please contact the salon.';
        RETURN;
    END IF;

    SELECT * INTO v_appt FROM public.appointments WHERE id = v_tok.appointment_id;
    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, 'NOT_FOUND', 'That booking no longer exists.';
        RETURN;
    END IF;

    -- Idempotent: a customer double-tapping Cancel, or reopening the link afterwards, gets
    -- success rather than a confusing error about a booking they already cancelled.
    IF v_appt.status = 'CANCELLED' THEN
        RETURN QUERY SELECT TRUE, NULL::text, NULL::text;
        RETURN;
    END IF;

    IF v_appt.status <> 'SCHEDULED' THEN
        RETURN QUERY SELECT FALSE, 'NOT_SCHEDULED',
            format('This booking is already marked %s. Please contact the salon.',
                   lower(v_appt.status::text));
        RETURN;
    END IF;

    SELECT * INTO v_settings
      FROM public.branch_booking_settings WHERE branch_id = v_appt.branch_id;

    -- Opt-in per salon, default FALSE. For a salon near capacity, self-serve cancellation
    -- is a revenue decision — so silence means no.
    IF NOT COALESCE(v_settings.allow_customer_cancellation, FALSE) THEN
        RETURN QUERY SELECT FALSE, 'NOT_PERMITTED',
            'Please call the salon to cancel this booking.';
        RETURN;
    END IF;

    SELECT COALESCE(sp.timezone, 'Asia/Kolkata') INTO v_tz
      FROM public.salon_profiles sp WHERE sp.branch_id = v_appt.branch_id;
    v_tz := COALESCE(v_tz, 'Asia/Kolkata');
    v_now := NOW() AT TIME ZONE v_tz;

    IF ((v_appt.appointment_date + v_appt.start_time)
        - (COALESCE(v_settings.customer_change_cutoff_hours, 2) || ' hours')::interval) <= v_now THEN
        RETURN QUERY SELECT FALSE, 'CUTOFF_PASSED',
            'It''s too close to your appointment to cancel online. Please call the salon.';
        RETURN;
    END IF;

    -- cancelled_at is stamped by the 001 trigger. cancelled_by stays NULL, which is exactly
    -- how the 012 cancellation trigger recognises this as customer-initiated (auth.uid() is
    -- NULL for the service role) and therefore worth notifying staff about.
    UPDATE public.appointments
       SET status = 'CANCELLED',
           cancellation_reason = COALESCE(NULLIF(btrim(p_reason), ''), 'Cancelled by customer'),
           updated_at = NOW()
     WHERE id = v_appt.id;

    -- The link has served its purpose and the booking is gone; leaving a live write
    -- credential for a cancelled row has no upside.
    UPDATE public.booking_manage_tokens SET revoked_at = NOW() WHERE token = p_token;

    RETURN QUERY SELECT TRUE, NULL::text, NULL::text;
END;
$$;

COMMENT ON FUNCTION public.customer_cancel_booking(TEXT, TEXT) IS
    'Customer-initiated cancellation via manage token. Requires the branch to have opted in '
    'via allow_customer_cancellation. Idempotent. See migration 014.';

REVOKE ALL ON FUNCTION public.customer_cancel_booking(TEXT, TEXT)
    FROM PUBLIC, anon, authenticated;


-- ====================================================================================
-- SECTION 6 — BOOKING HISTORY (fresh-OTP only)
-- ====================================================================================
-- Listing every booking for a phone number is strictly more sensitive than acting on the
-- one booking you were handed a link to. It reveals a pattern of visits across salons —
-- where someone goes, how often, what they spend.
--
-- So this takes a PHONE and the portal only calls it after a FRESH Firebase verification,
-- never on the strength of the 30-day cookie. That is enforced in the Route Handler; this
-- function is service-role-only and cannot be reached from a browser at all.
--
-- Scoped to bookings, not customers: it deliberately does not join customer_notes, tags,
-- wallet balances or anything else the salon records about the person.

CREATE OR REPLACE FUNCTION public.get_customer_bookings(
    p_phone TEXT,
    p_limit INTEGER DEFAULT 30
)
RETURNS TABLE (
    appointment_id UUID,
    slug TEXT,
    salon_name TEXT,
    where_label TEXT,
    appointment_date DATE,
    start_time TIME,
    status appointment_status,
    services JSONB,
    estimated_total NUMERIC,
    reference_code TEXT,
    is_upcoming BOOLEAN,
    manage_token TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_phone TEXT;
BEGIN
    -- Normalise to the 10-digit form the column stores, so '+91 98765 43210' and
    -- '9876543210' resolve to the same customer.
    v_phone := regexp_replace(COALESCE(p_phone, ''), '\D', '', 'g');
    IF length(v_phone) = 12 AND left(v_phone, 2) = '91' THEN
        v_phone := right(v_phone, 10);
    END IF;

    IF v_phone !~ '^[6-9]\d{9}$' THEN
        RETURN;   -- not a valid Indian mobile: nothing to look up
    END IF;

    RETURN QUERY
    SELECT a.id,
           b.slug::text,
           COALESCE(NULLIF(btrim(sp.display_name), ''), o.name)::text,
           NULLIF(concat_ws(', ',
               NULLIF(btrim(sp.landmark), ''),
               NULLIF(btrim(sp.city), '')
           ), '')::text,
           a.appointment_date,
           a.start_time,
           a.status,
           a.services,
           a.estimated_total,
           a.reference_code,
           (a.status IN ('SCHEDULED', 'ARRIVED')
            AND (a.appointment_date + a.start_time)
                >= (NOW() AT TIME ZONE COALESCE(sp.timezone, 'Asia/Kolkata'))),
           -- The manage link for upcoming bookings only, so the history page can offer
           -- "change this" without minting anything for a visit already finished.
           CASE
               WHEN a.status = 'SCHEDULED' THEN t.token
               ELSE NULL
           END::text
      FROM public.appointments a
      JOIN public.branches b                     ON b.id = a.branch_id
      JOIN public.organizations o                ON o.id = a.org_id
      LEFT JOIN public.salon_profiles sp          ON sp.branch_id = a.branch_id
      LEFT JOIN public.booking_manage_tokens t    ON t.appointment_id = a.id
                                                 AND t.revoked_at IS NULL
                                                 AND t.expires_at > NOW()
     WHERE a.customer_phone = v_phone
     ORDER BY a.appointment_date DESC, a.start_time DESC
     LIMIT GREATEST(COALESCE(p_limit, 30), 1);
END;
$$;

COMMENT ON FUNCTION public.get_customer_bookings(TEXT, INTEGER) IS
    'Every booking for a phone number, for the OTP-gated history page. Service role only; '
    'the portal must require a FRESH verification, never the 30-day cookie. See migration 014.';

REVOKE ALL ON FUNCTION public.get_customer_bookings(TEXT, INTEGER)
    FROM PUBLIC, anon, authenticated;


-- ====================================================================================
-- SECTION 7 — VERIFY
-- ====================================================================================

DO $$
DECLARE
    v_missing TEXT[] := ARRAY[]::TEXT[];
    f TEXT;
BEGIN
    FOREACH f IN ARRAY ARRAY[
        'issue_booking_manage_token', 'resolve_booking_manage_token',
        'customer_reschedule_booking', 'customer_cancel_booking',
        'get_customer_bookings'
    ] LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public' AND p.proname = f
        ) THEN
            v_missing := array_append(v_missing, f);
        END IF;
    END LOOP;

    IF array_length(v_missing, 1) > 0 THEN
        RAISE EXCEPTION 'Migration 014 FAILED: missing %', array_to_string(v_missing, ', ');
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'booking_manage_tokens'
    ) THEN
        RAISE EXCEPTION 'Migration 014 FAILED: booking_manage_tokens missing';
    END IF;

    -- appointment_occupies_slot() is 013b's. customer_reschedule_booking() uses it for its
    -- capacity count, so 014 cannot work correctly without it.
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'appointment_occupies_slot'
    ) THEN
        RAISE EXCEPTION 'Migration 014 FAILED: appointment_occupies_slot() missing — '
                        'run 013a and 013b first.';
    END IF;

    -- Anything callable by `anon` here would be an unauthenticated write path into
    -- appointments, so this is worth asserting rather than trusting the REVOKEs above.
    IF EXISTS (
        SELECT 1 FROM information_schema.role_routine_grants
         WHERE routine_schema = 'public'
           AND grantee IN ('anon', 'PUBLIC')
           AND routine_name IN ('customer_reschedule_booking', 'customer_cancel_booking',
                                'get_customer_bookings', 'resolve_booking_manage_token')
    ) THEN
        RAISE EXCEPTION 'Migration 014 FAILED: a customer RPC is callable by anon.';
    END IF;

    RAISE NOTICE 'Migration 014 OK — manage tokens, customer reschedule/cancel, history.';
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECKS (optional, run by hand)
-- ====================================================================================
-- 1) Mint a link for a real booking (as staff, or service role):
--      select public.issue_booking_manage_token('<appointment-id>');
--
-- 2) Resolve it — note can_cancel is FALSE until the branch opts in:
--      select salon_name, can_reschedule, can_cancel, cutoff_passed, phone_masked
--        from public.resolve_booking_manage_token('<token>');
--
-- 3) Opt the branch in, then re-resolve:
--      update branch_booking_settings set allow_customer_cancellation = true
--       where branch_id = '<branch>';
--      -- expect can_cancel = true
--
-- 4) Minting twice returns the SAME token (one live credential per booking):
--      select public.issue_booking_manage_token('<appointment-id>');
--
-- 5) A bad token leaks nothing — zero rows, not an error:
--      select count(*) from public.resolve_booking_manage_token('deadbeef');
--
-- 6) Cutoff is enforced server-side, not just in the UI. Set the cutoff wide and retry:
--      update branch_booking_settings set customer_change_cutoff_hours = 168
--       where branch_id = '<branch>';
--      select * from public.customer_reschedule_booking('<token>', current_date + 1, '11:00:00');
--      -- expect out_error_code = 'CUTOFF_PASSED'
--
-- 7) Cancelling revokes the token:
--      select * from public.customer_cancel_booking('<token>', 'Something came up');
--      select count(*) from public.resolve_booking_manage_token('<token>');  -- expect 0
--
-- 8) History resolves either phone format to the same rows:
--      select count(*) from public.get_customer_bookings('9876543210');
--      select count(*) from public.get_customer_bookings('+91 98765 43210');
-- ====================================================================================
