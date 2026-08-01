-- ====================================================================================
-- MIGRATION 008 — STAFF-CREATED BOOKINGS
-- ====================================================================================
-- Today create_booking() is reachable two ways: the public portal (service role, no JWT
-- claims) and nothing else — 002d revoked EXECUTE from `authenticated` outright, because
-- at the time no staff-facing caller existed and leaving it open was pure attack surface.
-- There is still no way for a staff member to book a phone-in or walk-in customer for a
-- future slot from inside the ERP; AppointmentsPage.tsx is read-only (view + cancel).
--
-- This migration lets staff call create_booking() directly, reusing the same
-- require_branch_role() gate every other staff write path in this project already uses
-- (migration 002d), instead of inventing a second authorization mechanism:
--   - Service role (public portal): no JWT claims -> require_branch_role lets it through
--     unchanged. Customer-facing behavior is untouched.
--   - OWNER (org-wide) / MANAGER / STAFF of the branch: now allowed. APPRENTICE is not
--     in the allowed-roles list, so it is rejected the same way a cross-branch MANAGER
--     is — inside require_branch_role, before any row is touched.
--
-- Two behaviors inside create_booking() only make sense for a customer typing their own
-- number into the public form, so they are now scoped to p_source = 'PUBLIC_PORTAL':
--   1. OTP verification (require_otp / p_is_phone_verified) — a staff member creating a
--      booking has already identified the customer; there is no phone to verify.
--   2. requires_approval ("confirm bookings by hand") — that setting exists so an owner
--      can review unsolicited online requests before they're final. A booking staff typed
--      in themselves does not need the owner's approval of their own action.
-- All other checks (capacity, daily/active booking limits, closures, pause) still apply
-- unconditionally — those protect the branch's real-world capacity, not just online
-- self-service, and a staff-entered booking can overbook a slot exactly like an online
-- one can.
--
-- HOW TO RUN: whole file, one execution. Idempotent (CREATE OR REPLACE + grant changes).
-- ====================================================================================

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
    -- 🆕 Authorization gate. Raises on denial (service role passes through unchanged;
    -- OWNER/MANAGER/STAFF of this branch pass; APPRENTICE and everyone else are rejected
    -- here, before touching any table). Same helper as create_branch_closure /
    -- set_bookings_pause (migration 002d) — one authorization pattern, not two.
    PERFORM public.require_branch_role(p_branch_id, ARRAY['OWNER','MANAGER','STAFF']);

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

    IF v_settings.bookings_paused_until IS NOT NULL
       AND v_settings.bookings_paused_until > NOW() THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'BOOKINGS_PAUSED',
            COALESCE(v_settings.pause_reason, 'Online bookings are paused right now.');
        RETURN;
    END IF;

    IF public.is_branch_closed_on(p_branch_id, p_date) THEN
        RETURN QUERY SELECT NULL::uuid, NULL::text, FALSE, 'BRANCH_CLOSED',
            'The salon is closed on that date.';
        RETURN;
    END IF;

    -- 🆕 OTP only makes sense for a customer verifying their own number on the public
    -- form. A staff member is not "the customer typing in a phone number" — scope the
    -- check to that one source instead of every caller.
    IF p_source = 'PUBLIC_PORTAL' AND v_settings.require_otp AND NOT p_is_phone_verified THEN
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

    -- 🆕 requires_approval exists so an owner can review an unsolicited ONLINE request
    -- before it's final. It never applies when staff typed the booking in themselves —
    -- that would mean asking the owner to approve their own staff's action.
    IF p_source = 'PUBLIC_PORTAL' AND COALESCE(v_settings.requires_approval, FALSE) THEN
        RETURN QUERY SELECT v_new_id, v_new_ref, TRUE, 'NEEDS_APPROVAL',
            'Your request has been sent. The salon will confirm shortly.';
        RETURN;
    END IF;

    RETURN QUERY SELECT v_new_id, v_new_ref, TRUE, NULL::text, NULL::text;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;


-- ====================================================================================
-- GRANTS
-- ====================================================================================
-- Same signature as 003_availability_v2's create_booking, so this REVOKE/GRANT pair
-- fully supersedes 002d/003's (which had denied `authenticated` outright).
REVOKE ALL ON FUNCTION public.create_booking(UUID, DATE, TIME, TEXT, TEXT, JSONB, TEXT, booking_source, BOOLEAN)
    FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_booking(UUID, DATE, TIME, TEXT, TEXT, JSONB, TEXT, booking_source, BOOLEAN)
    TO authenticated;
-- anon still holds nothing: the public portal calls this with the service role (a
-- trusted server context with no JWT at all), exactly as migration 002d intended.


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1) 🔒 Cross-branch/role denial still works — run as an authenticated STAFF/MANAGER
--    user (not the SQL editor, which is superuser and bypasses everything):
--      select create_booking('<a-branch-in-ANOTHER-org>', current_date, '10:00',
--        '9999999999', 'Test', '[]'::jsonb, null, 'STAFF_MANUAL', false);
--    EXPECTED: ERROR "not authorized: branch belongs to a different organization"
--
--    select create_booking('<own-branch-id>', current_date, '10:00',
--      '9999999999', 'Test', '[]'::jsonb, null, 'STAFF_MANUAL', false);
--    EXPECTED: succeeds (assuming a real open slot), no OTP/approval checks applied.
--
-- 2) APPRENTICE is rejected — run as an authenticated APPRENTICE user:
--    EXPECTED: ERROR "not authorized: role APPRENTICE may not perform this action"
--
-- 3) Public portal path unaffected — the Next.js server calls this with the service
--    role, which require_branch_role still detects (no JWT claims) and lets through
--    exactly as before. No customer-facing behavior changes.
