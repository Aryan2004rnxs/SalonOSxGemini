-- ====================================================================================
-- MIGRATION 018 — STAFF CAN BILL AGAIN  (upsert_walkin_customer)
-- ====================================================================================
-- THE OUTAGE THIS FIXES
-- ====================================================================================
-- NewWalkInPage.tsx bills by upserting the customer first:
--
--     .upsert({...}, { onConflict: 'org_id, phone_number' })
--
-- For a RETURNING customer that compiles to INSERT ... ON CONFLICT DO UPDATE, and Postgres
-- evaluates the UPDATE policy on the conflict path. The only UPDATE policy on customers is
-- "Owners and Managers can edit customers", so a STAFF or APPRENTICE session gets 42501
-- permission denied. That throws out of upsertCustomerAndNote() before the invoice INSERT is
-- ever reached — so no invoice, no line items, no payment.
--
-- A NEW customer works fine (no conflict -> plain INSERT, allowed by "Anyone can create a
-- customer"), which is why this reads as flaky rather than broken: staff can bill a
-- first-time walk-in and nothing else. `last_visit_date` is written on every checkout, so the
-- UPDATE path is unavoidable for anyone who has ever visited before.
--
-- Note this is NOT caused by the recall fields. next_callback_date and tags are ordinary
-- columns in that upsert; removing them would not fix billing.
--
-- ====================================================================================
-- WHY AN RPC AND NOT A LOOSER POLICY
-- ====================================================================================
-- "Let STAFF update customers" would hand every stylist blanket UPDATE on the org's whole
-- customer book — including columns this flow has no business touching. The write staff
-- actually need is narrow and well-defined: identify-or-create one customer by phone and
-- stamp their visit.
--
-- So: SECURITY DEFINER, org/branch/role read from the JWT (never accepted from the client),
-- and the table policies left exactly as they are. Same shape as search_walkin_customer,
-- which is already how staff read customers they cannot SELECT directly.
--
-- ====================================================================================
-- NULL MEANS "DON'T TOUCH" — AND WHY THAT MATTERS
-- ====================================================================================
-- The client's upsert sent every column unconditionally, so a blank field OVERWROTE stored
-- data. Three live data-loss bugs came from that:
--
--   1. Staff never load a returning customer's recall/tags at all. The recovery query in
--      NewWalkInPage.tsx is guarded by `next_callback_date === undefined`, but the staff
--      search path maps that field to null, so the guard can never be true. The blank state
--      was then written back, clearing both.
--   2. Leaving the name box empty on a known customer nulled their stored name.
--   3. Not touching the birthday modal cleared their stored birthday, and gender fell back
--      to 'UNKNOWN'.
--
-- Here every optional parameter defaults to NULL and NULL means "leave the stored value
-- alone". Clearing is therefore always explicit and never a side effect of a blank form:
-- p_clear_recall is the only way to remove a recall date. This makes the fix hold at the
-- data layer even while the client's own state bugs are still being untangled.
--
-- ====================================================================================
-- APPRENTICE
-- ====================================================================================
-- Apprentices bill but do not book (migration 008 already excludes them from
-- create_booking) and do not own client retention. Two rules follow:
--
--   • Recall is ignored for them — not rejected. An apprentice billing a client who already
--     has a recall date must not error, and must not erase it. p_recall_date and
--     p_clear_recall are simply dropped, so the stored value survives untouched.
--   • Their billing volume is capped server-side by the trigger in SECTION 2. The client
--     also caps them, but a client-side limit is a speed bump — anyone who opens devtools
--     can call PostgREST directly. The number that actually holds is this one.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Requires 002d (require_branch_role).
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — upsert_walkin_customer()
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.upsert_walkin_customer(
    p_phone         TEXT,
    p_name          TEXT    DEFAULT NULL,
    p_gender        TEXT    DEFAULT NULL,
    p_birth_day     SMALLINT DEFAULT NULL,
    p_birth_month   SMALLINT DEFAULT NULL,
    p_birth_year    SMALLINT DEFAULT NULL,
    p_tags          TEXT[]  DEFAULT NULL,   -- NULL = leave stored tags alone
    p_recall_date   DATE    DEFAULT NULL,   -- NULL = leave stored recall alone
    p_clear_recall  BOOLEAN DEFAULT FALSE,  -- the ONLY way to remove a recall date
    p_stamp_visit   BOOLEAN DEFAULT TRUE    -- FALSE while editing a draft, so resuming a
                                            -- draft doesn't re-stamp last_visit_date
)
RETURNS TABLE (
    out_customer_id UUID,
    out_is_new      BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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
    IF v_role IS NULL OR v_role NOT IN ('OWNER', 'MANAGER', 'STAFF', 'APPRENTICE') THEN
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
$$;

COMMENT ON FUNCTION public.upsert_walkin_customer(TEXT, TEXT, TEXT, SMALLINT, SMALLINT, SMALLINT, TEXT[], DATE, BOOLEAN, BOOLEAN) IS
    'Identify-or-create a walk-in customer and stamp their visit. The write path staff use '
    'at billing, since customers.UPDATE is OWNER/MANAGER-only. org/branch/role come from the '
    'JWT, never the client. NULL parameters leave stored values untouched; p_clear_recall is '
    'the only way to remove a recall date. Recall inputs are ignored for APPRENTICE.';

REVOKE ALL ON FUNCTION public.upsert_walkin_customer(TEXT, TEXT, TEXT, SMALLINT, SMALLINT, SMALLINT, TEXT[], DATE, BOOLEAN, BOOLEAN)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_walkin_customer(TEXT, TEXT, TEXT, SMALLINT, SMALLINT, SMALLINT, TEXT[], DATE, BOOLEAN, BOOLEAN)
    TO authenticated;


-- ====================================================================================
-- SECTION 1b — get_walkin_customer_retention()
-- ====================================================================================
-- Staff cannot SELECT customers (that policy is OWNER/MANAGER-only), and
-- search_walkin_customer does not return tags or next_callback_date. So a stylist opening a
-- returning client had no way to SEE the recall and tags already on file.
--
-- That is not just a display gap. Editing state you cannot read is destructive by
-- construction: toggling one tag would submit a one-element array that replaces whatever was
-- stored. The client currently protects itself by refusing to send retention data it never
-- loaded — which means staff recall silently does nothing.
--
-- Reading is the narrower fix. Two fields, one customer, scoped to the caller's own org.
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.get_walkin_customer_retention(p_customer_id UUID)
RETURNS TABLE (
    out_tags          TEXT[],
    out_recall_date   DATE
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_org_id UUID := public.current_org_id();
    v_role   TEXT := public.current_role_name();
BEGIN
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated to an organization.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_role IS NULL OR v_role NOT IN ('OWNER', 'MANAGER', 'STAFF', 'APPRENTICE') THEN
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
$$;

COMMENT ON FUNCTION public.get_walkin_customer_retention(UUID) IS
    'Read one customer''s tags + recall date for the billing screen. Exists so staff can see '
    'retention state they cannot SELECT — editing state you cannot read silently destroys it.';

REVOKE ALL ON FUNCTION public.get_walkin_customer_retention(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_walkin_customer_retention(UUID) TO authenticated;


-- ====================================================================================
-- SECTION 2 — APPRENTICE BILLING CEILING (server-side)
-- ====================================================================================
-- A BEFORE INSERT trigger rather than an RLS policy, for two reasons: it can raise a message
-- that says what happened ("daily limit reached") instead of RLS's silent zero-rows, and the
-- limit lives in one readable place instead of inside a WITH CHECK subquery.
--
-- SECURITY DEFINER because the count must be accurate. Under the caller's own RLS an
-- apprentice sees only invoices where created_by_user_id = auth.uid(), which happens to be
-- what we count — but relying on a SELECT policy to make a limit correct is the kind of
-- coupling that breaks silently when someone edits the policy.
--
-- Counts every invoice they open today, DRAFT included: creating drafts is the same access
-- we are bounding. Cancelled/void rows are not excluded, so the cap cannot be recycled by
-- voiding.
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.enforce_apprentice_invoice_limit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    -- Deliberately a constant, not a settings column: one number, one place, no new UI to
    -- build for a limit nobody has asked to tune yet. Promote it to branch settings the
    -- first time an owner actually wants a different value.
    v_limit  CONSTANT INTEGER := 20;
    v_role   TEXT := public.current_role_name();
    v_tz     TEXT;
    v_today  DATE;
    v_count  INTEGER;
BEGIN
    -- Service role (no JWT claims) and every other role pass straight through.
    IF v_role IS DISTINCT FROM 'APPRENTICE' THEN
        RETURN NEW;
    END IF;

    SELECT COALESCE(sp.timezone, 'Asia/Kolkata') INTO v_tz
      FROM public.salon_profiles sp
     WHERE sp.branch_id = NEW.branch_id;
    v_today := (NOW() AT TIME ZONE COALESCE(v_tz, 'Asia/Kolkata'))::date;

    SELECT count(*)::int INTO v_count
      FROM public.invoices i
     WHERE i.created_by_user_id = NEW.created_by_user_id
       AND (i.created_at AT TIME ZONE COALESCE(v_tz, 'Asia/Kolkata'))::date = v_today;

    IF v_count >= v_limit THEN
        RAISE EXCEPTION
            'Daily billing limit reached (% bills). Ask a manager to take over this bill.', v_limit
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.enforce_apprentice_invoice_limit() IS
    'Caps how many invoices an APPRENTICE can open per salon-local day. The enforceable half '
    'of the apprentice limit — the client-side cap is a UX affordance and is bypassable.';

DROP TRIGGER IF EXISTS trg_apprentice_invoice_limit ON public.invoices;
CREATE TRIGGER trg_apprentice_invoice_limit
    BEFORE INSERT ON public.invoices
    FOR EACH ROW EXECUTE FUNCTION public.enforce_apprentice_invoice_limit();


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- As a STAFF member, against a customer who already exists (this is the case that was
-- returning 42501 and killing the bill):
--
--   SELECT * FROM upsert_walkin_customer('9876543210', 'Priya');
--   -- expect one row, out_is_new = false
--
-- Confirm nothing was clobbered by the blank fields in that call:
--
--   SELECT full_name, gender, birth_day, tags, next_callback_date, last_visit_date
--     FROM customers WHERE phone_number = '9876543210';
--   -- expect the stored name/gender/birthday/tags/recall intact, last_visit_date = today
--
-- As an APPRENTICE, against a customer who has a recall date set:
--
--   SELECT * FROM upsert_walkin_customer('9876543210', p_recall_date => '2026-12-01');
--   -- expect success, and next_callback_date UNCHANGED (silently ignored, not an error)
--
-- Clearing a recall is explicit only:
--
--   SELECT * FROM upsert_walkin_customer('9876543210', p_clear_recall => TRUE);
--   -- expect next_callback_date IS NULL
-- ====================================================================================
