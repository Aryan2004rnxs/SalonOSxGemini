-- ====================================================================================
-- MIGRATION 044 — TEACHING EIGHT EXISTING FUNCTIONS ABOUT THE NEW ROLE
-- ====================================================================================
-- REQUIRES 041, 042 and 043, in that order.
--
-- 043 added the seat without touching a single existing function body. This file is the
-- other half: the eight places where code that predates RECEPTIONIST would do the wrong
-- thing for it. They are separated from 043 on purpose — every function here is reproduced
-- WHOLE because CREATE OR REPLACE demands it, and a file of full-body rewrites needs
-- reviewing differently from a file of new objects.
--
-- ====================================================================================
-- HOW THESE BODIES WERE PRODUCED — READ THIS BEFORE REVIEWING
-- ====================================================================================
-- Not by hand. Each definition was extracted verbatim from
-- db-snapshot/03b-function-bodies.sql (generated 2026-08-21 from live Postgres, git
-- d36be03c) and each edit applied as an exact string replacement asserted to match exactly
-- once. So every line below is byte-identical to what is currently running EXCEPT the
-- changes listed here, and each one is marked with a `Migration 044:` comment in place:
--
--   upsert_walkin_customer          the four-role whitelist
--   get_walkin_customer_detail      the four-role whitelist
--   get_walkin_customer_retention   the four-role whitelist
--   get_recall_context              the four-role whitelist
--   search_salon_customers          the four-role whitelist + the phone mask set
--   payroll_coverage                who counts as owed a salary
--   create_walkin_bill              who may be a line item's performer
--   get_my_bill_feed                the read horizon
--
-- To review this file, diff it against 03b-function-bodies.sql. Anything that is not one of
-- the marked lines is an error.
--
-- BEFORE YOU RUN THIS: if the snapshot has drifted since it was generated, this file would
-- revert whatever changed those functions. Run `python scripts/snapshot_db.py --check`
-- first.
--
-- ====================================================================================
-- WHY FIVE FUNCTIONS WOULD HAVE REFUSED A RECEPTIONIST OUTRIGHT
-- ====================================================================================
-- Five SECURITY DEFINER functions on the walk-in path authorize with the identical line:
--
--     IF v_role IS NULL OR v_role NOT IN ('OWNER','MANAGER','STAFF','APPRENTICE') THEN
--         RAISE EXCEPTION 'not authorized...'
--
-- That enumerates every role that existed when it was written, so it does not fail closed
-- for a fifth role in the harmless sense — it REFUSES it, and it refuses it on the primary
-- billing path. A receptionist could not identify a walk-in customer, could not search for
-- a returning one, could not open a customer's detail. The seat would be unusable for the
-- job it exists to do.
--
-- All five are replaced with one call to may_reach_customer_records(), defined in Section 1.
-- The point is not brevity: it is that the answer to "who may reach customer records" now
-- lives in ONE place instead of five copies that have to be found and edited together. The
-- next role to be added is a one-line change there rather than a five-file audit.
--
-- ====================================================================================
-- THE TWO THAT WOULD HAVE BEEN QUIETLY WRONG
-- ====================================================================================
-- Neither of these is a refusal. Both would have worked, and produced a wrong answer.
--
--   payroll_coverage listed everybody in the org except an OWNER as somebody owed a
--   salary. A front desk would have appeared in the payroll screen as an unpaid employee
--   with no salary rule, every period, forever.
--
--   create_walkin_bill validated a line's performer by checking only that they hold an
--   active membership. So the desk could be selected as the stylist who performed a
--   service, and would accrue its commission — money attributed to a till.
--
-- Both now ask role_performs_services() (043).
--
-- ⚠️  AND THE ONE THAT NEARLY BECAME AN OUTAGE, RECORDED SO NOBODY "TIDIES" IT BACK.
-- These two exclusions look like the same rule and are not. The first draft of
-- role_performs_services() read `NOT IN ('OWNER','RECEPTIONIST')`, borrowing
-- payroll_coverage's "an owner draws profit, not a salary" — true about pay, false about
-- work. Counted on live data before applying anything:
--
--       performer's role   line items   invoices
--       OWNER                     150        120
--       STAFF                     136         95
--
-- Owners perform MORE services than staff here, because in a small Indian salon the owner
-- IS the senior stylist. That draft would have made create_walkin_bill reject the majority
-- of real bills with "a line is assigned to someone who does not work here" — at every
-- counter, immediately.
--
-- So: role_performs_services() excludes ONLY the desk, and payroll_coverage keeps its own
-- separate `<> 'OWNER'` term for its own separate reason. Section 10 asserts BOTH are
-- present, so collapsing them again fails the migration instead of the salon.
--
-- ====================================================================================
-- AND THE ONE THAT WOULD HAVE UNDONE 043
-- ====================================================================================
-- get_my_bill_feed is SECURITY DEFINER. SECURITY DEFINER bypasses RLS, and therefore
-- bypasses 043's RESTRICTIVE horizon policies completely. FinancePage reads this function,
-- so a DRAWER-scoped desk would have been shown its entire billing history through the
-- ordinary Finance screen while direct queries against `invoices` were correctly limited to
-- today. The policies would have looked applied and leaked anyway.
--
-- It therefore calls the same desk_history_horizon() scalar the policies do. One definition
-- of "how far back may this session look", five enforcement points, no second opinion.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Safe to re-run.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — ONE ANSWER TO "MAY THIS SESSION REACH CUSTOMER RECORDS?"
-- ====================================================================================
-- Replaces five identical copies of a four-role literal list.
--
-- Existing roles keep their exact current answer, deliberately: the ELSE branch is the same
-- list it replaces, so OWNER/MANAGER/STAFF/APPRENTICE behave identically and this migration
-- cannot change customer access for anybody who already had it.
--
-- A sixth role would still be refused, and that IS the intended default for customer data —
-- but it is now refused in one place that a single line widens, rather than in five bodies
-- that must be found, reproduced whole, and edited in step.

CREATE OR REPLACE FUNCTION public.may_reach_customer_records()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
    SELECT CASE
        -- No workspace on this session at all. Note this reads the CLAIM, matching what the
        -- five callers did with current_role_name(): it is a "has context" test, not a
        -- grant, and the grant below is table-read.
        WHEN public.current_role_name() IS NULL THEN false
        -- A desk reaches customers only as far as its own scope allows. NONE means bills
        -- are anonymous.
        WHEN COALESCE(public.current_seat_role()::text, '') = 'RECEPTIONIST'
            THEN public.current_customer_scope() <> 'NONE'
        -- Unchanged from the list this replaces.
        ELSE public.current_role_name() IN ('OWNER', 'MANAGER', 'STAFF', 'APPRENTICE')
    END
$fn$;

COMMENT ON FUNCTION public.may_reach_customer_records() IS
    'May the caller reach customer records at all? One definition, replacing five identical '
    'four-role literal lists that each REFUSED any newly added role on the walk-in billing '
    'path. Existing roles keep their previous answer exactly; a RECEPTIONIST is admitted '
    'unless its customer_scope is NONE. Migration 044.';

REVOKE ALL ON FUNCTION public.may_reach_customer_records() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.may_reach_customer_records() TO authenticated;



-- ====================================================================================
-- SECTION 2 — upsert_walkin_customer
-- ====================================================================================
CREATE OR REPLACE FUNCTION public.upsert_walkin_customer(p_phone text, p_name text DEFAULT NULL::text, p_gender text DEFAULT NULL::text, p_birth_day smallint DEFAULT NULL::smallint, p_birth_month smallint DEFAULT NULL::smallint, p_birth_year smallint DEFAULT NULL::smallint, p_tags text[] DEFAULT NULL::text[], p_recall_date date DEFAULT NULL::date, p_clear_recall boolean DEFAULT false, p_stamp_visit boolean DEFAULT true)
 RETURNS TABLE(out_customer_id uuid, out_is_new boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_org_id     UUID := public.current_org_id();
    v_branch_id  UUID := public.current_branch_id();
    v_role       TEXT := public.current_role_name();
    v_phone      TEXT;
    v_name       TEXT;
    v_gender     customer_gender;
    v_tz         TEXT;
    v_today      DATE;
    v_may_recall BOOLEAN;
    v_customer   RECORD;
    v_existed    BOOLEAN;
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated to an organization.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Billing is open to every working role. APPRENTICE is included here (they bill) and
    -- excluded from recall below (they don't own retention) — deliberately two decisions,
    -- because they are two different questions.
    -- Migration 044: was a literal list of all four roles, which REFUSED any fifth.
    IF NOT public.may_reach_customer_records() THEN
        RAISE EXCEPTION 'not authorized: role % may not record a walk-in',
            COALESCE(v_role, 'none')
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_phone := regexp_replace(COALESCE(p_phone, ''), '\D', '', 'g');
    IF length(v_phone) <> 10 THEN
        RAISE EXCEPTION 'A 10-digit phone number is required (got %).', length(v_phone)
            USING ERRCODE = 'check_violation';
    END IF;

    v_name   := NULLIF(btrim(COALESCE(p_name, '')), '');
    v_gender := CASE
                    WHEN p_gender IS NULL OR btrim(p_gender) = '' THEN NULL
                    WHEN upper(btrim(p_gender)) IN ('MALE','FEMALE','OTHER','UNKNOWN')
                        THEN upper(btrim(p_gender))::customer_gender
                    ELSE NULL   -- an unrecognized value must not clear a stored one
                END;

    -- Retention is not an apprentice's call. Drop the inputs rather than raising: they may
    -- legitimately be billing a client who already has a recall set, and that must succeed
    -- and leave the stored date intact.
    v_may_recall := (v_role <> 'APPRENTICE');

    -- "Today" per the SALON's clock, not the caller's device and not the server's UTC. A
    -- salon open past midnight IST would otherwise stamp last_visit_date a day out.
    SELECT COALESCE(sp.timezone, 'Asia/Kolkata') INTO v_tz
      FROM public.salon_profiles sp
     WHERE sp.branch_id = v_branch_id;
    v_today := (NOW() AT TIME ZONE COALESCE(v_tz, 'Asia/Kolkata'))::date;

    SELECT EXISTS (
        SELECT 1 FROM public.customers
         WHERE org_id = v_org_id AND phone_number = v_phone
    ) INTO v_existed;

    INSERT INTO public.customers AS c (
        org_id, branch_id, phone_number, full_name, gender,
        birth_day, birth_month, birth_year,
        tags, next_callback_date, last_visit_date
    )
    VALUES (
        v_org_id, v_branch_id, v_phone, v_name, COALESCE(v_gender, 'UNKNOWN'),
        p_birth_day, p_birth_month, p_birth_year,
        COALESCE(p_tags, '{}'::text[]),
        CASE WHEN v_may_recall AND NOT p_clear_recall THEN p_recall_date END,
        CASE WHEN p_stamp_visit THEN v_today END
    )
    ON CONFLICT (org_id, phone_number) DO UPDATE SET
        -- Prefer a supplied value, else keep what is stored. Never blank a field because a
        -- form was left empty; a correction still lands because the new value wins when present.
        full_name   = COALESCE(EXCLUDED.full_name, c.full_name),
        gender      = CASE
                          WHEN v_gender IS NULL OR v_gender = 'UNKNOWN' THEN c.gender
                          ELSE v_gender
                      END,
        birth_day   = COALESCE(EXCLUDED.birth_day,   c.birth_day),
        birth_month = COALESCE(EXCLUDED.birth_month, c.birth_month),
        birth_year  = COALESCE(EXCLUDED.birth_year,  c.birth_year),
        tags        = COALESCE(p_tags, c.tags),
        next_callback_date = CASE
                                 WHEN NOT v_may_recall     THEN c.next_callback_date
                                 WHEN p_clear_recall       THEN NULL
                                 WHEN p_recall_date IS NOT NULL THEN p_recall_date
                                 ELSE c.next_callback_date
                             END,
        last_visit_date = CASE
                              WHEN p_stamp_visit THEN v_today
                              ELSE c.last_visit_date
                          END
    RETURNING c.id INTO v_customer;

    RETURN QUERY SELECT v_customer.id, NOT v_existed;
END;
$function$;


-- ====================================================================================
-- SECTION 3 — get_walkin_customer_detail
-- ====================================================================================
CREATE OR REPLACE FUNCTION public.get_walkin_customer_detail(p_customer_id uuid)
 RETURNS TABLE(out_phone_number text, out_full_name text, out_gender text, out_birth_day smallint, out_birth_month smallint, out_birth_year smallint, out_tags text[], out_recall_date date, out_visit_count integer, out_last_visit_date date)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_org_id UUID := public.current_org_id();
    v_role   TEXT := public.current_role_name();
    v_tz     TEXT;
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated to an organization.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Migration 044: was a literal list of all four roles, which REFUSED any fifth.
    IF NOT public.may_reach_customer_records() THEN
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
$function$;


-- ====================================================================================
-- SECTION 4 — get_walkin_customer_retention
-- ====================================================================================
CREATE OR REPLACE FUNCTION public.get_walkin_customer_retention(p_customer_id uuid)
 RETURNS TABLE(out_tags text[], out_recall_date date)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_org_id UUID := public.current_org_id();
    v_role   TEXT := public.current_role_name();
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated to an organization.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Migration 044: was a literal list of all four roles, which REFUSED any fifth.
    IF NOT public.may_reach_customer_records() THEN
        RAISE EXCEPTION 'not authorized' USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- org_id from the JWT, never from the caller: a customer id from another org returns
    -- zero rows rather than leaking anything.
    RETURN QUERY
    SELECT COALESCE(c.tags, '{}'::text[]), c.next_callback_date
      FROM public.customers c
     WHERE c.id = p_customer_id
       AND c.org_id = v_org_id;
END;
$function$;


-- ====================================================================================
-- SECTION 5 — get_recall_context
-- ====================================================================================
CREATE OR REPLACE FUNCTION public.get_recall_context(p_customer_id uuid, p_visit_limit integer DEFAULT 6)
 RETURNS TABLE(out_visit_count integer, out_last_visit_date date, out_suggested_days integer, out_interval_basis text, out_suggested_services jsonb, out_recent_visits jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
    -- Migration 044: was a literal list of all four roles, which REFUSED any fifth.
    IF NOT public.may_reach_customer_records() THEN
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
$function$;


-- ====================================================================================
-- SECTION 6 — search_salon_customers (whitelist + mask set)
-- ====================================================================================
CREATE OR REPLACE FUNCTION public.search_salon_customers(p_query text, p_limit integer DEFAULT 8)
 RETURNS TABLE(out_customer_id uuid, out_full_name text, out_phone_display text, out_phone_last4 text, out_visit_count integer, out_last_visit_date date, out_tags text[])
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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

    -- Migration 044: was a literal list of all four roles, which REFUSED any fifth.
    IF NOT public.may_reach_customer_records() THEN
        RAISE EXCEPTION 'not authorized' USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Migration 044: a FULL-scoped desk sees real numbers; a SEARCH-scoped one is
    -- masked exactly like a stylist. Masking is the whole reason a receptionist can be
    -- given search without being handed the salon's phone book.
    v_unmasked := v_role IN ('OWNER', 'MANAGER')
                  OR (v_role = 'RECEPTIONIST'
                      AND public.current_customer_scope() = 'FULL');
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
$function$;


-- ====================================================================================
-- SECTION 7 — payroll_coverage (who is owed a salary)
-- ====================================================================================
CREATE OR REPLACE FUNCTION public.payroll_coverage(p_from date DEFAULT NULL::date, p_to date DEFAULT NULL::date)
 RETURNS TABLE(user_id uuid, full_name text, role text, has_rule boolean, first_uncovered date, last_uncovered date, uncovered_days integer, covered_runs integer, last_finalised_to date)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_org_id UUID := public.current_org_id();
    v_role   TEXT := public.current_role_name();
    v_from   DATE;
    v_to     DATE;
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'NO CONTEXT: call set_user_context() first.';
    END IF;
    IF v_role NOT IN ('OWNER', 'MANAGER') THEN
        RAISE EXCEPTION 'ACCESS DENIED: payroll coverage is for owners and managers.';
    END IF;

    v_to   := COALESCE(p_to, (NOW() AT TIME ZONE public.org_timezone(v_org_id, public.current_branch_id()))::date);
    -- Default window starts at the first bill anybody raised, so "never paid" shows up as what
    -- it is rather than as an empty result.
    v_from := COALESCE(p_from, (
        SELECT LEAST(
            COALESCE(MIN(i.created_at)::date, v_to),
            v_to
        ) FROM public.invoices i WHERE i.org_id = v_org_id
    ), v_to);

    RETURN QUERY
    WITH people AS (
        SELECT m.user_id, u.full_name, m.role::text AS role
          FROM public.memberships m
          JOIN public.users u ON u.id = m.user_id
         WHERE m.org_id = v_org_id AND m.is_active
           -- An owner draws profit, not a salary. Excluded here rather than listed with an empty
           -- result the screen then has to explain.
           AND m.role::text <> 'OWNER'
           -- Migration 044: the OWNER exclusion above was the ONLY filter, so a front desk
           -- would have appeared here every period as an employee with no salary rule.
           --
           -- Kept as a SEPARATE term rather than folded into the predicate, because the two
           -- exclusions are different questions and collapsing them broke billing in draft:
           -- role_performs_services() is about who does the WORK, and owners do more of it
           -- than staff (150 line items vs 136, measured). It excludes only the desk. An
           -- owner is left out of this report for the unrelated reason above.
           AND public.role_performs_services(m.role)
    ),
    runs AS (
        SELECT r.user_id,
               count(*)::int AS covered_runs,
               max(r.period_to) AS last_to,
               -- The finalised days, as a single range set.
               range_agg(daterange(r.period_from, r.period_to, '[]')) AS covered
          FROM public.payroll_runs r
         WHERE r.org_id = v_org_id AND r.status IN ('FINALISED', 'PAID')
         GROUP BY r.user_id
    ),
    gaps AS (
        SELECT p.user_id,
               -- What is NOT covered inside the window.
               -- datemultirange(), not multirange(): the constructor is per range type.
               COALESCE(
                   datemultirange(daterange(v_from, v_to, '[]'))
                       - COALESCE(rn.covered, '{}'::datemultirange),
                   datemultirange(daterange(v_from, v_to, '[]'))
               ) AS uncovered
          FROM people p LEFT JOIN runs rn ON rn.user_id = p.user_id
    )
    SELECT p.user_id,
           p.full_name,
           p.role,
           EXISTS (SELECT 1 FROM public.staff_salary_rules sr WHERE sr.user_id = p.user_id) AS has_rule,
           CASE WHEN isempty(g.uncovered) THEN NULL ELSE lower(g.uncovered) END AS first_uncovered,
           CASE WHEN isempty(g.uncovered) THEN NULL ELSE upper(g.uncovered) - 1 END AS last_uncovered,
           CASE WHEN isempty(g.uncovered) THEN 0
                ELSE (SELECT COALESCE(SUM(upper(x) - lower(x)), 0)::int
                        FROM unnest(g.uncovered) AS x) END AS uncovered_days,
           COALESCE(rn.covered_runs, 0) AS covered_runs,
           rn.last_to AS last_finalised_to
      FROM people p
      JOIN gaps g ON g.user_id = p.user_id
      LEFT JOIN runs rn ON rn.user_id = p.user_id
     ORDER BY uncovered_days DESC, p.full_name;
END;
$function$;


-- ====================================================================================
-- SECTION 8 — create_walkin_bill (who may perform a service)
-- ====================================================================================
CREATE OR REPLACE FUNCTION public.create_walkin_bill(p_invoice_id uuid, p_lines jsonb, p_payments jsonb, p_discount_amount numeric DEFAULT 0, p_customer_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_org_id     UUID := public.current_org_id();
    v_branch_id  UUID := public.current_branch_id();
    v_user_id    UUID := auth.uid();
    v_subtotal   NUMERIC(12,2);
    v_discount   NUMERIC(12,2);
    v_total      NUMERIC(12,2);
    v_paid       NUMERIC(12,2);
    v_line_count INTEGER;
    v_existing   RECORD;
BEGIN
    -- ── Context ──────────────────────────────────────────────────────────────────────
    IF v_org_id IS NULL OR v_user_id IS NULL THEN
        RAISE EXCEPTION 'NO CONTEXT: call set_user_context() first.';
    END IF;
    IF v_branch_id IS NULL THEN
        RAISE EXCEPTION 'NO BRANCH: pick a shop before billing.';
    END IF;
    IF p_invoice_id IS NULL THEN
        RAISE EXCEPTION 'INVALID REQUEST: p_invoice_id is required (the app generates it).';
    END IF;

    -- ── Idempotent retry ─────────────────────────────────────────────────────────────
    SELECT id, total_amount, org_id INTO v_existing
      FROM public.invoices WHERE id = p_invoice_id;

    IF v_existing.id IS NOT NULL THEN
        IF v_existing.org_id <> v_org_id THEN
            RAISE EXCEPTION 'CONFLICT: that invoice id already exists.';
        END IF;
        RETURN jsonb_build_object(
            'success',      true,
            'idempotent',   true,
            'invoice_id',   v_existing.id,
            'total_amount', v_existing.total_amount
        );
    END IF;

    -- ── Validate the lines ───────────────────────────────────────────────────────────
    IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
        RAISE EXCEPTION 'INVALID REQUEST: a bill needs at least one service.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM jsonb_to_recordset(p_lines) AS x(item_name TEXT, unit_price NUMERIC)
         WHERE COALESCE(btrim(x.item_name), '') = ''
            OR x.unit_price IS NULL
            OR x.unit_price < 0
    ) THEN
        RAISE EXCEPTION 'INVALID REQUEST: every line needs a name and a price of zero or more.';
    END IF;

    -- NEW (032): every line must name a stylist. No silent fallback to the biller — see the
    -- section header. Text check before the UUID cast, like the payment_method check below.
    IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_lines) AS p
         WHERE COALESCE(btrim(p.value ->> 'staff_user_id'), '') = ''
    ) THEN
        RAISE EXCEPTION
            'INVALID REQUEST: every line needs a stylist. Pay is attributed to whoever '
            'PERFORMED the service, so this cannot be guessed.';
    END IF;

    IF EXISTS (
        SELECT 1
          FROM jsonb_to_recordset(p_lines) AS x(staff_user_id UUID)
         WHERE x.staff_user_id IS NOT NULL
           AND NOT EXISTS (
                SELECT 1 FROM public.memberships m
                 WHERE m.user_id = x.staff_user_id
                   AND m.org_id = v_org_id
                   AND m.is_active
                   -- Migration 044: membership alone was enough, so a front desk seat
                   -- could be named as the performer of a haircut and accrue its
                   -- commission. Pay follows whoever did the work.
                   AND public.role_performs_services(m.role)
               )
    ) THEN
        RAISE EXCEPTION 'INVALID REQUEST: a line is assigned to someone who does not work here.';
    END IF;

    -- ── Validate the payments ────────────────────────────────────────────────────────
    IF p_payments IS NULL OR jsonb_typeof(p_payments) <> 'array' OR jsonb_array_length(p_payments) = 0 THEN
        RAISE EXCEPTION 'INVALID REQUEST: a bill needs at least one payment.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_payments) AS p
         WHERE COALESCE(p.value ->> 'payment_method', '')
                   NOT IN ('CASH', 'UPI', 'CARD', 'WALLET')
    ) THEN
        RAISE EXCEPTION 'INVALID REQUEST: payment method must be CASH, UPI, CARD or WALLET.';
    END IF;

    -- ── The arithmetic, done here and not in the browser ─────────────────────────────
    SELECT
        COALESCE(SUM(
            GREATEST(COALESCE(x.quantity, 1), 1) * x.unit_price
                - COALESCE(x.line_discount_amount, 0)
        ), 0),
        count(*)
      INTO v_subtotal, v_line_count
      FROM jsonb_to_recordset(p_lines) AS x(
            unit_price NUMERIC, quantity INTEGER, line_discount_amount NUMERIC);

    v_discount := round(GREATEST(COALESCE(p_discount_amount, 0), 0), 2);
    v_subtotal := round(v_subtotal, 2);

    IF v_discount > v_subtotal THEN
        RAISE EXCEPTION 'INVALID REQUEST: discount (%) is more than the bill (%).',
            v_discount, v_subtotal;
    END IF;

    v_total := round(GREATEST(v_subtotal - v_discount, 0), 2);

    SELECT round(COALESCE(SUM(x.amount), 0), 2) INTO v_paid
      FROM jsonb_to_recordset(p_payments) AS x(amount NUMERIC);

    -- Still exact, and still safe under INCLUSIVE tax: the reapportion trigger carves tax OUT
    -- of these amounts rather than adding it on, so v_total is what the customer pays either
    -- way and this assertion is unaffected by whether tax is switched on.
    IF v_paid <> v_total THEN
        RAISE EXCEPTION
            'PAYMENT MISMATCH: collected % but the bill is %. Split payments must add up exactly.',
            v_paid, v_total;
    END IF;

    -- ── Write ────────────────────────────────────────────────────────────────────────
    -- tax_amount and tax_mode are left to reapportion_invoice(), which the line-insert trigger
    -- fires below. tax_mode stays NULL here so that function knows this bill is unstamped and
    -- may resolve it from current settings — the one and only time that resolution happens.
    INSERT INTO public.invoices (
        id, org_id, branch_id, customer_id,
        subtotal_amount, discount_amount, tax_amount, total_amount,
        status, created_by_user_id
    ) VALUES (
        p_invoice_id,
        v_org_id,               -- from claims, never the payload
        v_branch_id,            -- ditto
        p_customer_id,
        v_subtotal, v_discount, 0.00, v_total,
        'COMPLETED',
        v_user_id
    );

    INSERT INTO public.invoice_line_items (
        invoice_id, catalog_item_id, item_name, staff_user_id,
        quantity, unit_price, line_discount_amount
    )
    SELECT
        p_invoice_id,
        x.catalog_item_id,
        btrim(x.item_name),
        x.staff_user_id,        -- validated non-null above; never defaulted to the biller
        GREATEST(COALESCE(x.quantity, 1), 1),
        x.unit_price,
        COALESCE(x.line_discount_amount, 0)
      FROM jsonb_to_recordset(p_lines) AS x(
            catalog_item_id UUID,
            item_name TEXT,
            staff_user_id UUID,
            unit_price NUMERIC,
            quantity INTEGER,
            line_discount_amount NUMERIC);

    INSERT INTO public.invoice_payments (invoice_id, payment_method, amount)
    SELECT p_invoice_id, x.payment_method, x.amount
      FROM jsonb_to_recordset(p_payments) AS x(
            payment_method public.payment_method, amount NUMERIC)
     WHERE x.amount > 0;

    RETURN jsonb_build_object(
        'success',         true,
        'idempotent',      false,
        'invoice_id',      p_invoice_id,
        'subtotal_amount', v_subtotal,
        'discount_amount', v_discount,
        'total_amount',    v_total,
        'line_count',      v_line_count
    );
END;
$function$;


-- ====================================================================================
-- SECTION 9 — get_my_bill_feed (the SECURITY DEFINER bypass)
-- ====================================================================================
CREATE OR REPLACE FUNCTION public.get_my_bill_feed(p_from timestamp with time zone, p_to timestamp with time zone, p_status text DEFAULT NULL::text, p_limit integer DEFAULT 500)
 RETURNS TABLE(id uuid, org_id uuid, branch_id uuid, created_at timestamp with time zone, status text, total_amount numeric, subtotal_amount numeric, discount_amount numeric, tax_amount numeric, is_edited boolean, last_edited_at timestamp with time zone, customer_name text, customer_phone text, i_raised_it boolean, my_share numeric, line_items jsonb, payments jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_uid    UUID := auth.uid();
    v_org    UUID := public.current_org_id();
    v_branch UUID := public.current_branch_id();
    v_plan   TEXT;
BEGIN
    -- Refuse rather than return an empty set. "You have no bills" and "you are not signed in"
    -- are different statements, and only one of them is ever true of a working session.
    IF v_uid IS NULL OR v_org IS NULL THEN
        RAISE EXCEPTION 'ACCESS DENIED: no active workspace on this session.';
    END IF;

    -- Read from the branch row, never the JWT claim: a token minted before an upgrade is
    -- valid for up to 48 hours and would otherwise carry the old plan with it.
    v_plan := public.current_plan_code();

    RETURN QUERY
    WITH mine AS (
        SELECT i.id, i.org_id, i.branch_id, i.customer_id, i.created_at,
               i.status, i.total_amount, i.subtotal_amount, i.discount_amount, i.tax_amount,
               i.is_edited, i.last_edited_at,
               (i.created_by_user_id = v_uid) AS raised
          FROM public.invoices i
         WHERE i.org_id = v_org
           -- Branch-scoped for everyone, matching what Invoices_Select does to every role
           -- below OWNER. An owner reading this function gets their active branch, which is
           -- what the header above them already says they are looking at.
           AND (v_branch IS NULL OR i.branch_id = v_branch)
           -- A draft is not a transaction. The nested query this replaces let drafts through
           -- when the status filter was "All", which is how a ₹0 row with no payment tag
           -- occasionally appeared in the ledger.
           AND i.status::TEXT <> 'DRAFT'
           AND i.created_at >= p_from
           -- Migration 044: this function is SECURITY DEFINER, so it does NOT inherit
           -- 043's restrictive horizon policies on invoices. Without this term a
           -- DRAWER-scoped desk could read its whole billing history through the
           -- Finance screen, which is exactly what the policies exist to prevent.
           AND ((SELECT public.desk_history_horizon()) IS NULL
                OR i.created_at >= (SELECT public.desk_history_horizon()))
           AND i.created_at <= p_to
           AND (p_status IS NULL OR i.status::TEXT = p_status)
           AND (
                 i.created_by_user_id = v_uid
                 -- The whole point of this migration.
                 OR EXISTS (
                     SELECT 1 FROM public.invoice_line_items li
                      WHERE li.invoice_id = i.id
                        AND li.staff_user_id = v_uid
                 )
               )
         ORDER BY i.created_at DESC
         LIMIT GREATEST(COALESCE(p_limit, 500), 1)
    )
    SELECT
        m.id,
        m.org_id,
        m.branch_id,
        m.created_at,
        m.status::TEXT,
        m.total_amount,
        m.subtotal_amount,
        m.discount_amount,
        m.tax_amount,
        COALESCE(m.is_edited, FALSE),
        m.last_edited_at,
        -- See the header: this function bypasses 027's plan gate on customers, so it
        -- re-asserts it here.
        CASE WHEN v_plan = 'BILLING_ONLY' THEN NULL ELSE c.full_name END,
        CASE WHEN m.raised AND v_plan <> 'BILLING_ONLY' THEN c.phone_number ELSE NULL END,
        m.raised,
        COALESCE(li.my_value, 0),
        COALESCE(li.rows_json, '[]'::JSONB),
        COALESCE(pay.rows_json, '[]'::JSONB)
      FROM mine m
      LEFT JOIN public.customers c ON c.id = m.customer_id
      LEFT JOIN LATERAL (
          SELECT
              jsonb_agg(
                  jsonb_build_object(
                      'id',                   x.id,
                      'catalog_item_id',      x.catalog_item_id,
                      'item_name',            x.item_name,
                      'staff_user_id',        x.staff_user_id,
                      'staff_name',           x.staff_name,
                      'unit_price',           x.unit_price,
                      'quantity',             x.quantity,
                      'line_discount_amount', x.line_discount_amount,
                      'commission_earned',    x.commission_earned,
                      'is_mine',              x.is_mine
                  ) ORDER BY x.created_at
              )                                             AS rows_json,
              SUM(CASE WHEN x.is_mine THEN x.line_value ELSE 0 END) AS my_value
            FROM (
                SELECT
                    l.id, l.catalog_item_id, l.item_name, l.staff_user_id,
                    u.full_name                                  AS staff_name,
                    l.unit_price,
                    COALESCE(l.quantity, 1)                      AS quantity,
                    COALESCE(l.line_discount_amount, 0)          AS line_discount_amount,
                    COALESCE(l.commission_earned, 0)             AS commission_earned,
                    (l.staff_user_id = v_uid)                    AS is_mine,
                    l.created_at,
                    -- IDENTICAL to get_staff_earnings (028:378), stylist.py:61, services.py:21,
                    -- compiler.py:198 and salary.ts:127 — qty x price - line_discount, bill
                    -- discount not apportioned. That is deliberate and it is NOT the right
                    -- formula: migration 032's line_economics view is. It is written this way
                    -- so the figure in Finance and the figure on "My pay" agree TODAY. When the
                    -- 032 sweep repoints those six sites at line_economics.commission_base,
                    -- this is the seventh and must move in the same commit.
                    (COALESCE(l.quantity, 1) * l.unit_price
                        - COALESCE(l.line_discount_amount, 0))   AS line_value
                  FROM public.invoice_line_items l
                  LEFT JOIN public.users u ON u.id = l.staff_user_id
                 WHERE l.invoice_id = m.id
                   -- Their own work always; everyone else's only on a bill they raised.
                   AND (m.raised OR l.staff_user_id = v_uid)
            ) x
      ) li ON TRUE
      LEFT JOIN LATERAL (
          SELECT jsonb_agg(
                     jsonb_build_object('id', p.id, 'payment_method', p.payment_method, 'amount', p.amount)
                 ) AS rows_json
            FROM public.invoice_payments p
           WHERE p.invoice_id = m.id
      ) pay ON m.raised   -- not raised → no payment rows at all
     ORDER BY m.created_at DESC;
END;
$function$;



-- ====================================================================================
-- SECTION 10 — VERIFY
-- ====================================================================================

DO $$
DECLARE
    fn   TEXT;
    v_src TEXT;
    v_bad TEXT[] := ARRAY[]::TEXT[];
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'may_reach_customer_records'
    ) THEN
        RAISE EXCEPTION 'Migration 044 FAILED: may_reach_customer_records() missing';
    END IF;

    -- Not one of the five may still carry its own copy of the literal list.
    FOREACH fn IN ARRAY ARRAY[
        'upsert_walkin_customer', 'get_walkin_customer_detail',
        'get_walkin_customer_retention', 'get_recall_context', 'search_salon_customers'
    ] LOOP
        SELECT string_agg(pg_get_functiondef(p.oid), E'\n') INTO v_src
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = fn;

        IF v_src LIKE '%NOT IN (''OWNER'', ''MANAGER'', ''STAFF'', ''APPRENTICE'')%' THEN
            v_bad := array_append(v_bad, fn);
        END IF;
        IF v_src NOT LIKE '%may_reach_customer_records%' THEN
            v_bad := array_append(v_bad, fn || ' (no helper call)');
        END IF;
    END LOOP;

    IF array_length(v_bad, 1) > 0 THEN
        RAISE EXCEPTION
            'Migration 044 FAILED: these still refuse a fifth role, or never got the '
            'helper: %', array_to_string(v_bad, ', ');
    END IF;

    -- payroll_coverage must no longer decide by "is not an owner".
    SELECT pg_get_functiondef(p.oid) INTO v_src
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'payroll_coverage';
    -- The OWNER exclusion must SURVIVE (an owner draws profit, not a salary) and the desk
    -- exclusion must be ADDED alongside it. Asserting both, because an earlier draft
    -- replaced the first with the second and that combination would have refused most bills.
    IF v_src NOT LIKE '%m.role::text <> ''OWNER''%' THEN
        RAISE EXCEPTION
            'Migration 044 FAILED: payroll_coverage lost its OWNER exclusion; owners would '
            'now be listed as owed a salary.';
    END IF;
    IF v_src NOT LIKE '%role_performs_services%' THEN
        RAISE EXCEPTION 'Migration 044 FAILED: payroll_coverage does not call role_performs_services()';
    END IF;

    -- create_walkin_bill must check the performer's role, not just their membership.
    SELECT pg_get_functiondef(p.oid) INTO v_src
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'create_walkin_bill';
    IF v_src NOT LIKE '%role_performs_services%' THEN
        RAISE EXCEPTION
            'Migration 044 FAILED: create_walkin_bill would still accept a front desk as '
            'the performer of a service.';
    END IF;

    -- get_my_bill_feed must honour the horizon, or 043's policies are decorative.
    SELECT pg_get_functiondef(p.oid) INTO v_src
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'get_my_bill_feed';
    IF v_src NOT LIKE '%desk_history_horizon%' THEN
        RAISE EXCEPTION
            'Migration 044 FAILED: get_my_bill_feed does not apply desk_history_horizon(). '
            'It is SECURITY DEFINER, so it bypasses 043''s policies and the Finance screen '
            'would show a DRAWER seat its whole history.';
    END IF;

    -- Regression guard: the helper must answer identically to the list it replaced, for a
    -- session with no claims (the service role). Both are false-ish there.
    IF public.may_reach_customer_records() THEN
        RAISE EXCEPTION
            'Migration 044 FAILED: may_reach_customer_records() returned true for a session '
            'with no role claim. It must require a workspace.';
    END IF;

    RAISE NOTICE 'Migration 044 OK — 5 whitelists centralised, payroll and performer '
                 'predicates fixed, the SECURITY DEFINER horizon bypass closed.';
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECKS (REAL SESSIONS ONLY — the SQL editor bypasses RLS)
-- ====================================================================================
-- 0) THE REGRESSION CHECK, and it is the important one. This file rewrote eight live
--    function bodies, five of them on the billing path. As STAFF, then MANAGER, then
--    OWNER, on a FULL branch:
--      * search for a customer by name and by phone — STAFF must still see a MASKED number
--        and OWNER/MANAGER an unmasked one
--      * ring up a walk-in for a new customer (upsert_walkin_customer)
--      * open a customer's detail and their retention panel
--      * open Finance (get_my_bill_feed) and confirm the same rows as before
--      * open the payroll screen and confirm the same list of people as before
--    Any difference here is a transcription failure, not a feature.
--
-- 1) A receptionist can now do the job. As a DRAWER/SEARCH desk seat:
--      SELECT * FROM public.search_salon_customers('9876');   -- rows, phone MASKED
--      -- then ring up a walk-in end to end. Before 044 this raised 'not authorized'.
--
-- 2) Scope actually gates it. As OWNER set that seat's customer_scope = 'NONE', have the
--    desk sign in again:
--      SELECT * FROM public.search_salon_customers('9876');   -- expect: not authorized
--    Set it to 'FULL' and confirm the phone number comes back UNMASKED.
--
-- 3) The desk is not a stylist:
--      SELECT * FROM public.payroll_coverage();   -- as OWNER: no row for the desk seat
--    and through the UI, attempt a bill naming the desk as the performer:
--      -- expect: 'a line is assigned to someone who does not work here.'
--
-- 4) The horizon holds through the RPC as well as the policies. As a DRAWER seat with
--    yesterday's bills present:
--      SELECT count(*) FROM public.get_my_bill_feed(now() - interval '30 days', now());
--      -- expect: today's bills only
--    Set finance_scope = 'BRANCH', re-authenticate, and confirm history appears.
--
-- 5) Re-run this whole file. It must succeed and change nothing.
-- ====================================================================================
