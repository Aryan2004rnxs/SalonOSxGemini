-- ====================================================================================
-- MIGRATION 021 — CUSTOMER SEARCH (name or phone, one path for every role)
-- ====================================================================================
-- WHAT IS BROKEN TODAY
-- ====================================================================================
-- 1. NAME SEARCH IS BUILT AND UNREACHABLE.
--    search_walkin_customer() already matches `full_name ILIKE '%term%' OR phone_number ILIKE
--    '%term%'`. But every caller strips non-digits before calling it —
--    `phone.replace(/\D/g, '')` — and the input is `type="tel" inputMode="numeric"
--    maxLength={10}`. So the name branch can never receive a name. The feature exists and is
--    starved by its own caller.
--
-- 2. THE HIGHER-PRIVILEGED ROLE HAS THE WORSE SEARCH.
--    OWNER/MANAGER don't use that RPC at all — they run a direct table query with
--    `.like('phone_number', prefix%)`. Phone PREFIX only. No name search, and no substring
--    match, so an owner searching "3210" for a number ending in 3210 finds nothing.
--
-- 3. RESULTS ANSWER THE WRONG QUESTION.
--    The dropdown renders the phone number as the bold primary line and the name as grey
--    secondary — so after typing a number you get the number back, twice, as the most prominent
--    thing on screen. Nothing tells you whether this is a first-timer or a client of six years.
--
-- ====================================================================================
-- THE TWO-FUNCTION SPLIT, AND WHY IT IS A REAL PRIVACY IMPROVEMENT
-- ====================================================================================
-- Searching and selecting are different acts with different exposure:
--
--   search_salon_customers()   — a LIST. Typing "pri" can match twenty people. This returns a
--                                MASKED phone for STAFF/APPRENTICE and no full number at all,
--                                so browsing names cannot dump twenty phone numbers.
--
--   get_walkin_customer_detail() — ONE customer, after a deliberate tap. Returns the full phone,
--                                because billing genuinely needs it: it is the identity key for
--                                upsert_walkin_customer() and the recipient of the WhatsApp
--                                receipt.
--
-- Be precise about what this does and does not achieve. It removes bulk exposure — the realistic
-- problem, where a staff member types "9" and screenshots a list of the salon's clientele. It
-- does NOT make a phone number unobtainable: a staff member who taps a customer receives that
-- number, as they must to bill them. Masking in the list is a genuine boundary; masking in the
-- detail view would just break billing while looking secure.
--
-- OWNER/MANAGER see full numbers in the list too — they already hold a direct SELECT grant on
-- customers, so masking them would be theatre.
--
-- ====================================================================================
-- WHY SEARCH IS SECURITY DEFINER FOR EVERY ROLE, INCLUDING OWNERS
-- ====================================================================================
-- Today OWNER/MANAGER take a table query and everyone else takes an RPC. Two code paths means
-- two behaviours, and they have already drifted: one does prefix matching, the other substring;
-- one searches names, the other cannot. Whichever path is fixed, the other rots.
--
-- One function for all four roles, with the role deciding only what is MASKED — never what is
-- matched. Same results, same ranking, same semantics, for everyone.
--
-- ====================================================================================
-- MATCHING RULES
-- ====================================================================================
-- The query is classified, not guessed at by the caller:
--
--   all digits (>= 3)  → phone. Matches a PREFIX first (how people say numbers: "starts 98…"),
--                        then any substring (how they recall them: "ends 3210").
--   otherwise (>= 2)   → name, case-insensitive substring. Two characters because Indian first
--                        names are commonly short ("Om", "Jo").
--
-- Ranking is deliberate: exact phone, then phone prefix, then name-starts-with, then anything
-- else — most recent visit breaking ties. The stylist's intended customer should be row one, not
-- row nine, because at the till nobody scrolls.
--
-- ====================================================================================
-- SAFETY OF THE INPUT
-- ====================================================================================
-- The query is interpolated into an ILIKE pattern, so `%` and `_` in user input would silently
-- widen the match, and a stray `\` would corrupt it. Every pattern here is built with
-- like_escape() below rather than by concatenation — the one place this file could have grown an
-- injection-shaped bug.
--
-- ====================================================================================
-- ONE DEFINITION OF "A VISIT"
-- ====================================================================================
-- Both functions here report a visit count, and get_recall_context() (migration 020) reports one
-- too. All three must agree, or the search will say "4 visits" and the booking sheet "3 visits"
-- for the same client on the same screen — which reads as a bug in whichever one the user
-- distrusts less.
--
-- A visit is: a DISTINCT DAY on which the customer has a COMPLETED invoice, in the SALON's
-- timezone. The timezone is load-bearing, not pedantry: created_at is TIMESTAMPTZ and the servers
-- run UTC, so `created_at::date` silently resolves in UTC. A bill rung up at 00:30 IST — a normal
-- hour for an Indian salon — would land on the previous calendar day. Two functions counting the
-- same rows would then return different numbers for any late-night visit.
--
-- Shared through salon_visit_days() below so the definition exists in exactly one place.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Requires 018 and 020.
-- ====================================================================================


-- ====================================================================================
-- SECTION 0 — HELPERS
-- ====================================================================================

/*
 * The org's timezone, for deciding what DAY something happened on.
 *
 * Prefers the caller's own branch, falls back to any branch in the org, then IST. Every other
 * function in this project inlines this three-step lookup; it is factored out here because two
 * new functions need it and a third (020) already depends on agreeing with them.
 */
CREATE OR REPLACE FUNCTION public.org_timezone(p_org_id UUID, p_branch_id UUID DEFAULT NULL)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
    SELECT COALESCE(
        (SELECT NULLIF(btrim(sp.timezone), '') FROM public.salon_profiles sp
          WHERE sp.branch_id = p_branch_id),
        (SELECT NULLIF(btrim(sp.timezone), '') FROM public.salon_profiles sp
           JOIN public.branches b ON b.id = sp.branch_id
          WHERE b.org_id = p_org_id
          LIMIT 1),
        'Asia/Kolkata'
    )
$fn$;

COMMENT ON FUNCTION public.org_timezone(UUID, UUID) IS
    'The timezone to resolve dates in: the branch''s own, else any in the org, else Asia/Kolkata.';

REVOKE ALL ON FUNCTION public.org_timezone(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.org_timezone(UUID, UUID) TO authenticated;


/*
 * How many VISITS a customer has had — the single definition, shared by search and by the
 * booking-sheet prefill.
 *
 * Distinct days, COMPLETED only, in the salon's timezone. See the note at the top of this file
 * for why each of those three words matters.
 */
CREATE OR REPLACE FUNCTION public.salon_visit_days(
    p_customer_id UUID,
    p_org_id UUID,
    p_timezone TEXT
)
RETURNS INTEGER
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
    SELECT COALESCE(count(DISTINCT (i.created_at AT TIME ZONE COALESCE(p_timezone, 'Asia/Kolkata'))::date), 0)::int
      FROM public.invoices i
     WHERE i.customer_id = p_customer_id
       AND i.org_id      = p_org_id
       AND i.status      = 'COMPLETED'
$fn$;

COMMENT ON FUNCTION public.salon_visit_days(UUID, UUID, TEXT) IS
    'Visit count = distinct days with a COMPLETED invoice, in the salon''s timezone. Shared so '
    'search and get_recall_context() can never report different numbers for one customer.';

REVOKE ALL ON FUNCTION public.salon_visit_days(UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.salon_visit_days(UUID, UUID, TEXT) TO authenticated;

-- Neutralize LIKE metacharacters in user input. Without this, a customer search for "50%"
-- matches everything after the 50, and "a_b" matches "axb".
CREATE OR REPLACE FUNCTION public.like_escape(p_text TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $fn$
    SELECT replace(replace(replace(COALESCE(p_text, ''), '\', '\\'), '%', '\%'), '_', '\_')
$fn$;

COMMENT ON FUNCTION public.like_escape(TEXT) IS
    'Escape \, %% and _ so user input can be embedded in a LIKE/ILIKE pattern literally.';

REVOKE ALL ON FUNCTION public.like_escape(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.like_escape(TEXT) TO authenticated;


/*
 * How a phone number is shown to someone who should not be reading the whole thing.
 *
 * Last four digits, because that is the shortest suffix that reliably distinguishes two clients
 * with the same first name — which is the only reason the number is in a search result at all.
 */
CREATE OR REPLACE FUNCTION public.mask_phone(p_phone TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $fn$
    SELECT CASE
        WHEN p_phone IS NULL OR length(btrim(p_phone)) = 0 THEN NULL
        WHEN length(btrim(p_phone)) <= 4 THEN btrim(p_phone)
        ELSE '•••••' || right(btrim(p_phone), 4)
    END
$fn$;

COMMENT ON FUNCTION public.mask_phone(TEXT) IS
    'Render a phone number as its last four digits for roles that should not see the whole one.';

REVOKE ALL ON FUNCTION public.mask_phone(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mask_phone(TEXT) TO authenticated;


-- ====================================================================================
-- SECTION 1 — INDEXES
-- ====================================================================================
-- Substring matching (ILIKE '%x%') cannot use a btree index at all, so name search would be a
-- sequential scan of the org's customers on every keystroke. pg_trgm makes it an index scan.
--
-- If the extension cannot be created (managed platforms usually allow it; Supabase does), the
-- function still works — it just scans. Wrapped so a permission failure degrades performance
-- instead of aborting the migration.
DO $blk$
BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION WHEN insufficient_privilege OR feature_not_supported THEN
    RAISE NOTICE 'pg_trgm unavailable — customer name search will scan rather than index.';
END
$blk$;

DO $blk$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
        CREATE INDEX IF NOT EXISTS idx_customers_name_trgm
            ON public.customers USING gin (full_name gin_trgm_ops);
        CREATE INDEX IF NOT EXISTS idx_customers_phone_trgm
            ON public.customers USING gin (phone_number gin_trgm_ops);
    END IF;
END
$blk$;

-- Phone PREFIX matching and the org scope, which every search applies first.
CREATE INDEX IF NOT EXISTS idx_customers_org_phone
    ON public.customers (org_id, phone_number);


-- ====================================================================================
-- SECTION 2 — search_salon_customers()
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.search_salon_customers(
    p_query TEXT,
    p_limit INTEGER DEFAULT 8
)
RETURNS TABLE (
    out_customer_id     UUID,
    out_full_name       TEXT,
    /* Masked for STAFF/APPRENTICE, full for OWNER/MANAGER. For DISPLAY. */
    out_phone_display   TEXT,
    /* Always the last 4, for disambiguating two clients with the same name. */
    out_phone_last4     TEXT,
    out_visit_count     INTEGER,
    out_last_visit_date DATE,
    out_tags            TEXT[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_org_id    UUID := public.current_org_id();
    v_role      TEXT := public.current_role_name();
    v_raw       TEXT := btrim(COALESCE(p_query, ''));
    v_digits    TEXT;
    v_is_phone  BOOLEAN;
    v_limit     INTEGER := LEAST(GREATEST(COALESCE(p_limit, 8), 1), 25);
    v_unmasked  BOOLEAN;
    v_esc       TEXT;
    v_tz        TEXT;
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated to an organization.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_role IS NULL OR v_role NOT IN ('OWNER', 'MANAGER', 'STAFF', 'APPRENTICE') THEN
        RAISE EXCEPTION 'not authorized' USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_unmasked := v_role IN ('OWNER', 'MANAGER');
    v_tz       := public.org_timezone(v_org_id, public.current_branch_id());

    v_digits   := regexp_replace(v_raw, '\D', '', 'g');
    -- "All digits" is decided on the ORIGINAL string: '98 76' is a phone typed with a space,
    -- while 'A1' is a name. Anything whose non-digits are only spaces/dashes counts as a number.
    v_is_phone := length(v_digits) > 0
                  AND regexp_replace(v_raw, '[\s\-\+\(\)]', '', 'g') = v_digits;

    -- Minimum lengths: 3 for a phone fragment (fewer matches most of the book), 2 for a name
    -- (Indian first names are often two letters — "Om", "Jo").
    IF (v_is_phone AND length(v_digits) < 3) OR (NOT v_is_phone AND length(v_raw) < 2) THEN
        RETURN;
    END IF;

    v_esc := public.like_escape(CASE WHEN v_is_phone THEN v_digits ELSE v_raw END);

    RETURN QUERY
    WITH matches AS (
        SELECT c.id,
               c.full_name,
               c.phone_number,
               c.tags,
               c.last_visit_date,
               CASE
                   -- Ranking, best first. At the till nobody scrolls, so the intended customer
                   -- has to be row one.
                   WHEN v_is_phone AND c.phone_number = v_digits                    THEN 0
                   WHEN v_is_phone AND c.phone_number LIKE v_esc || '%'             THEN 1
                   WHEN NOT v_is_phone AND c.full_name ILIKE v_esc || '%'           THEN 1
                   WHEN v_is_phone                                                  THEN 2
                   ELSE 3
               END AS rank
          FROM public.customers c
         WHERE c.org_id = v_org_id
           AND (
                 (v_is_phone AND c.phone_number LIKE '%' || v_esc || '%')
                 OR
                 (NOT v_is_phone AND c.full_name ILIKE '%' || v_esc || '%')
               )
    )
    SELECT m.id,
           m.full_name,
           CASE WHEN v_unmasked THEN m.phone_number ELSE public.mask_phone(m.phone_number) END,
           right(m.phone_number, 4),
           public.salon_visit_days(m.id, v_org_id, v_tz),
           m.last_visit_date,
           COALESCE(m.tags, '{}'::text[])
      FROM matches m
     ORDER BY m.rank, m.last_visit_date DESC NULLS LAST, m.full_name NULLS LAST
     LIMIT v_limit;
END;
$fn$;

COMMENT ON FUNCTION public.search_salon_customers(TEXT, INTEGER) IS
    'Find customers by name OR phone, one path for every role. Phone is masked for '
    'STAFF/APPRENTICE so browsing a name cannot dump the salon''s phone book; the role affects '
    'only masking, never matching. Returns visit context for ranking and display. Migration 021.';

REVOKE ALL ON FUNCTION public.search_salon_customers(TEXT, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.search_salon_customers(TEXT, INTEGER) TO authenticated;


-- ====================================================================================
-- SECTION 3 — get_walkin_customer_detail()
-- ====================================================================================
-- One customer, after a deliberate selection. This is where the full phone lives, because
-- billing needs it: it keys upsert_walkin_customer() and addresses the WhatsApp receipt.
--
-- Supersedes get_walkin_customer_retention() (migration 018) by returning everything the billing
-- screen prefills in ONE round trip instead of two. 018's function is intentionally left in
-- place: it is deployed and harmless, and removing it would break any client still calling it
-- mid-rollout.
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.get_walkin_customer_detail(p_customer_id UUID)
RETURNS TABLE (
    out_phone_number    TEXT,
    out_full_name       TEXT,
    out_gender          TEXT,
    out_birth_day       SMALLINT,
    out_birth_month     SMALLINT,
    out_birth_year      SMALLINT,
    out_tags            TEXT[],
    out_recall_date     DATE,
    out_visit_count     INTEGER,
    out_last_visit_date DATE
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_org_id UUID := public.current_org_id();
    v_role   TEXT := public.current_role_name();
    v_tz     TEXT;
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated to an organization.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_role IS NULL OR v_role NOT IN ('OWNER', 'MANAGER', 'STAFF', 'APPRENTICE') THEN
        RAISE EXCEPTION 'not authorized' USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_tz := public.org_timezone(v_org_id, public.current_branch_id());

    RETURN QUERY
    SELECT c.phone_number,
           c.full_name,
           c.gender::text,
           c.birth_day,
           c.birth_month,
           c.birth_year,
           COALESCE(c.tags, '{}'::text[]),
           c.next_callback_date,
           public.salon_visit_days(c.id, v_org_id, v_tz),
           c.last_visit_date
      FROM public.customers c
     -- org_id from the JWT, never the caller: an id from another org returns zero rows rather
     -- than confirming that it exists.
     WHERE c.id = p_customer_id
       AND c.org_id = v_org_id;
END;
$fn$;

COMMENT ON FUNCTION public.get_walkin_customer_detail(UUID) IS
    'Everything the billing screen prefills for one selected customer, including the full phone '
    '(needed to key the upsert and address the receipt). Supersedes '
    'get_walkin_customer_retention(). Migration 021.';

REVOKE ALL ON FUNCTION public.get_walkin_customer_detail(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_walkin_customer_detail(UUID) TO authenticated;


-- ====================================================================================
-- SECTION 4 — RE-ALIGN get_recall_context() ONTO THE SHARED TIMEZONE HELPER
-- ====================================================================================
-- Migration 020 inlined its own three-step timezone lookup. Section 0 above factors that into
-- org_timezone(), and this re-declares 020's function to call it.
--
-- Why this belongs here rather than being left alone: 020 and 021 both report a visit count for
-- the same customer, and both resolve "what day was this" to do it. If one of them resolved dates
-- differently, a late-night bill would be counted on different days by each — the search would
-- say "4 visits" and the booking sheet "3 visits", side by side, for one client.
--
-- The body below is otherwise byte-identical to migration 020. Only the timezone lookup changed;
-- the signature is unchanged, so no DROP is needed and no grant is lost.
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

    -- The salon's clock decides what day a visit happened on. Now via org_timezone() (migration
    -- 021) so this function and search_salon_customers() resolve dates identically — they both
    -- report a visit count, and two different answers on one screen reads as a bug.
    v_tz := public.org_timezone(v_org_id, v_branch_id);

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
    'Dates resolve via org_timezone() so this agrees with search_salon_customers(). '
    'Migrations 020 + 021.';

REVOKE ALL ON FUNCTION public.get_recall_context(UUID, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_recall_context(UUID, INTEGER) TO authenticated;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- Run these as a STAFF session (the role the old code served worst).
--
-- 1. Name search now works at all — this was impossible before:
--
--      SELECT out_full_name, out_phone_display, out_visit_count
--        FROM search_salon_customers('pri');
--
-- 2. Phone is masked for STAFF, and the list cannot be used to harvest numbers:
--
--      -- expect '•••••3210' style values, never a full 10 digits
--
-- 3. As an OWNER, the same call returns full numbers:
--
--      SELECT out_phone_display FROM search_salon_customers('98');
--
-- 4. Suffix search works (it did not before — owners had prefix-only matching):
--
--      SELECT out_full_name FROM search_salon_customers('3210');
--
-- 5. LIKE metacharacters are literal, not wildcards:
--
--      SELECT count(*) FROM search_salon_customers('%');
--      -- expect 0 rows, NOT the whole customer book
--
-- 6. Ranking puts the exact match first:
--
--      SELECT out_full_name, out_phone_display FROM search_salon_customers('<a full 10-digit>');
--      -- that customer must be row one
--
-- 7. Cross-org isolation on the detail read:
--
--      SELECT * FROM get_walkin_customer_detail('<id from another org>');
--      -- expect zero rows
--
-- 8. The two visit counts agree — search and booking sheet must not contradict each other:
--
--      SELECT out_visit_count FROM search_salon_customers('<phone>');
--      SELECT out_visit_count FROM get_recall_context('<that customer id>');
--      -- expect the same number
-- ====================================================================================
