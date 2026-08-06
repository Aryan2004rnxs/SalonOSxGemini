-- ====================================================================================
-- MIGRATION 020 — RECALL CONTEXT (what to prefill when rebooking at the chair)
-- ====================================================================================
-- WHAT THIS IS FOR
-- ====================================================================================
-- When a stylist finishes a service and rebooks the client on the spot, the booking sheet
-- should open already filled in — the services they just had, and a sensible date — so the
-- stylist is CORRECTING a proposal rather than filling a form with a client waiting.
--
-- Answering "what should we prefill?" needs the customer's own visit history: which services
-- they actually buy, and how often they actually come back.
--
-- ====================================================================================
-- WHY THIS HAS TO BE AN RPC
-- ====================================================================================
-- Staff cannot read it. customers.SELECT is OWNER/MANAGER-only, and invoices.SELECT restricts
-- STAFF/APPRENTICE to rows where created_by_user_id = auth.uid() — their OWN bills only.
--
-- That second policy is the real blocker, and it is subtle: a stylist asking "what does this
-- client usually get?" would see only the visits THEY personally billed. A client of six years
-- who saw three different stylists would look like a first-timer to the fourth. The answer
-- would not be an error — it would be quietly, confidently wrong, which is worse.
--
-- So: SECURITY DEFINER, org scoped from the JWT, and the read is deliberately WIDER than the
-- caller's own RLS would allow. That widening is the point of the function, so it is worth
-- naming exactly what it exposes:
--
--   • service names, prices and dates from this ONE customer's past visits
--   • nothing about other customers, nothing about other orgs, no staff attribution,
--     no totals, no discounts, no payment methods, no commission
--
-- A stylist can already see all of this by asking the client "what did you have last time?".
-- This is not new information; it is the same information without the guesswork.
--
-- ====================================================================================
-- WHY THE SUGGESTION IS ARITHMETIC, NOT AI
-- ====================================================================================
-- The useful inference here is not linguistic:
--
--   • services  → what they had on their most recent visit. People overwhelmingly rebook the
--                 same thing. "Same again" is right far more often than any model's guess.
--   • interval  → the MEDIAN gap between their OWN past visits. A client's actual rhythm beats
--                 any generic "haircut = 4 weeks" table, because it is measured, not assumed.
--
-- Median rather than mean, deliberately: one forgotten 5-month gap would drag a mean out to
-- nonsense, while a median shrugs it off. This is exactly the shape of outlier real salon data
-- is full of.
--
-- It is also instant, works offline, costs nothing, exposes no API key, and — most importantly
-- — is EXPLAINABLE. "Based on their last 4 visits" is something a stylist can sanity-check in
-- one glance. An unexplained AI suggestion invites second-guessing, and second-guessing at the
-- till is slower than typing it by hand.
--
-- AI belongs one layer up, on the case arithmetic genuinely cannot reach: "global colour today
-- → root touch-up in 3 weeks" is a DIFFERENT, cheaper service than what was just billed, and
-- no interval math will ever infer that. This function returns the raw history alongside its
-- own suggestion precisely so that a later server-side AI step can refine it without having to
-- re-query anything.
--
-- ====================================================================================
-- DECISIONS IN THE QUERY, AND WHY
-- ====================================================================================
-- 1. COMPLETED only. DRAFT invoices are abandoned tickets and half-built bills; CANCELLED and
--    REFUNDED visits are ones the client effectively did not have. Including any of them would
--    teach the suggestion from visits that never really happened.
--
-- 2. Visits are grouped by DATE, not by invoice. Two bills on one day is one visit — split
--    payments, a forgotten add-on billed separately, a corrected ticket. Counting them as two
--    visits would compute a zero-day gap and collapse the median toward nothing.
--
-- 3. Dates are taken in the SALON's timezone. created_at is TIMESTAMPTZ and the servers run
--    UTC; a bill rung up at 00:30 IST would otherwise land on the previous calendar day, which
--    is the exact class of bug lib/dates.ts exists to prevent on the client.
--
-- 4. Only catalog SERVICEs are suggested. A line item with no catalog_item_id (a one-off custom
--    charge) or one pointing at a PRODUCT is excluded — nobody rebooks an appointment for a
--    bottle of shampoo, and a custom "misc ₹200" line has no duration and cannot be booked.
--    Products still appear in `recent_visits` for context; they just never get pre-selected.
--
-- 5. Inactive catalog items are excluded from the suggestion. Booking a service the salon has
--    retired would fail at create_booking() with nothing on screen explaining why.
--
-- 6. The interval is clamped to 1..staff_booking_horizon_days(). An unclamped median from bad
--    data could suggest a date the booking layer must then reject.
--
-- ====================================================================================
-- THE INDEX IS NOT OPTIONAL
-- ====================================================================================
-- invoices has NO index on customer_id today (checked: only idx_invoices_public_token exists).
-- This function filters on exactly that column, and it runs at the till while a stylist waits
-- with a client in front of them. Without the index it is a sequential scan of every invoice
-- the org has ever written — fine on a demo, progressively worse every month in production.
--
-- Added as part of this migration rather than "later", because the function is what makes the
-- missing index start to hurt. CONCURRENTLY is deliberately NOT used: it cannot run inside a
-- transaction block, and this file is meant to be executed as one unit. On a table of this size
-- the brief lock is not worth splitting the migration for.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Requires 019 (staff_booking_horizon_days).
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — INDEXES
-- ====================================================================================

-- The lookup this function makes: "this customer's completed visits, newest first".
-- Partial (customer_id IS NOT NULL) because walk-ins billed without a phone number have no
-- customer_id and can never match this query — no reason to index those rows.
CREATE INDEX IF NOT EXISTS idx_invoices_customer_history
    ON public.invoices (customer_id, created_at DESC)
 WHERE customer_id IS NOT NULL;

-- invoice_line_items is joined by invoice_id. The FK does not create an index in Postgres, so
-- without this the join falls back to a scan for every visit examined.
CREATE INDEX IF NOT EXISTS idx_invoice_line_items_invoice
    ON public.invoice_line_items (invoice_id);


-- ====================================================================================
-- SECTION 2 — get_recall_context()
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.get_recall_context(
    p_customer_id UUID,
    p_visit_limit INTEGER DEFAULT 6
)
RETURNS TABLE (
    out_visit_count        INTEGER,
    out_last_visit_date    DATE,
    out_suggested_days     INTEGER,
    out_interval_basis     TEXT,
    out_suggested_services JSONB,
    out_recent_visits      JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_org_id     UUID := public.current_org_id();
    v_role       TEXT := public.current_role_name();
    v_branch_id  UUID := public.current_branch_id();
    v_tz         TEXT;
    v_limit      INTEGER;
    v_ceiling    INTEGER := public.staff_booking_horizon_days();
    v_median     NUMERIC;
    v_gap_count  INTEGER := 0;
    v_last_date  DATE;
    v_visits     INTEGER := 0;
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated to an organization.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- APPRENTICE is included: this is a READ that helps whoever is at the counter, and they
    -- already see the client's notes. It does not let them book (create_staff_booking excludes
    -- them) or set a recall (migration 018 ignores their recall input).
    IF v_role IS NULL OR v_role NOT IN ('OWNER', 'MANAGER', 'STAFF', 'APPRENTICE') THEN
        RAISE EXCEPTION 'not authorized' USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Bounded so a caller cannot ask for an unbounded history walk. 24 is far more than any
    -- suggestion needs and still cheap under the new index.
    v_limit := LEAST(GREATEST(COALESCE(p_visit_limit, 6), 1), 24);

    -- Existence + tenancy in one step. org_id comes from the JWT, never the caller, so a
    -- customer id from another org returns the empty shape rather than leaking that it exists.
    IF NOT EXISTS (
        SELECT 1 FROM public.customers c
         WHERE c.id = p_customer_id AND c.org_id = v_org_id
    ) THEN
        RETURN QUERY SELECT 0, NULL::date, NULL::integer, 'NO_HISTORY'::text,
                            '[]'::jsonb, '[]'::jsonb;
        RETURN;
    END IF;

    -- The salon's clock decides what day a visit happened on. Prefer the caller's own branch;
    -- fall back to any profile in the org, then IST.
    SELECT COALESCE(sp.timezone, 'Asia/Kolkata') INTO v_tz
      FROM public.salon_profiles sp
     WHERE sp.branch_id = v_branch_id;

    IF v_tz IS NULL THEN
        SELECT COALESCE(sp.timezone, 'Asia/Kolkata') INTO v_tz
          FROM public.salon_profiles sp
          JOIN public.branches b ON b.id = sp.branch_id
         WHERE b.org_id = v_org_id
         LIMIT 1;
    END IF;
    v_tz := COALESCE(v_tz, 'Asia/Kolkata');

    -- One CTE chain so the history is walked once, not once per output column.
    WITH visit_days AS (
        -- Distinct DAYS this customer completed a visit — see decision 2. Newest first, capped.
        SELECT (i.created_at AT TIME ZONE v_tz)::date AS visit_date
          FROM public.invoices i
         WHERE i.customer_id = p_customer_id
           AND i.org_id      = v_org_id
           AND i.status      = 'COMPLETED'
         GROUP BY (i.created_at AT TIME ZONE v_tz)::date
         ORDER BY visit_date DESC
         LIMIT v_limit
    ),
    gaps AS (
        -- Days between consecutive visits. LEAD over a DESC ordering gives the older
        -- neighbour, so (newer - older) is a positive gap.
        SELECT (visit_date - LEAD(visit_date) OVER (ORDER BY visit_date DESC))::int AS gap_days
          FROM visit_days
    ),
    gaps_clean AS (
        -- Drop the trailing NULL from the oldest row, and any zero/negative gap. Zero should be
        -- impossible after the GROUP BY, but a zero here would silently drag the median down,
        -- so it is excluded rather than trusted.
        SELECT gap_days FROM gaps WHERE gap_days IS NOT NULL AND gap_days > 0
    ),
    last_visit AS (
        SELECT max(visit_date) AS d FROM visit_days
    ),
    -- Every line item from the most recent visit day, in the order they were billed.
    last_visit_items AS (
        SELECT li.catalog_item_id,
               li.item_name,
               li.unit_price,
               ci.duration_minutes,
               ci.type       AS catalog_type,
               ci.is_active,
               min(li.created_at) AS first_seen
          FROM public.invoices i
          JOIN public.invoice_line_items li ON li.invoice_id = i.id
          LEFT JOIN public.catalog_items ci ON ci.id = li.catalog_item_id
         WHERE i.customer_id = p_customer_id
           AND i.org_id      = v_org_id
           AND i.status      = 'COMPLETED'
           AND (i.created_at AT TIME ZONE v_tz)::date = (SELECT d FROM last_visit)
         GROUP BY li.catalog_item_id, li.item_name, li.unit_price,
                  ci.duration_minutes, ci.type, ci.is_active
    ),
    -- Bookable services only — decisions 4 and 5.
    --
    -- first_seen is carried through rather than sorted here: an ORDER BY inside a CTE is not a
    -- guarantee the outer aggregate will honour it (the planner may reorder freely), so the
    -- ordering belongs on the jsonb_agg itself. Sorting here too would just be a comment that
    -- looks like a contract.
    suggested AS (
        SELECT catalog_item_id, item_name, unit_price, duration_minutes, first_seen
          FROM last_visit_items
         WHERE catalog_item_id IS NOT NULL
           AND catalog_type = 'SERVICE'
           AND is_active IS TRUE
    ),
    -- Context for the UI: what they had, when. Includes products and custom lines, since this
    -- is for a human to read rather than for prefilling.
    recent AS (
        SELECT vd.visit_date,
               (SELECT COALESCE(jsonb_agg(x.item_name ORDER BY x.item_name), '[]'::jsonb)
                  FROM (
                      SELECT DISTINCT li.item_name
                        FROM public.invoices i2
                        JOIN public.invoice_line_items li ON li.invoice_id = i2.id
                       WHERE i2.customer_id = p_customer_id
                         AND i2.org_id      = v_org_id
                         AND i2.status      = 'COMPLETED'
                         AND (i2.created_at AT TIME ZONE v_tz)::date = vd.visit_date
                  ) x) AS items
          FROM visit_days vd
    )
    SELECT (SELECT count(*)::int FROM visit_days),
           (SELECT d FROM last_visit),
           (SELECT count(*)::int FROM gaps_clean),
           (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY gap_days) FROM gaps_clean),
           -- ORDER BY inside the aggregate, not in the CTE: billed order for the services (so
           -- the chips read the way the stylist worked), newest-first for the visit list.
           (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                       'id',               s.catalog_item_id,
                       'name',             s.item_name,
                       'default_price',    s.unit_price,
                       'duration_minutes', s.duration_minutes)
                     ORDER BY s.first_seen), '[]'::jsonb)
              FROM suggested s),
           (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                       'date',  r.visit_date,
                       'items', r.items)
                     ORDER BY r.visit_date DESC), '[]'::jsonb)
              FROM recent r)
      INTO v_visits, v_last_date, v_gap_count, v_median,
           out_suggested_services, out_recent_visits;

    out_visit_count     := COALESCE(v_visits, 0);
    out_last_visit_date := v_last_date;

    -- The interval, and an honest label for where it came from. The label is not decoration:
    -- the UI shows it ("usually every ~5 weeks" vs "no history yet") so the stylist can judge
    -- how much to trust the prefilled date instead of accepting it blindly.
    IF v_gap_count >= 2 THEN
        out_suggested_days := LEAST(GREATEST(round(v_median)::int, 1), v_ceiling);
        out_interval_basis := 'CUSTOMER_MEDIAN';
    ELSIF v_gap_count = 1 THEN
        -- A single gap is a data point, not a pattern. Still better than a generic default,
        -- and labelled so the UI can say "last gap was N days" rather than implying a rhythm.
        out_suggested_days := LEAST(GREATEST(round(v_median)::int, 1), v_ceiling);
        out_interval_basis := 'SINGLE_GAP';
    ELSE
        -- One visit or none: nothing to measure. NULL rather than a made-up number, so the
        -- caller decides its own default instead of being handed a fake measurement.
        out_suggested_days := NULL;
        out_interval_basis := CASE WHEN out_visit_count > 0 THEN 'FIRST_VISIT' ELSE 'NO_HISTORY' END;
    END IF;

    RETURN NEXT;
END;
$fn$;

COMMENT ON FUNCTION public.get_recall_context(UUID, INTEGER) IS
    'One customer''s visit history plus a prefill suggestion for rebooking: services from their '
    'last visit, and the median gap between their own visits. SECURITY DEFINER because STAFF '
    'see only invoices they created themselves, which would make a shared client look new. '
    'Exposes only this customer''s service names/prices/dates. See migration 020.';

REVOKE ALL ON FUNCTION public.get_recall_context(UUID, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_recall_context(UUID, INTEGER) TO authenticated;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1. A customer with several visits, as a STAFF session (the case RLS would have broken):
--
--      SELECT out_visit_count, out_last_visit_date, out_suggested_days, out_interval_basis
--        FROM get_recall_context('<customer id>');
--      -- visit_count must count visits billed by OTHER staff too, not just this user's.
--
-- 2. The suggestion only contains bookable services:
--
--      SELECT jsonb_pretty(out_suggested_services) FROM get_recall_context('<customer id>');
--      -- every entry must have a non-null id; no products, no custom one-off lines,
--      -- no retired (is_active = false) items.
--
-- 3. Cross-org isolation — a customer id from another org must look empty, not error:
--
--      SELECT * FROM get_recall_context('<id from a different org>');
--      -- expect 0 / NULL / NO_HISTORY / [] / []
--
-- 4. A brand-new customer with one visit:
--
--      -- expect out_suggested_days IS NULL and out_interval_basis = 'FIRST_VISIT'
--      -- (NOT a fabricated 30)
--
-- 5. Two bills on the same day must count as ONE visit (decision 2):
--
--      -- bill the same customer twice today, then:
--      SELECT out_visit_count FROM get_recall_context('<customer id>');
--      -- must not have increased by 2, and out_suggested_days must not collapse toward 0
--
-- 6. The indexes are actually used — no sequential scan on invoices:
--
--      EXPLAIN ANALYZE SELECT * FROM get_recall_context('<customer id>');
--      -- look for Index Scan using idx_invoices_customer_history
-- ====================================================================================
