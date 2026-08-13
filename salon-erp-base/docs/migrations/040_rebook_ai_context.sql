-- ====================================================================================
-- MIGRATION 040 — REBOOK AI CONTEXT (the read behind "Suggest their next visit")
-- ====================================================================================
-- WHAT THIS IS FOR
-- ====================================================================================
-- Migration 020 gave the rebooking sheet an ARITHMETIC prefill: the services from the last
-- visit, and the median gap between visits. Its own header names the case that arithmetic
-- cannot reach, and leaves it for later:
--
--     "AI belongs one layer up, on the case arithmetic genuinely cannot reach: 'global colour
--      today → root touch-up in 3 weeks' is a DIFFERENT, cheaper service than what was just
--      billed, and no interval math will ever infer that."
--
-- This is that layer's read. A stylist taps one button in the booking sheet, a Cloud Run
-- endpoint calls this function, and one model turn proposes a date, a time and a service list
-- that the stylist accepts or edits.
--
-- ====================================================================================
-- WHY A NEW FUNCTION RATHER THAN MORE COLUMNS ON get_recall_context()
-- ====================================================================================
-- Because 020 is on the critical path and this is not.
--
-- get_recall_context() runs the instant the sheet opens, with a client standing at the till. It
-- is offline-safe, costs nothing, and its answer is on screen before anybody could tap
-- anything. THIS function runs only when somebody deliberately asks for a suggestion, and its
-- answer arrives over a network hop to a model.
--
-- Widening 020's RETURNS TABLE would put the always-runs path at risk of a change made for the
-- sometimes-runs path — a broken column list there is a booking sheet that opens empty for
-- every salon. Two functions, two blast radii. They share the indexes from 020 and nothing else.
--
-- ====================================================================================
-- WHAT THIS EXPOSES, AND WHY THAT IS THE SAME ANSWER 020 GAVE
-- ====================================================================================
-- SECURITY DEFINER, for exactly the reason spelled out in 020: invoices.SELECT restricts
-- STAFF/APPRENTICE to rows where created_by_user_id = auth.uid(), so a stylist asking "what
-- does this client usually get?" would see only the visits THEY personally billed. A client of
-- six years who saw three different stylists would look like a first-timer to the fourth.
--
-- So the read is deliberately WIDER than the caller's own RLS, and bounded to:
--
--   • service names, prices, durations, catalog ids and dates from this ONE customer's visits
--   • the times those visits were billed (new here — see the next section)
--   • the branch's own bookable service catalog, which every role can already read
--     (catalog_items SELECT is open to the org — migration 037)
--   • nothing about other customers, nothing about other orgs, no staff attribution, no
--     totals, no discounts, no payment methods, no commission
--
-- ====================================================================================
-- THE ONE GENUINELY NEW INPUT: TIME OF DAY
-- ====================================================================================
-- 020 returns dates. It has no column for the time a visit happened, because arithmetic on
-- dates does not need one. A suggestion that includes a TIME does.
--
-- Two different clocks are available and they are not interchangeable, so both are returned:
--
--   billed_time  — invoices.created_at, i.e. when the bill was rung up. Always present. This is
--                  the END of the visit, not the start: a 17:30 bill for a 60-minute service
--                  means they walked in around 16:30. Useful as a rough "evening person"
--                  signal, misleading if read as an arrival time.
--   booked_time  — appointments.start_time for the appointment this invoice closed, when there
--                  was one. NULL for a pure walk-in. This is the real thing being asked for:
--                  the time a returning client agreed to come in.
--
-- Naming them separately rather than coalescing into one "visit_time" is the point. A caller
-- that coalesces gets a number that is sometimes an arrival and sometimes a departure with no
-- way to tell which, which is the sort of quietly-wrong input that produces a confidently wrong
-- suggestion. The consumer prefers booked_time and treats billed_time as a fallback hint.
--
-- ====================================================================================
-- WHY THERE IS NO "OPEN DAYS" OUTPUT
-- ====================================================================================
-- It was drafted and cut. The endpoint that calls this also calls get_branch_availability()
-- for each candidate date, and a closed day returns zero slots there. So availability already
-- answers "is the salon open", first-hand and including closures, holidays, pauses and
-- capacity. A second, thinner copy of that answer computed here could only ever disagree with
-- it, and the disagreement would surface as a suggested slot the booking RPC then refuses.
--
-- ====================================================================================
-- WHY THE PHONE NUMBER IS CHECKED HERE
-- ====================================================================================
-- appointments.customer_phone has a CHECK for '^[0-9]{10,15}$' (migration 001), and
-- create_staff_booking() passes p_customer_phone straight through to that INSERT without
-- normalising or validating it first. So a bookable-looking customer whose stored number is
-- malformed fails at the very last step, as a raw constraint violation rather than a sentence
-- anybody can act on.
--
-- Returning phone_bookable lets the caller refuse BEFORE spending a model call, with a message
-- that says what to fix. It is a precondition, not a security control — the CHECK is still what
-- actually holds.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Requires 019, 020, 021, 031 and 038.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — REGISTER THE 'rebook_suggest' USAGE KIND
-- ====================================================================================
-- Migration 031 anticipated this exact edit, in a comment above the column:
--
--     "'chat' | 'voice_session' | 'image'. Text, not an enum, on purpose: adding a fourth kind
--      [...]"
--
-- Two places name the known kinds and both have to move together, or the ledger accepts a kind
-- the claim function refuses (or worse, the reverse). The verification block at the bottom
-- asserts a bogus kind is still rejected, because "both lists were edited" is not something a
-- reader can check by eye.

ALTER TABLE public.ai_usage_ledger
    DROP CONSTRAINT IF EXISTS ai_usage_kind_known;

ALTER TABLE public.ai_usage_ledger
    ADD CONSTRAINT ai_usage_kind_known
    CHECK (kind IN ('chat', 'voice_session', 'image', 'rebook_suggest'));


-- claim_ai_usage() again, in full, because CREATE OR REPLACE takes no less.
--
-- THIS IS THE THIRD COPY OF THIS BODY (031 wrote it, 038 amended it to return ledger_id, this
-- adds one kind to the guard). If you are reading it a fourth time, diff it against 038 first:
-- the ONLY intended differences from that version are the extra kind on line ~`p_kind NOT IN`
-- and this comment. In particular `RETURNING id INTO v_ledger_id` and the 'ledger_id' key MUST
-- survive — dropping them silently breaks the voice refund path in migration 038, which is not
-- something any test in this repo would catch.

CREATE OR REPLACE FUNCTION public.claim_ai_usage(
    p_kind               TEXT,
    p_user_daily_limit   INTEGER,
    p_org_monthly_limit  INTEGER,
    p_est_cost_paise     INTEGER DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_uid        UUID := auth.uid();
    v_org        UUID := public.current_org_id();
    v_branch     UUID := public.current_branch_id();
    v_tz         TEXT;
    v_day_start  TIMESTAMPTZ;
    v_month_start TIMESTAMPTZ;
    v_user_used  INTEGER;
    v_org_used   INTEGER;
    v_ledger_id  UUID;
BEGIN
    IF v_uid IS NULL OR v_org IS NULL THEN
        RAISE EXCEPTION 'NO CONTEXT: call set_user_context() first.';
    END IF;
    IF p_kind NOT IN ('chat', 'voice_session', 'image', 'rebook_suggest') THEN
        RAISE EXCEPTION 'Unknown usage kind %.', p_kind;
    END IF;

    -- Lock on the ORG, not the user. See migration 031 for why.
    PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text, 0));

    v_tz := public.org_timezone(v_org, v_branch);
    v_day_start   := (date_trunc('day',   NOW() AT TIME ZONE v_tz)) AT TIME ZONE v_tz;
    v_month_start := (date_trunc('month', NOW() AT TIME ZONE v_tz)) AT TIME ZONE v_tz;

    SELECT count(*)::int INTO v_user_used
      FROM public.ai_usage_ledger l
     WHERE l.user_id = v_uid AND l.kind = p_kind AND l.created_at >= v_day_start;

    SELECT count(*)::int INTO v_org_used
      FROM public.ai_usage_ledger l
     WHERE l.org_id = v_org AND l.kind = p_kind AND l.created_at >= v_month_start;

    IF p_user_daily_limit >= 0 AND v_user_used >= p_user_daily_limit THEN
        RETURN jsonb_build_object(
            'allowed', false, 'reason', 'user_daily',
            'user_used', v_user_used, 'user_limit', p_user_daily_limit,
            'org_used', v_org_used,  'org_limit', p_org_monthly_limit
        );
    END IF;

    IF p_org_monthly_limit >= 0 AND v_org_used >= p_org_monthly_limit THEN
        RETURN jsonb_build_object(
            'allowed', false, 'reason', 'org_monthly',
            'user_used', v_user_used, 'user_limit', p_user_daily_limit,
            'org_used', v_org_used,  'org_limit', p_org_monthly_limit
        );
    END IF;

    INSERT INTO public.ai_usage_ledger (org_id, branch_id, user_id, kind, units, est_cost_paise)
    VALUES (v_org, v_branch, v_uid, p_kind, 1, GREATEST(COALESCE(p_est_cost_paise, 0), 0))
    RETURNING id INTO v_ledger_id;

    RETURN jsonb_build_object(
        'allowed', true, 'reason', 'ok',
        'user_used', v_user_used + 1, 'user_limit', p_user_daily_limit,
        'org_used', v_org_used + 1,   'org_limit', p_org_monthly_limit,
        -- Handed to the caller so a claim for something that then never happened can be undone
        -- by id rather than by recency. See migration 038 section 2.
        'ledger_id', v_ledger_id
    );
END;
$fn$;

COMMENT ON FUNCTION public.claim_ai_usage(TEXT, INTEGER, INTEGER, INTEGER) IS
    'Atomically checks a per-user-daily and a per-org-monthly ceiling for one AI action and '
    'records it, returning the ledger row id so an action that never happened can be released. '
    'Behind an org-level advisory lock because the monthly ceiling is shared. Limits are passed '
    'in from app/ratelimit.py, not stored here. Migration 031, amended by 038 and 040.';

REVOKE ALL ON FUNCTION public.claim_ai_usage(TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_ai_usage(TEXT, INTEGER, INTEGER, INTEGER) TO authenticated;


-- ====================================================================================
-- SECTION 2 — INDEX
-- ====================================================================================
-- appointments is joined by invoice_id to recover a visit's BOOKED start time. Migration 001
-- already created idx_appointments_invoice for exactly this column, so nothing new is needed —
-- named here so a future reader does not add a duplicate:
--
--     idx_appointments_invoice ON public.appointments (invoice_id) WHERE invoice_id IS NOT NULL
--
-- The invoices and invoice_line_items lookups reuse migration 020's two indexes unchanged.


-- ====================================================================================
-- SECTION 3 — get_rebook_ai_context()
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.get_rebook_ai_context(
    p_customer_id UUID,
    p_visit_limit INTEGER DEFAULT 6
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_org_id    UUID := public.current_org_id();
    v_role      TEXT := public.current_role_name();
    v_branch_id UUID := public.current_branch_id();
    v_tz        TEXT;
    v_limit     INTEGER;
    v_ceiling   INTEGER := public.staff_booking_horizon_days();
    v_today     DATE;
    v_phone     TEXT;
    v_digits    TEXT;
    v_visits    JSONB;
    v_catalog   JSONB;
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated to an organization.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Deliberately NARROWER than get_recall_context(), which admits APPRENTICE.
    --
    -- 020 lets an apprentice read the history because reading helps whoever is at the counter
    -- and they can already see the client's notes. This function exists only to feed a
    -- suggestion an apprentice cannot act on: create_staff_booking() admits OWNER, MANAGER and
    -- STAFF (migration 019), and migration 018 ignores their recall input. Handing them a
    -- proposal every path then refuses is a worse experience than not offering it, and it would
    -- bill the salon for the model turn on the way.
    --
    -- These three roles are the same set create_staff_booking() accepts. If that list ever
    -- moves, this one moves with it.
    IF v_role IS NULL OR v_role NOT IN ('OWNER', 'MANAGER', 'STAFF') THEN
        RAISE EXCEPTION 'not authorized' USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_limit := LEAST(GREATEST(COALESCE(p_visit_limit, 6), 1), 12);

    v_tz := public.org_timezone(v_org_id, v_branch_id);
    v_today := (NOW() AT TIME ZONE v_tz)::date;

    -- Existence + tenancy in one step, and the phone in the same read. org_id comes from the
    -- JWT, never the caller, so an id from another org returns the empty shape rather than
    -- leaking that it exists.
    SELECT c.phone_number INTO v_phone
      FROM public.customers c
     WHERE c.id = p_customer_id AND c.org_id = v_org_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'found', false,
            'phone_bookable', false,
            'visits', '[]'::jsonb,
            'catalog', '[]'::jsonb
        );
    END IF;

    -- Same normalisation upsert_walkin_customer() applies (migration 018): strip everything
    -- that is not a digit, then require exactly ten. Anything else cannot satisfy
    -- appointments_phone_format downstream.
    v_digits := regexp_replace(COALESCE(v_phone, ''), '\D', '', 'g');

    -- Their visit history, newest first, with the times and the catalog ids the suggestion
    -- needs. One pass; the per-visit item list is a correlated aggregate rather than a second
    -- walk of the table.
    WITH visit_days AS (
        -- Distinct DAYS, not invoices — decision 2 in migration 020. Two bills on one day is
        -- one visit (split payment, a forgotten add-on, a corrected ticket), and counting them
        -- twice would compute a zero-day gap.
        SELECT (i.created_at AT TIME ZONE v_tz)::date AS visit_date,
               min(i.created_at)                      AS first_bill_at,
               max(i.created_at)                      AS last_bill_at
          FROM public.invoices i
         WHERE i.customer_id = p_customer_id
           AND i.org_id      = v_org_id
           AND i.status      = 'COMPLETED'
         GROUP BY (i.created_at AT TIME ZONE v_tz)::date
         ORDER BY visit_date DESC
         LIMIT v_limit
    ),
    -- The appointment this visit closed, if it was booked rather than walked in. There can be
    -- more than one invoice on a day and therefore more than one appointment; the earliest
    -- start is the one that describes when they turned up.
    visit_booked AS (
        SELECT vd.visit_date,
               min(a.start_time) AS booked_time
          FROM visit_days vd
          JOIN public.invoices i
            ON i.customer_id = p_customer_id
           AND i.org_id      = v_org_id
           AND i.status      = 'COMPLETED'
           AND (i.created_at AT TIME ZONE v_tz)::date = vd.visit_date
          JOIN public.appointments a
            ON a.invoice_id = i.id
           AND a.org_id     = v_org_id
         GROUP BY vd.visit_date
    ),
    visit_items AS (
        SELECT vd.visit_date,
               li.catalog_item_id,
               li.item_name,
               li.unit_price,
               ci.duration_minutes,
               ci.type      AS catalog_type,
               ci.is_active,
               min(li.created_at) AS first_seen
          FROM visit_days vd
          JOIN public.invoices i
            ON i.customer_id = p_customer_id
           AND i.org_id      = v_org_id
           AND i.status      = 'COMPLETED'
           AND (i.created_at AT TIME ZONE v_tz)::date = vd.visit_date
          JOIN public.invoice_line_items li ON li.invoice_id = i.id
          LEFT JOIN public.catalog_items ci ON ci.id = li.catalog_item_id
         GROUP BY vd.visit_date, li.catalog_item_id, li.item_name, li.unit_price,
                  ci.duration_minutes, ci.type, ci.is_active
    )
    SELECT COALESCE(jsonb_agg(v ORDER BY (v->>'date') DESC), '[]'::jsonb)
      INTO v_visits
      FROM (
        SELECT jsonb_build_object(
                   'date',        vd.visit_date,
                   'weekday',     to_char(vd.visit_date, 'Dy'),
                   'is_today',    (vd.visit_date = v_today),
                   'days_ago',    (v_today - vd.visit_date),
                   -- Checkout time, i.e. the END of the visit. See the header.
                   'billed_time', to_char(vd.last_bill_at AT TIME ZONE v_tz, 'HH24:MI'),
                   -- Agreed arrival time, when this visit was a booking. NULL for a walk-in.
                   'booked_time', to_char(vb.booked_time, 'HH24:MI'),
                   'items',       (
                       SELECT COALESCE(jsonb_agg(jsonb_build_object(
                                  'catalog_item_id',  vi.catalog_item_id,
                                  'name',             vi.item_name,
                                  'price',            vi.unit_price,
                                  'duration_minutes', vi.duration_minutes,
                                  -- Carried so the model can tell "they bought a service we can
                                  -- rebook" from "they bought shampoo". Products and one-off
                                  -- custom lines are NOT filtered out here the way migration
                                  -- 020 filters its suggestion, because a full colour billed as
                                  -- a custom line is still evidence of what was done — it just
                                  -- must not be proposed. The caller enforces that by
                                  -- validating every proposed id against `catalog` below.
                                  'bookable',         (vi.catalog_item_id IS NOT NULL
                                                       AND vi.catalog_type = 'SERVICE'
                                                       AND vi.is_active IS TRUE))
                                ORDER BY vi.first_seen), '[]'::jsonb)
                         FROM visit_items vi
                        WHERE vi.visit_date = vd.visit_date
                   )
               ) AS v
          FROM visit_days vd
          LEFT JOIN visit_booked vb ON vb.visit_date = vd.visit_date
      ) s;

    -- What the salon can actually sell on a future date. This is the menu the model must choose
    -- from — proposing anything outside it produces a booking create_staff_booking() would
    -- reject, or a chip the sheet cannot render.
    --
    -- Scoped exactly the way the booking sheet's own catalog fetch is (bookingService.ts
    -- fetchActiveServices): this branch's items plus the org-wide ones, active services only.
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'id',               ci.id,
               'name',             ci.name,
               'price',            ci.default_price,
               'duration_minutes', ci.duration_minutes)
             ORDER BY ci.name), '[]'::jsonb)
      INTO v_catalog
      FROM public.catalog_items ci
     WHERE ci.org_id = v_org_id
       AND ci.type   = 'SERVICE'
       AND ci.is_active IS TRUE
       AND (ci.branch_id = v_branch_id OR ci.branch_id IS NULL);

    RETURN jsonb_build_object(
        'found',          true,
        'phone_bookable', (v_digits ~ '^[0-9]{10}$'),
        'today',          v_today,
        'timezone',       v_tz,
        'horizon_days',   v_ceiling,
        'visit_count',    jsonb_array_length(v_visits),
        'visits',         v_visits,
        'catalog',        v_catalog
    );
END;
$fn$;

COMMENT ON FUNCTION public.get_rebook_ai_context(UUID, INTEGER) IS
    'One customer''s visit history — with billed and booked times, per-item catalog ids and a '
    'bookable flag — plus the branch''s active service menu, for the "suggest their next visit" '
    'endpoint. SECURITY DEFINER for the same reason as get_recall_context (STAFF see only '
    'invoices they created themselves). OWNER/MANAGER/STAFF only: an APPRENTICE cannot act on '
    'the suggestion. Exposes only this customer''s own visits. See migration 040.';

REVOKE ALL ON FUNCTION public.get_rebook_ai_context(UUID, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_rebook_ai_context(UUID, INTEGER) TO authenticated;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1. BOTH kind lists moved together. This is the check a reader cannot do by eye:
--
--      -- the ledger accepts it:
--      SELECT pg_get_constraintdef(oid) FROM pg_constraint
--       WHERE conname = 'ai_usage_kind_known';
--      -- expect ... kind IN ('chat', 'voice_session', 'image', 'rebook_suggest')
--
--      -- and so does the claim function (as an OWNER session, -1 = unlimited):
--      SELECT claim_ai_usage('rebook_suggest', -1, -1, 12);
--      -- expect allowed true, and a ledger_id — if ledger_id is missing, this file has
--      -- reverted migration 038. Stop and diff before deploying.
--
--      -- a typo is still refused rather than becoming an uncapped kind:
--      SELECT claim_ai_usage('rebook_suggst', -1, -1, 12);
--      -- expect ERROR: Unknown usage kind rebook_suggst.
--
-- 2. The release path still works for the new kind (this is what the model-failure refund
--    depends on):
--
--      SELECT claim_ai_usage('rebook_suggest', -1, -1, 12);          -- note the ledger_id
--      SELECT release_ai_usage('rebook_suggest', '<that ledger_id>');
--      -- expect released true; a second call must return released false
--
-- 3. An APPRENTICE session is refused, where get_recall_context() would have answered:
--
--      SELECT get_rebook_ai_context('<customer id>');
--      -- expect ERROR: not authorized
--      SELECT out_visit_count FROM get_recall_context('<same customer id>');
--      -- expect this one to SUCCEED — the two functions differ on purpose
--
-- 4. As a STAFF session, against a client billed by SOMEBODY ELSE (the case RLS breaks):
--
--      SELECT jsonb_pretty(get_rebook_ai_context('<customer id>'));
--      -- visits must include visits this user did not create
--
-- 5. Times are distinguishable, not coalesced:
--
--      -- for a client who was BOOKED and then billed:
--      --   expect booked_time = the appointment's start_time
--      --   expect billed_time = the checkout time, LATER than booked_time
--      -- for a pure walk-in: expect booked_time null, billed_time present
--
-- 6. Cross-org isolation — an id from another org must look absent, not error:
--
--      SELECT get_rebook_ai_context('<id from a different org>');
--      -- expect {"found": false, "phone_bookable": false, "visits": [], "catalog": []}
--
-- 7. The phone precondition catches what create_staff_booking() would fail on:
--
--      UPDATE customers SET phone_number = '98765' WHERE id = '<test customer>';
--      SELECT get_rebook_ai_context('<test customer>') -> 'phone_bookable';
--      -- expect false  (and the endpoint must refuse BEFORE calling the model)
--      -- restore the number afterwards
--
-- 8. Retired services never reach the menu:
--
--      UPDATE catalog_items SET is_active = false WHERE id = '<some service>';
--      SELECT get_rebook_ai_context('<customer id>') -> 'catalog';
--      -- that id must be absent from `catalog`, while still appearing in `visits[].items`
--      -- with "bookable": false if they once bought it
--
-- 9. The indexes are used — no sequential scan on invoices:
--
--      EXPLAIN ANALYZE SELECT get_rebook_ai_context('<customer id>');
--      -- look for Index Scan using idx_invoices_customer_history
-- ====================================================================================
