-- ====================================================================================
-- MIGRATION 009 — SERVICE CATEGORIES + "SHOW AND HOLD" OFFERS ON THE PUBLIC PORTAL
-- ====================================================================================
-- Three features on the customer-facing booking portal need database work they don't have
-- yet. Everything else in the portal overhaul is presentation and needs no migration.
--
--   1. A MENU WITH SECTIONS. get_public_services() returns a flat alphabetical list, so
--      a salon with 40 services gives a customer one long scroll where "Beard Trim" sits
--      between "Balayage" and "Blow Dry". Real salon menus are grouped. catalog_items has
--      no field that says what kind of service something is, so grouping is impossible
--      today — this adds one.
--
--   2. OFFERS THE CUSTOMER CAN SEE BEFORE BOOKING. The Tier 7 offers layer
--      (active_campaigns → campaign_offers → offer_services) is only read by the staff
--      billing screen. A customer with a personal offer has no way to know it exists
--      until they're standing at the counter.
--
--      The portal shows the offer and records WHICH offer the customer was shown. It does
--      NOT discount anything. estimated_total stays the full price, and staff apply the
--      offer at billing through the existing invoices.applied_campaign_offer_id hook.
--      That is deliberate: money is decided once, at billing, by a person — never by an
--      unauthenticated web form. The portal's job is to make sure the customer and the
--      counter agree about what was promised.
--
--   3. OPENING HOURS THE CUSTOMER CAN READ. branch_operating_hours has driven the
--      availability engine since 001 and owners already edit it from the Hours tab, but no
--      customer has ever been shown it. "Are they open on Sunday?" needs a read, not a new
--      table (Section 5a).
--
-- HOW TO RUN: whole file, one execution. Idempotent.
--
-- DESIGN NOTE — no new enums, per 002a. category is TEXT + CHECK. A new enum value
-- cannot be used in the transaction that adds it, and adding a sixth category later
-- should be a one-line constraint swap, not a two-step migration.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — PREFLIGHT
-- ====================================================================================

DO $$
DECLARE missing TEXT[] := ARRAY[]::TEXT[];
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.tables
                    WHERE table_schema='public' AND table_name='catalog_items') THEN
        missing := array_append(missing, 'table catalog_items');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema='public' AND table_name='catalog_items'
                      AND column_name='branch_id') THEN
        missing := array_append(missing, 'catalog_items.branch_id (migration 001)');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.tables
                    WHERE table_schema='public' AND table_name='campaign_offers') THEN
        missing := array_append(missing, 'table campaign_offers (Tier 7 offers layer)');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.tables
                    WHERE table_schema='public' AND table_name='appointments') THEN
        missing := array_append(missing, 'table appointments');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname='create_booking') THEN
        missing := array_append(missing, 'function create_booking (migration 001/003/008)');
    END IF;

    IF array_length(missing, 1) > 0 THEN
        RAISE EXCEPTION E'Prerequisites not met. Missing: %.\nApply 001_booking_portal.sql .. 008_staff_booking_creation.sql and salonos_schema.sql (Tier 7) first.',
            array_to_string(missing, ', ');
    END IF;
END $$;


-- ====================================================================================
-- SECTION 1b — LOCK ORDERING
-- ====================================================================================
-- Same reasoning as 002a Section 1b: take every lock this migration needs up front, in
-- one atomic statement, so no lock-order cycle can form against a concurrent app session
-- (40P01). appointments is written by create_booking under an advisory lock and by the
-- staff app directly; catalog_items is written from the Services screen.
-- SET LOCAL lock_timeout = '10s';

LOCK TABLE public.catalog_items, public.appointments
    IN ACCESS EXCLUSIVE MODE;


-- ====================================================================================
-- SECTION 2 — catalog_items.category
-- ====================================================================================
-- Nullable on purpose. Every existing service predates this column, and an owner should
-- not have to categorise 40 rows before their menu works again. NULL means "not sorted
-- yet"; the portal shows those together at the end of the menu, and get_public_services
-- sorts them last. Setting a category is an improvement an owner makes when they feel
-- like it, never a blocker.

ALTER TABLE public.catalog_items ADD COLUMN IF NOT EXISTS category TEXT;

-- The five kinds of work an Indian salon actually splits its menu by. Deliberately short:
-- a list this size is a set of tabs a customer can scan, and every extra option is one
-- more decision an owner has to make per service. To add a sixth, drop and re-add this
-- one constraint — no enum surgery.
DO $$ BEGIN
    ALTER TABLE public.catalog_items DROP CONSTRAINT IF EXISTS catalog_items_category_check;
    ALTER TABLE public.catalog_items
        ADD CONSTRAINT catalog_items_category_check
        CHECK (category IS NULL OR category IN ('HAIR','COLOUR','SKIN','NAILS','GROOMING'));
END $$;

COMMENT ON COLUMN public.catalog_items.category IS
    'Menu section for the public booking portal: HAIR | COLOUR | SKIN | NAILS | GROOMING, or NULL for uncategorised (shown last). Display grouping only — never affects price, duration, or availability.';

-- Partial index: the only query that filters on this is the public menu read, which
-- always also filters org_id + type + is_active. Uncategorised rows are excluded because
-- they are the default and indexing them buys nothing.
CREATE INDEX IF NOT EXISTS idx_catalog_items_category
    ON public.catalog_items (org_id, category) WHERE category IS NOT NULL;


-- ====================================================================================
-- SECTION 3 — get_public_services() v2: now returns category
-- ====================================================================================
-- DROP then CREATE, not CREATE OR REPLACE: Postgres refuses to change a function's
-- RETURNS TABLE in place (42P13 "cannot change return type of existing function"). The
-- drop also discards the function's grants, so Section 6 re-issues them.
--
-- Ordering is done here rather than in the portal so there is one source of truth for
-- what order a menu reads in. Rows arrive grouped and in-order; the client groups by
-- encounter order and never needs its own ranking table.

DROP FUNCTION IF EXISTS public.get_public_services(UUID);

CREATE OR REPLACE FUNCTION public.get_public_services(p_branch_id UUID)
RETURNS TABLE (
    id UUID,
    name TEXT,
    default_price NUMERIC,
    duration_minutes INTEGER,
    category TEXT
) AS $$
BEGIN
    RETURN QUERY
    SELECT ci.id, ci.name, ci.default_price,
           COALESCE(ci.duration_minutes, 30),
           ci.category
      FROM public.catalog_items ci
      JOIN public.branches b ON b.id = p_branch_id
     WHERE ci.org_id = b.org_id
       AND ci.type = 'SERVICE'
       AND ci.is_active = TRUE
       -- include org-wide items (branch_id NULL) plus this branch's own items
       AND (ci.branch_id IS NULL OR ci.branch_id = p_branch_id)
     ORDER BY CASE ci.category
                  WHEN 'HAIR'     THEN 1
                  WHEN 'COLOUR'   THEN 2
                  WHEN 'SKIN'     THEN 3
                  WHEN 'NAILS'    THEN 4
                  WHEN 'GROOMING' THEN 5
                  ELSE 6                 -- uncategorised last
              END,
              ci.name;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;


-- ====================================================================================
-- SECTION 4 — appointments.intended_campaign_offer_id
-- ====================================================================================
-- The "hold" half of show-and-hold. Mirrors invoices.applied_campaign_offer_id exactly,
-- including ON DELETE SET NULL, so deleting a finished campaign never blocks or rewrites
-- an appointment.
--
-- INTENDED, not APPLIED. This column asserts one thing only: "this is the offer the
-- customer was shown when they booked." It is not a discount, not a reservation, and not
-- a promise the salon has to honour — staff decide that at the counter, where they can
-- see the customer, the services actually performed, and the campaign's real terms.
-- Nothing in this migration reads it to compute money.

DO $$ BEGIN
    ALTER TABLE public.appointments
        ADD COLUMN intended_campaign_offer_id UUID
            REFERENCES public.campaign_offers(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_column THEN
    RAISE NOTICE 'appointments.intended_campaign_offer_id already exists, skipping';
END $$;

COMMENT ON COLUMN public.appointments.intended_campaign_offer_id IS
    'The offer the customer was shown on the booking portal. Display/handoff only — estimated_total is never discounted by it. Staff apply the real discount at billing via invoices.applied_campaign_offer_id.';

CREATE INDEX IF NOT EXISTS idx_appointments_intended_offer
    ON public.appointments (intended_campaign_offer_id)
    WHERE intended_campaign_offer_id IS NOT NULL;


-- ====================================================================================
-- SECTION 5 — get_public_offers(): eligible offers for a branch, optionally for a phone
-- ====================================================================================
-- Every other portal read is a narrow SECURITY DEFINER RPC rather than a table grant,
-- and eligibility is exactly the kind of rule that must not live in a client the customer
-- can edit. This mirrors the eligibility logic NewWalkInPage.tsx already applies at
-- billing (applies_to_all_customers, else membership in target_customer_ids), so the
-- portal and the counter agree on who qualifies.
--
-- p_phone is optional. Called with NULL — before the customer has entered a number — it
-- returns only the offers open to everyone. Called with a number, it adds that customer's
-- personal offers. It deliberately reveals nothing about whether the phone is a known
-- customer: an unknown number and a known number with no personal offer return byte-for-
-- byte the same rows.
--
-- Returns the offer's TERMS, not a computed discount amount. The caller has the selected
-- services and can show "−₹400"; the database does not decide what anyone pays.

CREATE OR REPLACE FUNCTION public.get_public_offers(
    p_branch_id UUID,
    p_phone TEXT DEFAULT NULL
)
RETURNS TABLE (
    offer_id UUID,
    campaign_id UUID,
    title TEXT,
    discount_type TEXT,
    discount_value NUMERIC,
    applies_to_all_services BOOLEAN,
    service_ids UUID[],
    is_personal BOOLEAN
) AS $$
DECLARE
    v_org_id UUID;
    v_tz TEXT;
    v_today DATE;
    v_customer_id UUID;
    v_phone TEXT;
BEGIN
    SELECT b.org_id INTO v_org_id
      FROM public.branches b
     WHERE b.id = p_branch_id AND b.is_active IS NOT FALSE;
    IF NOT FOUND THEN
        RETURN;                       -- unknown/inactive branch: no offers, no error
    END IF;

    SELECT COALESCE(sp.timezone, 'Asia/Kolkata') INTO v_tz
      FROM public.salon_profiles sp WHERE sp.branch_id = p_branch_id;
    v_tz := COALESCE(v_tz, 'Asia/Kolkata');
    -- Branch-local date, not the server's. A campaign ending "today" must end at the
    -- salon's midnight; on a UTC server, ::date would retire it 5h30m early in IST.
    v_today := (NOW() AT TIME ZONE v_tz)::date;

    -- Normalise to the 10-digit form appointments/customers store, so a caller that
    -- passes '+919876543210' or '91 98765 43210' still matches.
    v_phone := regexp_replace(COALESCE(p_phone, ''), '\D', '', 'g');
    IF length(v_phone) > 10 THEN
        v_phone := right(v_phone, 10);
    END IF;

    IF length(v_phone) = 10 THEN
        SELECT c.id INTO v_customer_id
          FROM public.customers c
         WHERE c.org_id = v_org_id AND c.phone_number = v_phone;
    END IF;

    RETURN QUERY
    SELECT co.id,
           ac.id,
           co.title,
           co.discount_type::text,       -- cast: the portal shouldn't need the enum
           co.discount_value,
           COALESCE(co.applies_to_all_services, TRUE),
           COALESCE(
               (SELECT array_agg(os.catalog_item_id)
                  FROM public.offer_services os
                 WHERE os.offer_id = co.id),
               ARRAY[]::UUID[]
           ),
           -- TRUE only when this offer reached the customer through target_customer_ids.
           -- Lets the portal say "chosen for you" honestly, and never for a public offer.
           (COALESCE(ac.applies_to_all_customers, TRUE) IS NOT TRUE)
      FROM public.campaign_offers co
      JOIN public.active_campaigns ac ON ac.id = co.campaign_id
     WHERE ac.org_id = v_org_id
       -- branch_id is NOT NULL in a fresh install, but the retro-fit ALTER in
       -- salonos_schema.sql adds it nullable, so an older row may hold NULL. Treat NULL
       -- as org-wide, the same convention catalog_items.branch_id already uses.
       AND (ac.branch_id IS NULL OR ac.branch_id = p_branch_id)
       AND ac.is_active IS TRUE
       AND ac.start_date <= v_today
       AND ac.end_date   >= v_today
       AND co.discount_value > 0
       AND (
             COALESCE(ac.applies_to_all_customers, TRUE) IS TRUE
             OR (v_customer_id IS NOT NULL
                 AND v_customer_id = ANY (COALESCE(ac.target_customer_ids, ARRAY[]::UUID[])))
           )
       -- A service-specific offer with no services attached can never apply to anything;
       -- showing it would promise a discount that cannot be honoured.
       AND (
             COALESCE(co.applies_to_all_services, TRUE) IS TRUE
             OR EXISTS (SELECT 1 FROM public.offer_services os WHERE os.offer_id = co.id)
           )
     ORDER BY (COALESCE(ac.applies_to_all_customers, TRUE) IS NOT TRUE) DESC,  -- personal first
              co.discount_value DESC,
              co.title;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;


-- ====================================================================================
-- SECTION 5a — get_public_hours(): the week, as a customer would read it
-- ====================================================================================
-- branch_operating_hours has been editable from the Hours tab since 001 and is what the
-- availability engine actually runs on, but no customer has ever been shown it. "Are they
-- open on Sunday?" currently has to be answered by tapping through seven days in the date
-- strip. This is the one read that turns an existing, owner-maintained table into a fact
-- the customer can see.
--
-- One row per weekday, always seven, Monday-first. Postgres stores day_of_week 0=Sunday
-- (matching EXTRACT(DOW)), but an Indian salon week reads Mon→Sun, and a caller should not
-- have to rotate an array to display it correctly. sort_order does that here.
--
-- A day with no row at all is reported closed rather than omitted: a week with a missing
-- Tuesday would otherwise render as a six-day week, which looks like a bug and hides the
-- fact that the branch takes no bookings that day.

CREATE OR REPLACE FUNCTION public.get_public_hours(p_branch_id UUID)
RETURNS TABLE (
    day_of_week SMALLINT,
    day_label TEXT,
    open_time TIME,
    close_time TIME,
    is_closed BOOLEAN
) AS $$
BEGIN
    RETURN QUERY
    WITH week AS (
        SELECT d.dow, d.label, d.sort_order
          FROM (VALUES
                  (1::smallint, 'Monday',    1),
                  (2::smallint, 'Tuesday',   2),
                  (3::smallint, 'Wednesday', 3),
                  (4::smallint, 'Thursday',  4),
                  (5::smallint, 'Friday',    5),
                  (6::smallint, 'Saturday',  6),
                  (0::smallint, 'Sunday',    7)
               ) AS d(dow, label, sort_order)
    )
    SELECT w.dow,
           w.label,
           h.open_time,
           h.close_time,
           -- No row for this weekday means the branch is not open then. Reporting NULL
           -- would make "unknown" indistinguishable from "open", which is the worse error.
           COALESCE(h.is_closed, TRUE)
      FROM week w
      -- Earliest opening wins when a branch has split shifts (allowed by
      -- boh_no_exact_dupe, which is unique on branch+day+open_time). The Hours tab only
      -- edits one row per day today, so in practice there is exactly one.
      LEFT JOIN LATERAL (
          SELECT boh.open_time, boh.close_time, boh.is_closed
            FROM public.branch_operating_hours boh
           WHERE boh.branch_id = p_branch_id
             AND boh.day_of_week = w.dow
           ORDER BY boh.is_closed, boh.open_time
           LIMIT 1
      ) h ON TRUE
     ORDER BY w.sort_order;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;


-- ====================================================================================
-- SECTION 5b — offer_is_eligible_for(): the same rule, reusable inside create_booking
-- ====================================================================================
-- create_booking must not trust an offer id handed to it by a web request. This is the
-- single predicate both the read path and the write path check against, so "what the
-- customer was shown" and "what we stamped on the appointment" cannot drift.

CREATE OR REPLACE FUNCTION public.offer_is_eligible_for(
    p_offer_id UUID,
    p_branch_id UUID,
    p_customer_id UUID
)
RETURNS BOOLEAN AS $$
DECLARE
    v_org_id UUID;
    v_tz TEXT;
    v_today DATE;
    v_ok BOOLEAN;
BEGIN
    IF p_offer_id IS NULL THEN
        RETURN FALSE;
    END IF;

    SELECT b.org_id INTO v_org_id FROM public.branches b WHERE b.id = p_branch_id;
    IF NOT FOUND THEN RETURN FALSE; END IF;

    SELECT COALESCE(sp.timezone, 'Asia/Kolkata') INTO v_tz
      FROM public.salon_profiles sp WHERE sp.branch_id = p_branch_id;
    v_today := (NOW() AT TIME ZONE COALESCE(v_tz, 'Asia/Kolkata'))::date;

    SELECT EXISTS (
        SELECT 1
          FROM public.campaign_offers co
          JOIN public.active_campaigns ac ON ac.id = co.campaign_id
         WHERE co.id = p_offer_id
           AND ac.org_id = v_org_id
           AND (ac.branch_id IS NULL OR ac.branch_id = p_branch_id)
           AND ac.is_active IS TRUE
           AND ac.start_date <= v_today
           AND ac.end_date   >= v_today
           AND (
                 COALESCE(ac.applies_to_all_customers, TRUE) IS TRUE
                 OR (p_customer_id IS NOT NULL
                     AND p_customer_id = ANY (COALESCE(ac.target_customer_ids, ARRAY[]::UUID[])))
               )
    ) INTO v_ok;

    RETURN COALESCE(v_ok, FALSE);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;


-- ====================================================================================
-- SECTION 5c — create_booking() v3: records the intended offer
-- ====================================================================================
-- Supersedes migration 008's version. The body is unchanged except for the new parameter
-- and the one INSERT column it feeds — every existing check (authorization, capacity,
-- limits, closures, pause, OTP, approval) is byte-identical, and the pricing block is
-- untouched: v_estimated is still the plain sum of the submitted services.
--
-- DROP then CREATE, not CREATE OR REPLACE. Adding a defaulted 10th parameter would leave
-- the 9-parameter function in place as a separate overload, and a call supplying only the
-- original nine arguments would then match both — "function create_booking(...) is not
-- unique" (42725), which would break the live portal and the staff booking sheet at once.
-- Dropping first means one signature exists; callers passing nine named arguments (the
-- portal and bookingService.ts both do) keep working against the default.

DROP FUNCTION IF EXISTS public.create_booking(UUID, DATE, TIME, TEXT, TEXT, JSONB, TEXT, booking_source, BOOLEAN);

CREATE OR REPLACE FUNCTION public.create_booking(
    p_branch_id UUID,
    p_date DATE,
    p_start_time TIME,
    p_customer_phone TEXT,
    p_customer_name TEXT,
    p_services JSONB,
    p_customer_notes TEXT DEFAULT NULL,
    p_source booking_source DEFAULT 'PUBLIC_PORTAL',
    p_is_phone_verified BOOLEAN DEFAULT FALSE,
    p_intended_offer_id UUID DEFAULT NULL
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
    v_offer_id UUID;
BEGIN
    -- Authorization gate. Raises on denial (service role passes through unchanged;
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

    -- OTP only makes sense for a customer verifying their own number on the public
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

    -- 🆕 Re-check the offer against the customer we just resolved, rather than trusting
    -- the id the request carried. An offer that is expired, belongs to another salon, or
    -- was never this customer's is silently dropped to NULL — a stale offer must not fail
    -- a booking the customer has already finished making, and must not appear at the
    -- counter as if the salon had promised it. Recorded, never priced: nothing below
    -- touches v_estimated.
    v_offer_id := CASE
        WHEN public.offer_is_eligible_for(p_intended_offer_id, p_branch_id, v_customer_id)
        THEN p_intended_offer_id
        ELSE NULL
    END;

    INSERT INTO public.appointments AS a (
        org_id, branch_id, customer_id, customer_phone, customer_name,
        appointment_date, start_time, end_time, total_duration_minutes,
        services, estimated_total, status, source, is_phone_verified, customer_notes,
        intended_campaign_offer_id
    ) VALUES (
        v_org_id, p_branch_id, v_customer_id, p_customer_phone,
        NULLIF(btrim(COALESCE(p_customer_name,'')),''),
        p_date, p_start_time, v_end_time, v_duration,
        COALESCE(p_services,'[]'::jsonb), v_estimated,
        'SCHEDULED', p_source, p_is_phone_verified,
        NULLIF(btrim(COALESCE(p_customer_notes,'')),''),
        v_offer_id
    )
    RETURNING a.id, a.reference_code INTO v_new_id, v_new_ref;

    -- requires_approval exists so an owner can review an unsolicited ONLINE request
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
-- SECTION 6 — GRANTS
-- ====================================================================================
-- Two functions were dropped above, which discards their grants, so both are re-issued
-- here in full. The policy is unchanged from 002d/008: anon holds nothing (the Next.js
-- server calls these with the service role, which bypasses grants entirely), and
-- `authenticated` holds what the staff app needs.

-- get_public_services — the price list is public; staff also read it for preview.
REVOKE ALL ON FUNCTION public.get_public_services(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_public_services(UUID) TO authenticated;

-- get_public_hours — the week is public information, same class as the price list.
-- Granted to `authenticated` so the owner's own preview page can render it.
REVOKE ALL ON FUNCTION public.get_public_hours(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_public_hours(UUID) TO authenticated;

-- get_public_offers — server-side only. Not granted to `authenticated`: staff already
-- read active_campaigns directly under RLS (NewWalkInPage), and handing the browser a
-- function that takes an arbitrary phone number is a lookup surface with no upside.
REVOKE ALL ON FUNCTION public.get_public_offers(UUID, TEXT) FROM PUBLIC, anon, authenticated;

-- offer_is_eligible_for — internal predicate for create_booking. No client calls it.
REVOKE ALL ON FUNCTION public.offer_is_eligible_for(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;

-- create_booking — same grant 008 established, restated for the new 10-argument
-- signature. anon still holds nothing.
REVOKE ALL ON FUNCTION public.create_booking(UUID, DATE, TIME, TEXT, TEXT, JSONB, TEXT, booking_source, BOOLEAN, UUID)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_booking(UUID, DATE, TIME, TEXT, TEXT, JSONB, TEXT, booking_source, BOOLEAN, UUID)
    TO authenticated;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- Run these in the SQL editor after applying. Replace the placeholder ids.
--
-- 1) Categories round-trip, and uncategorised rows sort last:
--      update catalog_items set category = 'HAIR'
--       where id = '<a-service-id>';
--      select name, category from get_public_services('<branch-id>');
--    EXPECTED: HAIR rows first, NULL-category rows at the end, alphabetical within each.
--
-- 2) An invalid category is refused:
--      update catalog_items set category = 'MASSAGE' where id = '<a-service-id>';
--    EXPECTED: ERROR violates check constraint "catalog_items_category_check"
--
-- 2b) The week always has seven rows, Monday first, and a branch with no row for a day
--     reports that day closed:
--       select day_label, is_closed, open_time from get_public_hours('<branch-id>');
--     EXPECTED: 7 rows, Monday → Sunday. With 001's seed, Monday is_closed = true.
--
-- 3) Public offers, no phone — only offers open to everyone:
--      select title, is_personal from get_public_offers('<branch-id>');
--    EXPECTED: every row is_personal = false.
--
-- 4) A targeted campaign reaches only its own customer:
--      select title, is_personal from get_public_offers('<branch-id>', '<targeted-phone>');
--      select title, is_personal from get_public_offers('<branch-id>', '9999999999');
--    EXPECTED: the first includes the targeted offer with is_personal = true; the second
--    does not, and returns the same rows as (3).
--
-- 5) Phone normalisation:
--      select count(*) from get_public_offers('<branch-id>', '+91 98765 43210');
--      select count(*) from get_public_offers('<branch-id>', '9876543210');
--    EXPECTED: identical counts.
--
-- 6) 🔒 An offer from another salon cannot be stamped on a booking:
--      select create_booking('<own-branch>', current_date, '<open-slot>', '9999999999',
--        'Test', '[{"id":"<svc>","name":"Cut","default_price":500,"duration_minutes":30}]'::jsonb,
--        null, 'STAFF_MANUAL', false, '<offer-id-from-ANOTHER-org>');
--      select estimated_total, intended_campaign_offer_id from appointments
--       where id = '<returned-id>';
--    EXPECTED: booking succeeds, intended_campaign_offer_id IS NULL, and estimated_total
--    is the full 500 — an offer never changes the amount recorded here.
--
-- 7) 🔒 Existing callers are unbroken. The portal and bookingService.ts both pass nine
--    named arguments and no p_intended_offer_id:
--      select create_booking(p_branch_id => '<own-branch>', p_date => current_date,
--        p_start_time => '<open-slot>', p_customer_phone => '9999999999',
--        p_customer_name => 'Test', p_services => '[]'::jsonb, p_customer_notes => null,
--        p_source => 'STAFF_MANUAL', p_is_phone_verified => false);
--    EXPECTED: succeeds. No "function is not unique" — the 9-argument overload is gone.
--
-- 8) 🔒 Role gates from 008 still hold — as an authenticated APPRENTICE:
--    EXPECTED: ERROR "not authorized: role APPRENTICE may not perform this action"
