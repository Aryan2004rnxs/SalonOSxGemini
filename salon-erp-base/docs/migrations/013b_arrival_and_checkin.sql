-- ====================================================================================
-- MIGRATION 013b — CHECK-IN: THE BOOKING → BILLING BRIDGE
-- ====================================================================================
-- ⚠️  RUN 013a_arrived_enum.sql FIRST, AS A SEPARATE EXECUTION. This file uses the
--     'ARRIVED' enum label, and Postgres refuses to use a new label in the transaction
--     that added it. The guard at the top of Section 0 fails fast if 013a hasn't committed.
--
-- ------------------------------------------------------------------------------------
-- WHAT WAS BROKEN: TWO SYSTEMS, ONE VISIT
-- ------------------------------------------------------------------------------------
-- appointments.invoice_id was added in migration 001 and indexed at line 732. NOTHING in
-- this repository has ever written it. NewWalkInPage.tsx — 3,300 lines, the entire billing
-- surface — does not contain the word "appointment".
--
-- So a customer books online for 2pm, arrives, and staff run /walk-in from scratch: re-type
-- the phone, re-pick the services the customer already chose, generate a draft, bill. One
-- visit becomes two unlinked records. The appointment stays SCHEDULED forever, and
-- appointments.intended_campaign_offer_id — the whole "show and hold" promise migration 009
-- exists to keep — sits on a row the billing screen never opens. The customer was promised a
-- discount the till knows nothing about.
--
-- This migration makes resolving the booking and serving the customer THE SAME ACTION, so
-- the record is a by-product of the work rather than admin nobody does.
--
-- ------------------------------------------------------------------------------------
-- WHY 'ARRIVED' IS A REAL STATUS AND 'OVERDUE' WAS NOT
-- ------------------------------------------------------------------------------------
-- Migration 012 argued that urgency must be derived, never stored. That still holds, and
-- ARRIVED does not contradict it:
--
--   OVERDUE is a function of the clock. Nobody decides it; it becomes true on its own.
--           Storing it means writing a row for an event that never happened.
--   ARRIVED is a fact a human observed. Someone looked at a person and said "they're here."
--           The clock cannot derive it, and no amount of waiting reveals it.
--
-- A stored status is correct exactly when it records a decision. That is the line.
--
-- ------------------------------------------------------------------------------------
-- WHAT THIS DELIBERATELY DOES NOT DO
-- ------------------------------------------------------------------------------------
-- No auto-resolution. Nothing here, and nothing scheduled, ever moves a booking to NO_SHOW
-- or COMPLETED on its own.
--
-- The temptation is real — a nightly "mark anything older than 3 hours as NO_SHOW" would
-- tidy the list. It would also be a lie. An unresolved booking is HONESTLY UNKNOWN; an
-- auto-set NO_SHOW is CONFIDENTLY WRONG, and the wrong case is the expensive one: the
-- customer came, staff billed them through the walk-in flow, and the appointment now says
-- they never showed — a corrupted ledger for a customer who paid. No-show rate is a
-- statistic an owner will use to charge deposits and chase repeat offenders, so it has to be
-- something a human asserted.
--
-- Untidiness a person can clear in one tap beats tidiness built on a guess.
--
-- HOW TO RUN: whole file, one execution, AFTER 013a. Idempotent.
-- ====================================================================================


-- ====================================================================================
-- SECTION 0 — PRECONDITION
-- ====================================================================================

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
         WHERE t.typname = 'appointment_status' AND e.enumlabel = 'ARRIVED'
    ) THEN
        RAISE EXCEPTION
            'appointment_status.ARRIVED does not exist. Run 013a_arrived_enum.sql first, as '
            'a SEPARATE execution, then re-run this file.';
    END IF;
END $$;


-- ====================================================================================
-- SECTION 1 — WHAT "LIVE" MEANS
-- ====================================================================================
-- ARRIVED is a live booking: the customer is in the chair. Every place that treats SCHEDULED
-- as "occupies a slot" must treat ARRIVED the same, or checking someone in would free their
-- chair and let the portal double-book on top of them.

CREATE OR REPLACE FUNCTION public.appointment_occupies_slot(p_status appointment_status)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
AS $$
    -- COMPLETED counts because the chair was genuinely used for that period; excluding it
    -- would let a same-day rebooking overlap a service that already happened.
    SELECT p_status IN ('SCHEDULED', 'ARRIVED', 'COMPLETED')
$$;

COMMENT ON FUNCTION public.appointment_occupies_slot(appointment_status) IS
    'True when a booking consumes branch capacity — the single definition of "live". ARRIVED '
    'must be included or checking a customer in would release their chair.';


-- ====================================================================================
-- SECTION 2 — URGENCY UNDERSTANDS IN-SERVICE
-- ====================================================================================
-- An ARRIVED booking needs nothing from staff, so it must leave the attention queue — but it
-- is not RESOLVED either, because the visit hasn't finished. Its own level.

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
    v_tz      TEXT := COALESCE(NULLIF(p_timezone, ''), 'Asia/Kolkata');
    v_grace   INTEGER := GREATEST(COALESCE(p_grace_minutes, 15), 0);
    v_now     TIMESTAMP;
    v_start   TIMESTAMP;
    v_minutes NUMERIC;
BEGIN
    IF p_status = 'ARRIVED' THEN
        RETURN 'IN_SERVICE';
    END IF;

    IF p_status IS DISTINCT FROM 'SCHEDULED' THEN
        RETURN 'RESOLVED';
    END IF;

    v_now     := NOW() AT TIME ZONE v_tz;
    v_start   := (p_date + p_start_time);
    v_minutes := EXTRACT(EPOCH FROM (v_start - v_now)) / 60.0;

    IF v_minutes < -v_grace THEN RETURN 'OVERDUE';  END IF;
    IF v_minutes <= 10      THEN RETURN 'STARTING'; END IF;
    IF v_minutes <= 60      THEN RETURN 'DUE_SOON'; END IF;
    RETURN 'UPCOMING';
END;
$$;

CREATE OR REPLACE FUNCTION public.appointment_urgency_rank(p_urgency TEXT)
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT CASE p_urgency
        WHEN 'OVERDUE'    THEN 0
        WHEN 'STARTING'   THEN 1
        WHEN 'DUE_SOON'   THEN 2
        WHEN 'IN_SERVICE' THEN 3   -- visible, below anything still needing a decision
        WHEN 'UPCOMING'   THEN 4
        ELSE 5
    END
$$;


-- ====================================================================================
-- SECTION 3 — PATCH THE CAPACITY FILTERS
-- ====================================================================================
-- get_branch_availability() and create_booking() are large bodies defined across migrations
-- 003/008/009. Re-pasting them to change one IN-list is exactly how those definitions drift
-- apart. Instead their source is read from the catalogue, the status predicate is replaced
-- textually, and the result re-executed — so every other line stays byte-identical to what is
-- actually deployed, whichever migration last defined it.

DO $$
DECLARE
    v_fn      RECORD;
    v_src     TEXT;
    v_new     TEXT;
    v_patched INT := 0;
BEGIN
    FOR v_fn IN
        SELECT p.oid, p.proname, pg_get_functiondef(p.oid) AS def
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname IN ('get_branch_availability', 'create_booking')
    LOOP
        v_src := v_fn.def;
        IF position('ARRIVED' in v_src) > 0 THEN
            CONTINUE;   -- already patched by a previous run
        END IF;

        -- Both spellings occur across 003/008/009 (with and without the table alias).
        v_new := replace(v_src,
            'a.status IN (''SCHEDULED'', ''COMPLETED'')',
            'a.status IN (''SCHEDULED'', ''ARRIVED'', ''COMPLETED'')');
        v_new := replace(v_new,
            'status IN (''SCHEDULED'', ''COMPLETED'')',
            'status IN (''SCHEDULED'', ''ARRIVED'', ''COMPLETED'')');

        IF v_new IS DISTINCT FROM v_src THEN
            EXECUTE v_new;
            v_patched := v_patched + 1;
            RAISE NOTICE 'Patched %() to count ARRIVED against capacity', v_fn.proname;
        END IF;
    END LOOP;

    RAISE NOTICE 'Capacity filter patch touched % function(s).', v_patched;
END $$;


-- ====================================================================================
-- SECTION 4 — check_in_appointment(): the bridge
-- ====================================================================================
-- One transaction doing what staff currently do by hand across two screens:
--   1. record that the customer is here (answering "did they come?"),
--   2. open a DRAFT invoice seeded from the services they already chose online,
--   3. carry the held offer to the till so the portal's promise is honoured automatically,
--   4. link the two records through the invoice_id column that has been dead since 001.
--
-- Returns the draft id so the client can go straight to /walk-in?draftId=…, reusing the
-- resume path NewWalkInPage already implements.

CREATE OR REPLACE FUNCTION public.check_in_appointment(p_appointment_id UUID)
RETURNS TABLE (
    out_success BOOLEAN,
    out_invoice_id UUID,
    out_error_code TEXT,
    out_error_message TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_appt        RECORD;
    v_invoice_id  UUID;
    v_customer_id UUID;
    v_subtotal    NUMERIC(10,2) := 0;
    v_svc         JSONB;
    v_actor       UUID := auth.uid();
    v_creator     UUID;
BEGIN
    SELECT * INTO v_appt FROM public.appointments WHERE id = p_appointment_id;
    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, NULL::uuid, 'NOT_FOUND', 'That booking no longer exists.';
        RETURN;
    END IF;

    -- Whoever is on the floor can check a customer in — the same set migration 011 allows to
    -- resolve a booking.
    PERFORM public.require_branch_role(v_appt.branch_id, ARRAY['OWNER','MANAGER','STAFF']);

    -- Serialise per appointment. Two staff members tapping "They're here" on the same booking
    -- at once would otherwise both pass the status check below and create two drafts for one
    -- customer — the second billed empty, or the first abandoned holding real line items.
    PERFORM pg_advisory_xact_lock(hashtext('checkin:' || p_appointment_id::text));

    -- Re-read under the lock: the row may have changed while we waited for it.
    SELECT * INTO v_appt FROM public.appointments WHERE id = p_appointment_id;

    -- Already checked in — hand back the existing draft instead of making another. This is
    -- what makes a double-tap on a slow connection harmless.
    IF v_appt.status = 'ARRIVED' AND v_appt.invoice_id IS NOT NULL THEN
        RETURN QUERY SELECT TRUE, v_appt.invoice_id, NULL::text, NULL::text;
        RETURN;
    END IF;

    IF v_appt.status <> 'SCHEDULED' THEN
        RETURN QUERY SELECT FALSE, NULL::uuid, 'NOT_SCHEDULED',
            format('This booking is already marked %s.', lower(v_appt.status::text));
        RETURN;
    END IF;

    -- A booking always has a phone but may lack a customers row. Resolve or create one so the
    -- invoice can reference it.
    v_customer_id := v_appt.customer_id;
    IF v_customer_id IS NULL THEN
        INSERT INTO public.customers AS c (org_id, branch_id, phone_number, full_name)
        VALUES (v_appt.org_id, v_appt.branch_id, v_appt.customer_phone,
                NULLIF(btrim(COALESCE(v_appt.customer_name, '')), ''))
        ON CONFLICT (org_id, phone_number) DO UPDATE
            SET full_name = COALESCE(c.full_name, EXCLUDED.full_name)
        RETURNING c.id INTO v_customer_id;
    END IF;

    -- Price from the services on the booking. estimated_total is deliberately NOT trusted as
    -- the subtotal: it was computed when the booking was made and the price list may have
    -- changed since. Line items are what get billed, so line items are what is summed.
    SELECT COALESCE(SUM(COALESCE((s->>'default_price')::numeric, 0)), 0)
      INTO v_subtotal
      FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(v_appt.services) = 'array' THEN v_appt.services ELSE '[]'::jsonb END
      ) s;

    -- invoices.created_by_user_id is NOT NULL. auth.uid() covers every staff call; the
    -- fallbacks keep a service-role call (or a booking with no assigned staff) from failing
    -- the insert on a technicality.
    v_creator := COALESCE(v_actor, v_appt.staff_user_id, v_appt.cancelled_by);
    IF v_creator IS NULL THEN
        SELECT m.user_id INTO v_creator
          FROM public.memberships m
         WHERE m.org_id = v_appt.org_id AND m.role = 'OWNER' AND m.is_active IS NOT FALSE
         LIMIT 1;
    END IF;

    IF v_creator IS NULL THEN
        RETURN QUERY SELECT FALSE, NULL::uuid, 'NO_ACTOR',
            'Could not determine who is checking this customer in.';
        RETURN;
    END IF;

    v_invoice_id := gen_random_uuid();

    INSERT INTO public.invoices (
        id, org_id, branch_id, customer_id,
        subtotal_amount, discount_amount, total_amount,
        status, created_by_user_id, applied_campaign_offer_id
    ) VALUES (
        v_invoice_id, v_appt.org_id, v_appt.branch_id, v_customer_id,
        v_subtotal, 0, v_subtotal,
        'DRAFT', v_creator,
        -- The point of show-and-hold: the offer the portal promised reaches the till
        -- automatically instead of depending on someone reading a note on a sheet.
        v_appt.intended_campaign_offer_id
    );

    -- Seed the line items so staff confirm a pre-filled bill instead of rebuilding it.
    FOR v_svc IN
        SELECT s FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(v_appt.services) = 'array' THEN v_appt.services ELSE '[]'::jsonb END
        ) s
    LOOP
        INSERT INTO public.invoice_line_items (
            invoice_id, catalog_item_id, item_name, staff_user_id, quantity, unit_price
        ) VALUES (
            v_invoice_id,
            -- Resolved against the catalogue rather than inserted blind: a since-deleted
            -- service id would violate the FK and abort the entire check-in. NULL here still
            -- bills correctly, because item_name and unit_price are snapshots by design.
            (SELECT ci.id FROM public.catalog_items ci
              WHERE ci.id = NULLIF(v_svc->>'id', '')::uuid
                AND ci.org_id = v_appt.org_id),
            COALESCE(NULLIF(v_svc->>'name', ''), 'Service'),
            COALESCE(v_appt.staff_user_id, v_actor),
            1,
            COALESCE((v_svc->>'default_price')::numeric, 0)
        );
    END LOOP;

    -- Both facts in one statement: they are here, and this is their bill.
    UPDATE public.appointments
       SET status     = 'ARRIVED',
           arrived_at = NOW(),
           invoice_id = v_invoice_id
     WHERE id = p_appointment_id;

    RETURN QUERY SELECT TRUE, v_invoice_id, NULL::text, NULL::text;
END;
$$;

COMMENT ON FUNCTION public.check_in_appointment(UUID) IS
    'Mark a customer arrived and open a DRAFT invoice seeded from their booked services and '
    'held offer, linked via appointments.invoice_id. Idempotent under an advisory lock. '
    'See migration 013.';

REVOKE ALL ON FUNCTION public.check_in_appointment(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.check_in_appointment(UUID) TO authenticated;


-- ====================================================================================
-- SECTION 5 — COMPLETING THE BILL COMPLETES THE BOOKING
-- ====================================================================================
-- The other half of the bridge. Without it staff would check a customer in, bill them, and
-- STILL have to mark the appointment completed — the manual step this migration exists to
-- remove, and precisely the one they would forget.
--
-- Driven by the invoice leaving DRAFT, because that is the moment money changed hands. A
-- trigger rather than client code, so it holds for every billing path including any added
-- later.

CREATE OR REPLACE FUNCTION public.complete_appointment_on_invoice()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER          -- must bypass the caller's RLS: a STAFF user closing a bill has to
                          -- be able to complete the linked booking even where their own
                          -- UPDATE policy wouldn't reach it.
SET search_path = public, pg_temp
AS $$
BEGIN
    IF OLD.status = 'DRAFT' AND NEW.status <> 'DRAFT' THEN
        UPDATE public.appointments
           SET status = CASE
                            -- A voided or refunded bill is not a completed service. Leave the
                            -- booking live so staff decide what actually happened, rather than
                            -- recording a visit that was reversed.
                            WHEN NEW.status = 'COMPLETED' THEN 'COMPLETED'::appointment_status
                            ELSE status
                        END,
               completed_at = CASE
                                  WHEN NEW.status = 'COMPLETED'
                                  THEN COALESCE(completed_at, NOW())
                                  ELSE completed_at
                              END
         WHERE invoice_id = NEW.id
           -- Only from a live state. A booking cancelled while the bill sat open must stay
           -- cancelled — someone decided that, and the row records decisions.
           AND status IN ('SCHEDULED', 'ARRIVED');
    END IF;

    RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.complete_appointment_on_invoice() IS
    'Closing a linked invoice completes its appointment, so staff never mark the same visit '
    'finished twice. Void/refund deliberately leaves the booking live. See migration 013.';

DROP TRIGGER IF EXISTS trg_complete_appointment_on_invoice ON public.invoices;
CREATE TRIGGER trg_complete_appointment_on_invoice
    AFTER UPDATE OF status ON public.invoices
    FOR EACH ROW EXECUTE FUNCTION public.complete_appointment_on_invoice();


-- ====================================================================================
-- SECTION 6 — ABANDONED DRAFT VISIBILITY
-- ====================================================================================
-- The Dashboard's draft queue fetches every DRAFT invoice for the branch, no date bound and
-- no limit, under a pulsing amber dot. A mis-tapped or walked-out draft is immortal, so after
-- a few weeks the queue is mostly noise — which trains staff to ignore the one signal that
-- matters.
--
-- Deliberately a VIEW, not a cleanup job — same reasoning as the no-auto-resolve rule. A
-- draft may hold the only record of a part-finished service, and deleting it to tidy a list
-- destroys data to improve a UI. This exposes age so the client can separate today's live
-- queue from older strays; a human decides what happens to them.

CREATE OR REPLACE VIEW public.draft_invoice_queue AS
SELECT i.id,
       i.org_id,
       i.branch_id,
       i.customer_id,
       i.total_amount,
       i.created_at,
       c.full_name  AS customer_name,
       c.phone_number,
       a.id         AS appointment_id,
       a.start_time AS appointment_start_time,
       a.arrived_at,
       EXTRACT(EPOCH FROM (NOW() - i.created_at)) / 3600.0 AS age_hours
  FROM public.invoices i
  LEFT JOIN public.customers c    ON c.id = i.customer_id
  LEFT JOIN public.appointments a ON a.invoice_id = i.id
 WHERE i.status = 'DRAFT';

COMMENT ON VIEW public.draft_invoice_queue IS
    'DRAFT invoices with age and their originating appointment, so the dashboard can separate '
    'the live queue from abandoned strays without deleting either. See migration 013.';

-- security_invoker so the view applies the CALLER's RLS on invoices rather than the view
-- owner's. Without it, a view over a tenant table is a cross-tenant read.
DO $$ BEGIN
    ALTER VIEW public.draft_invoice_queue SET (security_invoker = true);
    RAISE NOTICE 'draft_invoice_queue: security_invoker enabled.';
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'Could not set security_invoker on draft_invoice_queue (needs PG15+). '
                  'Do NOT grant it more widely than authenticated, and verify tenant '
                  'isolation before relying on it.';
END $$;

REVOKE ALL ON public.draft_invoice_queue FROM PUBLIC, anon;
GRANT SELECT ON public.draft_invoice_queue TO authenticated;


-- ====================================================================================
-- SECTION 7 — THE QUEUE AND SUMMARY MUST SURFACE ARRIVED
-- ====================================================================================
-- 012's queue filtered status = 'SCHEDULED', so checking a customer in would make them vanish
-- from the list while they sit in the chair — the most visible thing in the salon becoming
-- the one thing the app can't show.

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
    invoice_id UUID,
    arrived_at TIMESTAMPTZ,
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
           AND a.status IN ('SCHEDULED', 'ARRIVED')
           AND a.appointment_date
               BETWEEN (v_today - GREATEST(COALESCE(p_include_overdue_days, 3), 0))
                   AND (v_today + GREATEST(COALESCE(p_horizon_days, 14), 0))
    )
    SELECT l.id, l.customer_id, l.customer_name::text, l.customer_phone::text,
           l.appointment_date, l.start_time, l.end_time, l.total_duration_minutes,
           l.status, l.services, l.estimated_total, l.customer_notes,
           l.reference_code, l.source, l.intended_campaign_offer_id, l.reminder_sent_at,
           l.invoice_id, l.arrived_at,
           l.u, public.appointment_urgency_rank(l.u), l.mins
      FROM live l
     ORDER BY public.appointment_urgency_rank(l.u), l.appointment_date, l.start_time
     LIMIT GREATEST(COALESCE(p_limit, 200), 1);
END;
$$;

REVOKE ALL ON FUNCTION public.get_branch_appointment_queue(UUID, INTEGER, INTEGER, INTEGER)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_branch_appointment_queue(UUID, INTEGER, INTEGER, INTEGER)
    TO authenticated;

-- Day counts gain an arrived column, for the same reason.
DROP FUNCTION IF EXISTS public.get_branch_upcoming_summary(UUID, INTEGER);

CREATE OR REPLACE FUNCTION public.get_branch_upcoming_summary(
    p_branch_id UUID,
    p_horizon_days INTEGER DEFAULT 14
)
RETURNS TABLE (
    day DATE,
    scheduled_count INTEGER,
    arrived_count INTEGER,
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
    -- generate_series, not a plain GROUP BY: a day with no bookings must still return a zero
    -- row, or the client cannot tell "nothing booked" from "not loaded".
    SELECT d::date,
           COUNT(*) FILTER (WHERE a.status = 'SCHEDULED')::int,
           COUNT(*) FILTER (WHERE a.status = 'ARRIVED')::int,
           COUNT(*) FILTER (WHERE a.status = 'COMPLETED')::int,
           COUNT(*) FILTER (WHERE a.status = 'CANCELLED')::int,
           COUNT(*) FILTER (WHERE a.status = 'NO_SHOW')::int,
           MIN(a.start_time) FILTER (WHERE a.status IN ('SCHEDULED','ARRIVED')),
           MAX(a.start_time) FILTER (WHERE a.status IN ('SCHEDULED','ARRIVED')),
           COALESCE(SUM(a.estimated_total) FILTER (WHERE a.status IN ('SCHEDULED','ARRIVED')), 0)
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

REVOKE ALL ON FUNCTION public.get_branch_upcoming_summary(UUID, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_branch_upcoming_summary(UUID, INTEGER) TO authenticated;

-- The reminder claim and the overdue sweep both target bookings still AWAITING the customer,
-- so both correctly remain SCHEDULED-only — an ARRIVED customer needs neither a reminder nor
-- an alert. Left exactly as 012 defined them, deliberately.


-- ====================================================================================
-- SECTION 8 — VERIFY
-- ====================================================================================

DO $$
DECLARE
    v_avail_src TEXT;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'check_in_appointment'
    ) THEN
        RAISE EXCEPTION 'Migration 013b FAILED: check_in_appointment missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgname = 'trg_complete_appointment_on_invoice'
           AND tgrelid = 'public.invoices'::regclass
    ) THEN
        RAISE EXCEPTION 'Migration 013b FAILED: invoice completion trigger missing';
    END IF;

    -- The subtle one. If Section 3's textual patch missed, a checked-in customer's slot reads
    -- as free and the portal can double-book on top of them. That is a real customer standing
    -- in the salon while someone else books their chair, so it fails loudly.
    SELECT pg_get_functiondef(p.oid) INTO v_avail_src
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'get_branch_availability'
     LIMIT 1;

    IF v_avail_src IS NULL THEN
        RAISE EXCEPTION 'Migration 013b FAILED: get_branch_availability() not found — is '
                        'migration 003 applied?';
    END IF;

    IF position('ARRIVED' in v_avail_src) = 0 THEN
        RAISE EXCEPTION 'Migration 013b FAILED: get_branch_availability() does not count '
                        'ARRIVED against capacity. Patch its status filter by hand before '
                        'using check-in, or a checked-in customer can be double-booked.';
    END IF;

    RAISE NOTICE 'Migration 013b OK — check-in bridge and auto-completion installed.';
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECKS (optional, run by hand)
-- ====================================================================================
-- 1) Check a customer in, as staff of the branch:
--      select * from public.check_in_appointment('<appointment-id>');
--      -- expect out_success = true and an invoice id
--
-- 2) It is idempotent — run it again:
--      select * from public.check_in_appointment('<appointment-id>');
--      -- expect the SAME invoice id, not a second draft
--
-- 3) The draft was seeded, not left empty:
--      select item_name, unit_price from invoice_line_items where invoice_id = '<id>';
--      -- expect one row per booked service
--
-- 4) The held offer came across:
--      select applied_campaign_offer_id from invoices where id = '<id>';
--      -- expect the booking's intended_campaign_offer_id
--
-- 5) Closing the bill completes the booking:
--      update invoices set status = 'COMPLETED' where id = '<id>';
--      select status, completed_at from appointments where invoice_id = '<id>';
--      -- expect COMPLETED
--
-- 6) A checked-in customer still holds their chair:
--      select slot_time, booked_count, is_available
--        from get_branch_availability('<branch>', current_date, 30)
--       where slot_time = '<their start_time>';
--      -- expect booked_count to still include them
--
-- 7) Voiding a bill does NOT complete the booking:
--      update invoices set status = 'CANCELLED' where id = '<a DRAFT id>';
--      select status from appointments where invoice_id = '<id>';
--      -- expect ARRIVED (still live, for a human to resolve)
-- ====================================================================================
