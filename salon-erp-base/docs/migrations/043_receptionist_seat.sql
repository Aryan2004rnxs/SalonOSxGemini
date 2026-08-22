-- ====================================================================================
-- MIGRATION 043 — THE RECEPTIONIST SEAT
-- ====================================================================================
-- REQUIRES 041 (role-enumeration hardening) AND 042 (the enum value), IN THAT ORDER.
-- 042 must be a SEPARATE, already-committed execution or every reference to
-- 'RECEPTIONIST' below fails with "unsafe use of new value".
--
-- ====================================================================================
-- WHAT A RECEPTIONIST IS
-- ====================================================================================
-- A shared terminal at one shop's counter, signed in with that shop's own phone number.
-- It raises bills. Everything else it may do is a per-seat grant an owner turns on.
--
-- The seat exists because the alternative is worse than it looks. In this schema a phone
-- number IS an identity — services/auth-bridge mints the JWT from a Firebase phone OTP and
-- set_user_context stamps memberships.role into it. So "just use the owner's number at the
-- counter" does not mean "slightly too much access", it means the counter IS the owner:
-- org-wide invoice reads, the payroll RPCs, catalog writes, every plan feature. There is no
-- runtime downgrade to apply.
--
-- ====================================================================================
-- THE RULE THIS FILE FOLLOWS: NOTHING EXISTING IS REWRITTEN
-- ====================================================================================
-- Every change here is one of:
--
--   * a NEW object (type, column, function, index),
--   * a NEW **permissive** policy — permissive policies OR together, so adding one cannot
--     narrow what any existing role can see,
--   * a NEW **restrictive** policy whose first term makes it a provable no-op for every
--     role that is not a receptionist.
--
-- In particular `Invoices_Select` is NOT TOUCHED. Migration 036's header explains why that
-- matters more than it sounds: three screens read `invoices` with no predicate of their own
-- and take their entire meaning from that policy, so widening it once silently turned
-- Dashboard's "My Revenue" into the full value of every bill a stylist merely touched —
-- wrong money, no error. And 027's header explains the other half: adding a conjunct by
-- DROPping and re-CREATEing policies whose live bodies are spread across six files "is how
-- a policy quietly loses a clause".
--
-- Functions that must learn the new role's name are deliberately NOT here either. They
-- require CREATE OR REPLACE of bodies reproduced whole, which is a different kind of risk
-- and belongs in its own reviewable file — see 044.
--
-- ====================================================================================
-- THE FINANCE PROBLEM, WHICH IS NOT THE OBVIOUS ONE
-- ====================================================================================
-- `Invoices_Select` restricts non-owners to `created_by_user_id = auth.uid()`. For a
-- stylist that clause IS the privacy control. For a desk it is the opposite: the desk
-- raises EVERY bill in the shop, so the restrictive clause hands it the branch's complete
-- takings, at full precision, for all time.
--
-- A receptionist does not need revenue. They need to reconcile the drawer at shift end.
-- Those are different numbers and only one of them is commercially sensitive: cash in the
-- box is operationally necessary and says almost nothing about the business, whereas
-- turnover-with-digital, yesterday, and the week are the salon's performance.
--
--   finance_scope   NONE    bill and reprint; no aggregate at all
--                   DRAWER  today, own bills — the default
--                   BRANCH  the full branch ledger and its history
--
-- Enforced by ONE cached scalar, public.desk_history_horizon(), consumed by four
-- restrictive policies here and by get_my_bill_feed in 044. NULL means "no horizon", which
-- is what it returns for every session that is not a DRAWER-scoped receptionist — so the
-- policies below cost non-desk sessions a single InitPlan evaluation and zero per-row work.
--
-- ====================================================================================
-- WHY THE HELPERS READ memberships AND NOT THE JWT
-- ====================================================================================
-- Same reason migration 037 introduced is_current_org_owner(): access tokens are minted
-- with a 48-hour lifetime (services/auth-bridge mintSupabaseJwt), so a claim-reading gate
-- honours a revoked grant for up to two days, silently.
--
-- For a shared terminal that matters more than for a personal login, and it fixes a real
-- current weakness: TODAY, setting memberships.is_active = false does not revoke anything,
-- because RLS reads the claim and set_user_context only checks is_active at the moment
-- context is set. Every helper below requires `m.is_active`, so deactivating a seat takes
-- effect on the next request.
--
-- The cost is one index probe per helper per STATEMENT (not per row): they are STABLE, and
-- memberships has UNIQUE (user_id, org_id) backing memberships_user_id_org_id_key.
--
-- ====================================================================================
-- BEFORE YOU RUN THIS — THE RISKS, NAMED
-- ====================================================================================
-- 1. The restrictive policies are the only part that can affect an existing role, and they
--    are written so they cannot. If you distrust that, the check is in Section 8 and the
--    post-run list: read a bill as OWNER, MANAGER and STAFF and confirm nothing moved.
--
-- 2. INSERT on invoices is deliberately NOT restricted. salon-erp-base's Full-plan billing
--    path (NewWalkInPage.tsx) INSERTs invoices, line items and payments directly rather
--    than through create_walkin_bill, and this is an offline-first PWA: a bill that syncs
--    the next morning carries yesterday's created_at, and a WITH CHECK on the horizon would
--    reject it. Insertion is already correctly gated by Invoices_Insert.
--
-- 3. This file grants a receptionist NOTHING until an owner creates one. No membership
--    carries the role yet.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Safe to re-run.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — THE TWO SCOPES
-- ====================================================================================
-- Separate enums rather than one "permission level", because the two questions are
-- genuinely independent: a salon may want a desk that reconciles cash but never sees a
-- customer's phone number, or one that manages the client book but is shown no money.

DO $$ BEGIN
    CREATE TYPE public.finance_scope AS ENUM ('NONE', 'DRAWER', 'BRANCH');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE public.customer_scope AS ENUM ('NONE', 'SEARCH', 'FULL');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

-- Nullable, and NULL means "use the role's default" rather than "no access". That is what
-- makes this additive: every one of the existing membership rows keeps NULL and is
-- unaffected, and the columns only speak for a role that consults them.
ALTER TABLE public.memberships
    ADD COLUMN IF NOT EXISTS finance_scope  public.finance_scope,
    ADD COLUMN IF NOT EXISTS customer_scope public.customer_scope;

COMMENT ON COLUMN public.memberships.finance_scope IS
    'RECEPTIONIST only: how much money this seat may see. NULL = the role default '
    '(DRAWER). Read via current_finance_scope(), never from a JWT claim. Migration 043.';

COMMENT ON COLUMN public.memberships.customer_scope IS
    'RECEPTIONIST only: how much of the client book this seat may reach. NULL = the role '
    'default (SEARCH — find the person at the counter, cannot browse or export). '
    'Migration 043.';


-- ====================================================================================
-- SECTION 2 — WHO STANDS AT A CHAIR AND PERFORMS A SERVICE
-- ====================================================================================
-- One predicate, two consumers in 044: create_walkin_bill's check that a line's performer
-- actually performs services, and payroll_coverage's roster.
--
-- ── AN OWNER PERFORMS SERVICES. THIS WAS MEASURED, NOT ASSUMED. ─────────────────────
-- The first draft of this function read `NOT IN ('OWNER', 'RECEPTIONIST')`, on the
-- reasoning that "an owner draws profit, not a salary" — which is the comment
-- payroll_coverage carries, and is true about PAY. It is not true about WORK, and using it
-- here would have been a production outage on the billing path. Counted on live data:
--
--     performer's role   line items   invoices
--     OWNER                     150        120
--     STAFF                     136         95
--
-- Owners perform MORE line items than staff do. In a one-or-two-person Indian salon the
-- owner is the senior stylist; that is the normal shape of this customer. Excluding them
-- here would have made create_walkin_bill reject the majority of real bills with "a line is
-- assigned to someone who does not work here", instantly, at every counter. (Six owners
-- also hold staff_salary_rules rows, so they are paid through the rules engine even though
-- payroll_coverage's report leaves them out.)
--
-- So the question this predicate answers is narrow and physical: does this role stand at a
-- chair and do the service? A front desk does not. Everybody else might.
--
-- ── WHY AN EXCLUSION RATHER THAN A LIST ─────────────────────────────────────────────
-- A future role defaults to "performs services", and that direction is deliberate: the
-- failure modes are not symmetric. Defaulting to "no" would refuse its bills outright, on
-- the primary path, exactly as the first draft would have done to owners. Defaulting to
-- "yes" merely offers it in a picker where a human still has to actively choose it. The
-- second mistake is visible and reversible; the first stops a salon trading.

CREATE OR REPLACE FUNCTION public.role_performs_services(p_role public.user_role)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $fn$
    -- Only the front desk is excluded. See this section's header for the measurement that
    -- kept OWNER in.
    SELECT p_role <> 'RECEPTIONIST'
$fn$;

COMMENT ON FUNCTION public.role_performs_services(public.user_role) IS
    'True when this role stands at a chair and performs the service, and may therefore be a '
    'line item''s performer. Only RECEPTIONIST is excluded — owners perform MORE line items '
    'than staff on live data (150 vs 136), so excluding them would have refused the majority '
    'of real bills. Note this is about WORK, not PAY: payroll_coverage separately leaves '
    'owners out of its report because an owner draws profit. Migration 043.';

REVOKE ALL ON FUNCTION public.role_performs_services(public.user_role) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.role_performs_services(public.user_role) TO authenticated;


-- ====================================================================================
-- SECTION 3 — THE SEAT, READ FROM THE TABLE
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.current_seat_role()
RETURNS public.user_role
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
    -- The caller's role in the org they are standing in, from memberships rather than the
    -- `role` claim, and only while the membership is ACTIVE. SECURITY DEFINER so a policy
    -- on another table cannot recurse into memberships' own policies — migration 025 exists
    -- because that recursion is a real failure mode here. Returns one enum value about the
    -- caller themselves and leaks nothing else.
    --
    -- NULL for the service role and for any session with no active membership. Callers must
    -- treat NULL as "not a receptionist", never as "denied": general access is decided by
    -- the existing policies, not by this.
    SELECT m.role
      FROM public.memberships m
     WHERE m.user_id = auth.uid()
       AND m.org_id  = public.current_org_id()
       AND m.is_active
     LIMIT 1
$fn$;

COMMENT ON FUNCTION public.current_seat_role() IS
    'The caller''s ACTIVE membership role in their current org, read from memberships not '
    'the JWT claim, so a deactivated seat loses access on the next request instead of at '
    'token expiry (48h). NULL for the service role. Migration 043.';

REVOKE ALL ON FUNCTION public.current_seat_role() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_seat_role() TO authenticated;


CREATE OR REPLACE FUNCTION public.current_finance_scope()
RETURNS public.finance_scope
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
    -- NULL for every role that is not RECEPTIONIST: this dimension does not apply to them
    -- and a non-NULL answer would invite a policy to gate an owner on it by accident.
    SELECT CASE
        WHEN COALESCE(public.current_seat_role()::text, '') <> 'RECEPTIONIST' THEN NULL
        ELSE COALESCE(
            (SELECT m.finance_scope
               FROM public.memberships m
              WHERE m.user_id = auth.uid()
                AND m.org_id  = public.current_org_id()
                AND m.is_active),
            'DRAWER'::public.finance_scope)      -- the default when nobody has chosen
    END
$fn$;

COMMENT ON FUNCTION public.current_finance_scope() IS
    'How much money the current seat may see: NONE / DRAWER / BRANCH, defaulting to DRAWER. '
    'NULL for every role other than RECEPTIONIST. Migration 043.';

REVOKE ALL ON FUNCTION public.current_finance_scope() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_finance_scope() TO authenticated;


CREATE OR REPLACE FUNCTION public.current_customer_scope()
RETURNS public.customer_scope
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
    SELECT CASE
        WHEN COALESCE(public.current_seat_role()::text, '') <> 'RECEPTIONIST' THEN NULL
        ELSE COALESCE(
            (SELECT m.customer_scope
               FROM public.memberships m
              WHERE m.user_id = auth.uid()
                AND m.org_id  = public.current_org_id()
                AND m.is_active),
            'SEARCH'::public.customer_scope)
    END
$fn$;

COMMENT ON FUNCTION public.current_customer_scope() IS
    'How much of the client book the current seat may reach: NONE / SEARCH / FULL, '
    'defaulting to SEARCH. NULL for every role other than RECEPTIONIST. Migration 043.';

REVOKE ALL ON FUNCTION public.current_customer_scope() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_customer_scope() TO authenticated;


-- ====================================================================================
-- SECTION 4 — "TODAY", ONCE
-- ====================================================================================
-- payroll_coverage and migration 034 both compute this inline as
-- `(NOW() AT TIME ZONE public.org_timezone(...))::date`. Two consumers here need the same
-- boundary as a timestamptz (the horizon, and the drawer summary), and two copies of a
-- timezone calculation is how they end up disagreeing across a midnight.

CREATE OR REPLACE FUNCTION public.branch_day_start()
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
    -- Local midnight in the branch's own timezone, back as an instant. A salon that closes
    -- at 11pm and one that closes at 1am must both get "today" right, and org_timezone()
    -- (which falls back branch -> org -> Asia/Kolkata) already owns that question.
    SELECT (date_trunc('day',
                NOW() AT TIME ZONE public.org_timezone(public.current_org_id(),
                                                       public.current_branch_id()))
           ) AT TIME ZONE public.org_timezone(public.current_org_id(),
                                              public.current_branch_id())
$fn$;

COMMENT ON FUNCTION public.branch_day_start() IS
    'The instant the current branch''s business day began, in its own timezone via '
    'org_timezone(). One definition, so the drawer summary and the read horizon cannot '
    'disagree across midnight. Migration 043.';

REVOKE ALL ON FUNCTION public.branch_day_start() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.branch_day_start() TO authenticated;


-- ====================================================================================
-- SECTION 5 — THE HORIZON: ONE SCALAR, FIVE ENFORCEMENT POINTS
-- ====================================================================================
-- How far back may THIS session look at bills. NULL = no limit, which is the answer for
-- everybody except a receptionist whose finance_scope is not BRANCH.
--
-- Why a nullable scalar rather than a boolean per policy: it collapses role, grant and
-- timezone into a single value that Postgres evaluates ONCE per statement when the policy
-- calls it as `(SELECT public.desk_history_horizon())`. The scalar-subquery form matters —
-- it forces an InitPlan instead of a per-row invocation — and the NULL short-circuit means
-- an owner's Finance query does one integer comparison for the whole statement and then
-- nothing at all.

CREATE OR REPLACE FUNCTION public.desk_history_horizon()
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
    SELECT CASE
        -- Not a receptionist (including the service role, whose current_seat_role() is
        -- NULL): no horizon. Fail OPEN here deliberately, for the same reason
        -- current_plan_code() does in 027 — those callers are either already trusted or
        -- are governed by policies this one knows nothing about, and failing closed would
        -- break every backend job to enforce a UI-shaped rule.
        WHEN COALESCE(public.current_seat_role()::text, '') <> 'RECEPTIONIST' THEN NULL
        -- The owner has explicitly given this seat the branch ledger.
        WHEN public.current_finance_scope() = 'BRANCH' THEN NULL
        -- NONE and DRAWER both stop at the start of today. The difference between them is
        -- whether a total is DISPLAYED, which is a rendering decision in capabilities.ts,
        -- not a row-visibility one: a desk must be able to reprint a receipt it produced
        -- twenty minutes ago under either scope.
        ELSE public.branch_day_start()
    END
$fn$;

COMMENT ON FUNCTION public.desk_history_horizon() IS
    'The earliest bill the current session may read: start of today for a DRAWER/NONE '
    'receptionist, NULL (no limit) for everyone else including the service role. The single '
    'definition behind four restrictive policies and get_my_bill_feed. Call it as '
    '(SELECT public.desk_history_horizon()) so it is evaluated once per statement. '
    'Migration 043.';

REVOKE ALL ON FUNCTION public.desk_history_horizon() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.desk_history_horizon() TO authenticated;


-- ====================================================================================
-- SECTION 6 — THE FOUR RESTRICTIVE POLICIES
-- ====================================================================================
-- RESTRICTIVE, so Postgres ANDs each one with whatever permissive policies already exist
-- and none of those has to be named, read, or risked. Scoped TO authenticated, matching
-- 027's plan gate: the booking portal reads some of these as `anon` and must not be caught.
--
-- Every one has the same first term, and that term is the safety argument: for any session
-- that is not a DRAWER-scoped receptionist the horizon is NULL, `NULL IS NULL` is true, and
-- the policy admits every row without evaluating anything else.

-- ── invoices ─────────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "Desk_Read_Horizon" ON public.invoices;
CREATE POLICY "Desk_Read_Horizon" ON public.invoices
AS RESTRICTIVE FOR SELECT TO authenticated
USING (
    (SELECT public.desk_history_horizon()) IS NULL
    OR created_at >= (SELECT public.desk_history_horizon())
);

-- UPDATE as well as SELECT, because a policy is per-command and an UPDATE does not need a
-- prior SELECT. Invoices_Update already limits a receptionist to their own DRAFT rows in
-- their own branch, so the only thing this adds is that an abandoned draft from last week
-- cannot be reopened. Cheap, and it keeps "what this seat can touch" one sentence.
DROP POLICY IF EXISTS "Desk_Write_Horizon" ON public.invoices;
CREATE POLICY "Desk_Write_Horizon" ON public.invoices
AS RESTRICTIVE FOR UPDATE TO authenticated
USING (
    (SELECT public.desk_history_horizon()) IS NULL
    OR created_at >= (SELECT public.desk_history_horizon())
);

-- NO POLICY FOR INSERT, DELIBERATELY. See risk 2 in the header: the Full-plan billing
-- screen inserts invoices directly and this is an offline-first PWA, so a bill created
-- yesterday and synced this morning must still be accepted. DELETE is already OWNER-only
-- via Invoices_Delete.

-- ── invoice children ─────────────────────────────────────────────────────────────────
-- These need their own policies and it is NOT obvious why, so: Line_Items_Select and
-- Payments_Select both delegate to can_write_invoice_children(invoice_id), which is
-- SECURITY DEFINER. That means they do NOT inherit the restrictive policy on invoices — a
-- desk could read the lines and payments of an old bill by querying the child table
-- directly, without the parent row ever being visible. Same scalar, so the horizon still
-- has exactly one definition.
--
-- The EXISTS is a primary-key probe on invoices_pkey, and only for desk sessions: for
-- everyone else the first term short-circuits and the subquery is never planned.

DROP POLICY IF EXISTS "Desk_Read_Horizon_Lines" ON public.invoice_line_items;
CREATE POLICY "Desk_Read_Horizon_Lines" ON public.invoice_line_items
AS RESTRICTIVE FOR SELECT TO authenticated
USING (
    (SELECT public.desk_history_horizon()) IS NULL
    OR EXISTS (
        SELECT 1 FROM public.invoices i
         WHERE i.id = invoice_line_items.invoice_id
           AND i.created_at >= (SELECT public.desk_history_horizon())
    )
);

DROP POLICY IF EXISTS "Desk_Read_Horizon_Payments" ON public.invoice_payments;
CREATE POLICY "Desk_Read_Horizon_Payments" ON public.invoice_payments
AS RESTRICTIVE FOR SELECT TO authenticated
USING (
    (SELECT public.desk_history_horizon()) IS NULL
    OR EXISTS (
        SELECT 1 FROM public.invoices i
         WHERE i.id = invoice_payments.invoice_id
           AND i.created_at >= (SELECT public.desk_history_horizon())
    )
);


-- ====================================================================================
-- SECTION 7 — THE TWO PERMISSIVE GRANTS
-- ====================================================================================

-- ── The roster, which is what makes billing possible at all ──────────────────────────
-- Without this a receptionist cannot bill, and the failure is not obvious from the error.
-- memberships' only SELECT policy branch-scopes via
-- `role_claim = ANY (ARRAY['MANAGER','STAFF','APPRENTICE'])`, so a RECEPTIONIST matches
-- only `user_id = auth.uid()` and `role = 'OWNER'` — it sees itself and the owner, and no
-- stylists. Both billing screens (PureBillPage.tsx on Counter, NewWalkInPage.tsx on Full)
-- load the roster with NO branch filter and take their scoping entirely from RLS, and
-- create_walkin_bill refuses a line with no performer. Empty picker, no bill.
--
-- Added as a separate PERMISSIVE policy rather than by editing
-- "Role Based Membership Viewing": permissive policies are OR'd, so this provably cannot
-- narrow what any existing role sees. The alternative was reproducing a four-branch policy
-- to add a fifth branch to it.
--
-- `users` visibility follows transitively, because "Users can view org members profiles" is
-- `id IN (SELECT user_id FROM memberships WHERE org_id = <claim>)` and that subquery is
-- subject to memberships' own RLS. VERIFY THAT IN A REAL SESSION rather than trusting it —
-- RLS cascade into a policy subquery is on AI_PROTOCOL.md's do-not-assert list.

DROP POLICY IF EXISTS "Desk_Reads_Branch_Roster" ON public.memberships;
CREATE POLICY "Desk_Reads_Branch_Roster" ON public.memberships
FOR SELECT
USING (
    (SELECT public.current_seat_role()) = 'RECEPTIONIST'
    AND org_id = (SELECT public.current_org_id())
    AND EXISTS (
        -- Uses staff_branch_assignments_user_id_branch_id_key.
        SELECT 1 FROM public.staff_branch_assignments sba
         WHERE sba.user_id   = memberships.user_id
           AND sba.branch_id = (SELECT public.current_branch_id())
    )
);

-- ── The client book, only when an owner has said so ──────────────────────────────────
-- customers' existing SELECT policy is OWNER/MANAGER only and stays exactly as it is.
--
-- Note what is NOT needed here: customer_scope = 'SEARCH', the default, requires no policy
-- at all. search_salon_customers() is SECURITY DEFINER and already masks phone numbers for
-- STAFF/APPRENTICE (migration 021); 044 adds RECEPTIONIST to that mask set. So a desk can
-- find the person standing in front of it without holding any read on the table — which is
-- the whole distinction worth drawing. Searching one customer is the job; being able to
-- page through the client book is how a departing receptionist walks out with it.

DROP POLICY IF EXISTS "Desk_Reads_Customers_When_Granted" ON public.customers;
CREATE POLICY "Desk_Reads_Customers_When_Granted" ON public.customers
FOR SELECT
USING (
    (SELECT public.current_customer_scope()) = 'FULL'
    AND org_id = (SELECT public.current_org_id())
);
-- Still ANDed with 027's Plan_Gate_Billing_Only, so on a Counter branch this grants
-- nothing whatever the scope says. That is correct and it is why the UI must HIDE the
-- toggle on Counter rather than show it turned off.


-- ====================================================================================
-- SECTION 8 — A DESK SEAT LIVES AT EXACTLY ONE SHOP
-- ====================================================================================
-- The pin needs no new column: 041 made set_user_context require a
-- staff_branch_assignments row for every non-owner, so "the branches this seat may stand
-- at" is already exactly "the rows it has". Constrain it to one row at the only moment one
-- is created, and the seat is immobile.
--
-- A trigger on pending_staff_invites rather than a rewrite of generate_invite_code: that
-- function has two overloads, and a BEFORE INSERT trigger covers both plus any future
-- caller, without reproducing either body. It fires only for RECEPTIONIST invites, so no
-- existing invite path changes.

CREATE OR REPLACE FUNCTION public.tg_receptionist_invite_single_branch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $fn$
BEGIN
    -- Every other role passes straight through, and so does the service role. Shaped as
    -- an early return on inequality so a future role is never accidentally constrained.
    IF NEW.role IS DISTINCT FROM 'RECEPTIONIST'::public.user_role THEN
        RETURN NEW;
    END IF;

    IF NEW.branch_ids IS NULL OR array_length(NEW.branch_ids, 1) IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION
            'A front desk belongs to ONE shop. Pick exactly one branch for this seat '
            '(got %). Create a separate desk seat, with its own phone number, for each '
            'counter.', COALESCE(array_length(NEW.branch_ids, 1), 0)
            USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
END;
$fn$;

COMMENT ON FUNCTION public.tg_receptionist_invite_single_branch() IS
    'Refuses a RECEPTIONIST invite that names anything other than exactly one branch. That '
    'single staff_branch_assignments row is what pins the seat to its counter, because '
    'set_user_context (041) admits a non-owner only to branches they are assigned to. '
    'Migration 043.';

DROP TRIGGER IF EXISTS trg_receptionist_invite_single_branch ON public.pending_staff_invites;
CREATE TRIGGER trg_receptionist_invite_single_branch
    BEFORE INSERT ON public.pending_staff_invites
    FOR EACH ROW
    EXECUTE FUNCTION public.tg_receptionist_invite_single_branch();


-- ====================================================================================
-- SECTION 8b — CHOOSING THE SCOPES AT INVITE TIME
-- ====================================================================================
-- THE ORDERING PROBLEM
-- ------------------------------------------------------------------------------------
-- The scopes live on `memberships`, and that row does not exist when the invite is created —
-- verify_and_accept_invite creates it when the counter redeems the code. So an owner setting
-- "this counter may see the branch ledger" while writing the invite has nowhere to put the
-- answer yet.
--
-- Three ways out, and why this is the one:
--
--   * Ask the owner to come back and set it from the team list after redemption. Honest, but
--     it means every non-default seat is a two-step job with a gap in the middle during which
--     the counter is already live on the defaults.
--   * Change generate_invite_code's signature. It has TWO overloads already (a branch_id one
--     and a branch_ids[] one, migration 006), and adding parameters to a function shared with
--     every other role means a third and fourth. Signature changes also mean DROP + CREATE,
--     which drops grants.
--   * Carry the answer on the invite row and apply it at redemption. One new function for the
--     one flow that differs, no existing signature touched.
--
-- The invite is the right place for it anyway: a desk invite genuinely is a different act from
-- a staff invite — exactly one branch, no salary, two grants to decide.

ALTER TABLE public.pending_staff_invites
    ADD COLUMN IF NOT EXISTS finance_scope  public.finance_scope,
    ADD COLUMN IF NOT EXISTS customer_scope public.customer_scope;

COMMENT ON COLUMN public.pending_staff_invites.finance_scope IS
    'For a RECEPTIONIST invite: the finance_scope to stamp on the membership at redemption. '
    'NULL leaves the role default (DRAWER). Migration 043.';

-- ── Creating a desk invite ────────────────────────────────────────────────────────────
-- Deliberately NOT an overload of generate_invite_code. A separate name because the
-- preconditions are different (one branch, and two grants), so a caller cannot accidentally
-- create a desk seat by passing a role string to the general function and omitting the
-- scopes — they would get the defaults with no indication that a choice existed.
--
-- The invite code itself is produced by delegating to generate_invite_code, so there is still
-- exactly ONE implementation of the code generation, the pepper and the hashing. This
-- function only decorates the row it creates.
CREATE OR REPLACE FUNCTION public.generate_desk_invite(
    p_org_id         UUID,
    p_branch_id      UUID,
    p_phone_number   TEXT,
    p_full_name      TEXT,
    p_finance_scope  public.finance_scope  DEFAULT 'DRAWER',
    p_customer_scope public.customer_scope DEFAULT 'SEARCH'
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $fn$
DECLARE
    v_code TEXT;
BEGIN
    IF NOT public.is_current_org_owner() THEN
        RAISE EXCEPTION 'ACCESS DENIED: only the salon owner can create a counter login.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_branch_id IS NULL THEN
        RAISE EXCEPTION 'A front desk belongs to one shop. Pick the branch this counter is in.'
            USING ERRCODE = 'check_violation';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.branches b
         WHERE b.id = p_branch_id AND b.org_id = p_org_id AND b.is_active
    ) THEN
        RAISE EXCEPTION 'INVALID REQUEST: that branch does not belong to this salon, or is inactive.';
    END IF;

    -- One implementation of the code, the pepper and the hash — see the note above.
    v_code := public.generate_invite_code(
        p_org_id, ARRAY[p_branch_id]::uuid[], p_phone_number, p_full_name,
        'RECEPTIONIST'::public.user_role);

    -- Stamp the grants onto the row that call just created. Identified by the org, phone and
    -- unused state rather than by a returned id, because generate_invite_code returns the
    -- plaintext code and not the row — and re-hashing it here would duplicate the pepper.
    UPDATE public.pending_staff_invites
       SET finance_scope = p_finance_scope, customer_scope = p_customer_scope
     WHERE id = (
        SELECT i.id FROM public.pending_staff_invites i
         WHERE i.org_id = p_org_id
           AND i.phone_number = p_phone_number
           AND i.role = 'RECEPTIONIST'
           AND NOT i.is_used
         ORDER BY i.expires_at DESC
         LIMIT 1
     );

    RETURN v_code;
END;
$fn$;

COMMENT ON FUNCTION public.generate_desk_invite(UUID, UUID, TEXT, TEXT, public.finance_scope, public.customer_scope) IS
    'Owner-only: create an invite for a shared front-desk seat at ONE branch, carrying the '
    'finance and customer scopes to stamp at redemption. Delegates the code and hashing to '
    'generate_invite_code rather than reimplementing them. A separate function rather than a '
    'third overload, so a desk seat cannot be created without the scopes being a visible '
    'choice. Migration 043.';

REVOKE ALL ON FUNCTION public.generate_desk_invite(UUID, UUID, TEXT, TEXT, public.finance_scope, public.customer_scope) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.generate_desk_invite(UUID, UUID, TEXT, TEXT, public.finance_scope, public.customer_scope) TO authenticated;


-- ── Applying them at redemption ───────────────────────────────────────────────────────
-- This is the THIRD version of verify_and_accept_invite in the 041-044 sequence, and that is
-- worth flagging rather than hiding: 041 changed its role test from a positive list to
-- `<> 'OWNER'`, and this adds the scope stamp on top of that. The body below is 041's, with
-- one clause added to the membership upsert. If you are reading these files in order, this is
-- the version that ends up live.
--
-- Kept in 043 rather than folded into 041 because 041 must not mention RECEPTIONIST at all —
-- it has to be applicable before the enum value exists (see 042's header).

CREATE OR REPLACE FUNCTION public.verify_and_accept_invite(p_invite_code text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_hashed TEXT;
    v_pepper TEXT := 'super-secret-salon-pepper-123!';
    v_invite_record RECORD;
BEGIN
    v_hashed := encode(extensions.digest(p_invite_code || v_pepper, 'sha256'), 'hex');

    -- Lock the row to prevent double-click race conditions
    SELECT * INTO v_invite_record
    FROM public.pending_staff_invites
    WHERE invitation_code = v_hashed
      AND is_used = false
      AND expires_at > now()
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid or expired invite code.';
    END IF;

    UPDATE public.pending_staff_invites
    SET is_used = true
    WHERE id = v_invite_record.id;

    -- Upsert membership to handle re-hire cases.
    --
    -- Migration 043: the two scopes ride along. COALESCE on the conflict path so re-inviting
    -- somebody does not silently reset grants an owner has since adjusted by hand, while a
    -- NULL on the invite still means "role default" rather than "no access".
    INSERT INTO public.memberships (
        user_id, org_id, role, is_active, finance_scope, customer_scope)
    VALUES (
        auth.uid(), v_invite_record.org_id, v_invite_record.role, true,
        v_invite_record.finance_scope, v_invite_record.customer_scope)
    ON CONFLICT (user_id, org_id)
    DO UPDATE SET
        role = EXCLUDED.role,
        is_active = true,
        finance_scope  = COALESCE(EXCLUDED.finance_scope,  public.memberships.finance_scope),
        customer_scope = COALESCE(EXCLUDED.customer_scope, public.memberships.customer_scope);

    -- Migration 041: everyone who is not an owner needs an assignment row, stated as an
    -- exclusion so a role added to the enum inherits it.
    IF v_invite_record.role <> 'OWNER' THEN
        INSERT INTO public.staff_branch_assignments (user_id, branch_id)
        SELECT auth.uid(), unnest(v_invite_record.branch_ids)
        ON CONFLICT (user_id, branch_id) DO NOTHING;
    END IF;

    -- Inject org context into JWT; branch_id omitted as user may have multiple
    UPDATE auth.users
    SET raw_app_meta_data =
        COALESCE(raw_app_meta_data, '{}'::jsonb) ||
        jsonb_build_object(
            'org_id', v_invite_record.org_id,
            'role', v_invite_record.role
        )
    WHERE id = auth.uid();

    RETURN jsonb_build_object(
        'success', true,
        'org_id', v_invite_record.org_id,
        'role', v_invite_record.role
    );
END;
$function$;

COMMENT ON FUNCTION public.verify_and_accept_invite(text) IS
    'Redeem a staff invite: mark it used, upsert the membership (carrying a desk seat''s '
    'finance/customer scopes), and create branch assignments for any role that is not OWNER. '
    'Migrations 006, 041, 043.';


-- ====================================================================================
-- SECTION 9 — THE DISCOUNT CEILING
-- ====================================================================================
-- Discount-and-pocket is the classic shrinkage route at a salon till, and a shared seat
-- identifies the terminal, not the person at it. So a desk may discount, up to a point,
-- and past that point it has to ask.
--
-- A trigger and not a policy, because the rule is about a VALUE rather than about which
-- rows exist — and crucially a trigger fires on BOTH billing paths: SECURITY DEFINER
-- functions bypass RLS but they do NOT bypass triggers, so this catches Counter's
-- create_walkin_bill RPC and Full's direct INSERT identically. A policy would have missed
-- the RPC entirely.
--
-- Modelled on enforce_apprentice_invoice_limit, including its reasoning about the constant:
-- "one number, one place, no new UI to build for a limit nobody has asked to tune yet."
-- Promote it to salon_settings the first time an owner actually wants a different value.
--
-- Voiding is NOT handled here and needs nothing: Invoices_Update already limits a
-- receptionist to their own rows with status = 'DRAFT', so a printed bill is already beyond
-- their reach and cancelling one already requires a manager.

CREATE OR REPLACE FUNCTION public.enforce_desk_discount_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_cap_percent CONSTANT NUMERIC := 10;
    v_allowed     NUMERIC;
BEGIN
    IF public.current_seat_role() IS DISTINCT FROM 'RECEPTIONIST'::public.user_role THEN
        RETURN NEW;
    END IF;

    IF COALESCE(NEW.discount_amount, 0) <= 0 THEN
        RETURN NEW;
    END IF;

    v_allowed := round(COALESCE(NEW.subtotal_amount, 0) * v_cap_percent / 100, 2);

    IF NEW.discount_amount > v_allowed THEN
        -- The cap arrives with its sign already attached, rather than as a number followed by
        -- a literal `%` in the format string. In a RAISE format `%%` is an ESCAPED percent
        -- sign and consumes NO argument, so `'... up to %% (₹%) on a ₹% bill'` offers two
        -- placeholders for three arguments and plpgsql refuses to compile this function at
        -- all — "too many parameters specified for RAISE", at CREATE time, which takes the
        -- whole migration down with it. Nor can the order be rescued by spelling it `%%%`:
        -- the scanner consumes `%%` first and prints "%10" instead of "10%".
        RAISE EXCEPTION
            'DISCOUNT TOO LARGE: this counter can take off up to % (₹%) on a ₹% bill. '
            'For more than that, raise an approval request and a manager can release it.',
            v_cap_percent::text || '%', v_allowed, COALESCE(NEW.subtotal_amount, 0)
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN NEW;
END;
$fn$;

COMMENT ON FUNCTION public.enforce_desk_discount_cap() IS
    'Caps a RECEPTIONIST-raised bill''s discount at 10% of subtotal, pointing anything '
    'larger at invoice_edit_requests. A trigger rather than a policy so it also binds '
    'create_walkin_bill, which is SECURITY DEFINER and bypasses RLS but not triggers. '
    'Constant by design — see enforce_apprentice_invoice_limit. Migration 043.';

DROP TRIGGER IF EXISTS trg_desk_discount_cap ON public.invoices;
CREATE TRIGGER trg_desk_discount_cap
    BEFORE INSERT OR UPDATE OF discount_amount, subtotal_amount ON public.invoices
    FOR EACH ROW
    EXECUTE FUNCTION public.enforce_desk_discount_cap();


-- ====================================================================================
-- SECTION 10 — THE ONLY NUMBER A DESK ACTUALLY NEEDS
-- ====================================================================================
-- Cash to hand over at shift end, and the bill count. Not revenue.
--
-- Reuse check, per AI_PROTOCOL.md §E: the closest existing function is get_my_bill_feed
-- (036), and it is the wrong basis rather than a near miss. Its entire subject is
-- line-level attribution — `my_share`, "the part of a bill they performed" — and a desk
-- performs nothing, so every column it computes would be zero. The desk's question is
-- payment-method aggregation over bills it RAISED. Different question, new function; it
-- reuses that function's branch-scoping idiom and this file's branch_day_start().
--
-- Why cash only in the headline: UPI and card settle straight into the owner's account and
-- need no reconciliation at the counter, so including them would turn a till-balancing
-- figure into a turnover figure — the exact thing finance_scope exists to withhold. The
-- other methods are returned separately so a NONE/DRAWER seat can still answer "did this
-- customer already pay by card?" without ever seeing a day total.
--
-- No role gate: it is scoped to auth.uid()'s own bills in their own branch today, which is
-- a subset of what Invoices_Select already permits for every role. A stylist calling it
-- gets their own takings, which is harmless and arguably useful.

CREATE OR REPLACE FUNCTION public.get_desk_drawer_summary()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
    WITH mine AS (
        SELECT i.id, i.total_amount
          FROM public.invoices i
         WHERE i.org_id             = public.current_org_id()
           AND i.branch_id          = public.current_branch_id()
           AND i.created_by_user_id = auth.uid()
           AND i.created_at        >= public.branch_day_start()
           -- COMPLETED only, stated as an inclusion because invoice_status has FOUR values
           -- (COMPLETED, CANCELLED, REFUNDED, DRAFT) and this is a cash figure somebody hands
           -- over at the end of a shift:
           --   DRAFT     nothing has been paid yet
           --   CANCELLED never collected
           --   REFUNDED  collected and given back, so it is not in the box
           -- An exclusion list would have been wrong the moment a fifth status appeared, and
           -- `<> 'CANCELLED'` — the obvious spelling — silently counts unpaid drafts as cash.
           --
           -- A PARTIALLY refunded bill drops out entirely, which understates the drawer.
           -- Deliberate: the salon finding more cash than expected is a question, whereas
           -- finding less looks like theft.
           AND i.status = 'COMPLETED'
    ),
    by_method AS (
        SELECT p.payment_method::text AS method, SUM(p.amount) AS amount
          FROM public.invoice_payments p
          JOIN mine ON mine.id = p.invoice_id
         GROUP BY 1
    )
    SELECT jsonb_build_object(
        'day_start',   public.branch_day_start(),
        'bill_count',  (SELECT count(*) FROM mine),
        -- THE number: what should physically be in the drawer.
        'cash_to_hand_over', COALESCE(
            (SELECT amount FROM by_method WHERE method = 'CASH'), 0),
        'by_method', COALESCE(
            (SELECT jsonb_object_agg(method, amount) FROM by_method), '{}'::jsonb),
        -- So the screen can say WHY it is not showing a day total, rather than leaving a
        -- blank the user reads as a bug.
        'finance_scope', COALESCE(public.current_finance_scope()::text, 'UNSCOPED')
    )
$fn$;

COMMENT ON FUNCTION public.get_desk_drawer_summary() IS
    'Shift reconciliation for the caller''s own bills at their own branch today: cash to '
    'hand over, bill count, and a per-method breakdown. Deliberately NOT revenue — cash in '
    'the drawer is operationally necessary and commercially uninformative, which is the '
    'whole point of finance_scope. Migration 043.';

REVOKE ALL ON FUNCTION public.get_desk_drawer_summary() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_desk_drawer_summary() TO authenticated;


-- ====================================================================================
-- SECTION 11 — ADMINISTERING A SEAT, AND A LIVE BUG THIS FIXES
-- ====================================================================================
-- ⚠️  READ THIS EVEN IF YOU SKIP THE REST OF THE FILE.
--
-- `public.memberships` has RLS ENABLED and exactly ONE policy: "Role Based Membership
-- Viewing", FOR SELECT. There is no UPDATE policy, and there never has been.
--
-- StaffProfilePanel.tsx does:
--
--     const { error } = await supabase.from('memberships')
--       .update({ is_active: newStatus }).eq('id', member.id);
--     if (!error) { setIsActive(newStatus); ... }
--
-- With RLS on and no permissive UPDATE policy, that statement matches ZERO rows. PostgREST
-- reports no error for an update that changed nothing, so `!error` is true, the toggle
-- flips, and the database is untouched.
--
-- "Deactivate staff" has therefore been a no-op that reports success. An owner who dismisses
-- an employee believes they have locked them out; the employee keeps signing in, billing and
-- reading their branch indefinitely. That is a live security bug independent of anything to
-- do with a receptionist.
--
-- It is fixed HERE rather than in its own migration because the seat's whole revocation story
-- depends on it: 043's helpers all require `m.is_active`, precisely so that switching a desk
-- off takes effect on the next request instead of at token expiry. If nobody can switch it
-- off, that is a promise the schema cannot keep.
--
-- ── WHY AN RPC AND NOT AN UPDATE POLICY ─────────────────────────────────────────────
-- An RLS policy cannot restrict WHICH COLUMNS an update touches. A permissive UPDATE policy
-- on memberships broad enough to let an owner flip is_active would equally let them rewrite
-- `role` and `user_id` on any row — including promoting anyone to OWNER, or repointing a
-- membership at a different user. Column-level GRANTs could narrow it, but they are a second
-- mechanism that interacts badly with PostgREST and would not express "you may not deactivate
-- yourself".
--
-- So: no UPDATE policy, and one SECURITY DEFINER function that performs exactly the three
-- permitted edits. That is the house pattern already — create_salary_rule,
-- set_payroll_adjustments and upsert_walkin_customer all exist for the same reason.
--
-- The NULL-means-leave-alone convention is upsert_walkin_customer's, including the explicit
-- flag as the only way to clear a value.

CREATE OR REPLACE FUNCTION public.set_membership_access(
    p_membership_id  UUID,
    p_is_active      BOOLEAN                 DEFAULT NULL,
    p_finance_scope  public.finance_scope    DEFAULT NULL,
    p_customer_scope public.customer_scope   DEFAULT NULL,
    p_clear_scopes   BOOLEAN                 DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_org       UUID := public.current_org_id();
    v_target    public.memberships;
    v_owners    INTEGER;
BEGIN
    IF NOT public.is_current_org_owner() THEN
        RAISE EXCEPTION
            'ACCESS DENIED: only the salon owner can change who works here or what a '
            'counter may see.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT * INTO v_target FROM public.memberships WHERE id = p_membership_id;

    IF v_target.id IS NULL OR v_target.org_id IS DISTINCT FROM v_org THEN
        -- One message for "does not exist" and "belongs to another salon", so this cannot be
        -- used to probe whether a membership id is real.
        RAISE EXCEPTION 'NOT FOUND: no such team member in this salon.'
            USING ERRCODE = 'no_data_found';
    END IF;

    -- ── is_active ────────────────────────────────────────────────────────────────────
    IF p_is_active IS NOT NULL AND p_is_active IS DISTINCT FROM v_target.is_active THEN
        IF v_target.user_id = auth.uid() AND NOT p_is_active THEN
            RAISE EXCEPTION
                'You cannot deactivate your own account — you would be locked out of your '
                'own salon.'
                USING ERRCODE = 'check_violation';
        END IF;

        IF NOT p_is_active AND v_target.role = 'OWNER' THEN
            SELECT count(*) INTO v_owners
              FROM public.memberships m
             WHERE m.org_id = v_org AND m.role = 'OWNER' AND m.is_active;
            IF v_owners <= 1 THEN
                RAISE EXCEPTION
                    'This is the salon''s only active owner. Make somebody else an owner '
                    'first, or the salon would have nobody who can administer it.'
                    USING ERRCODE = 'check_violation';
            END IF;
        END IF;

        UPDATE public.memberships SET is_active = p_is_active WHERE id = p_membership_id;
    END IF;

    -- ── the seat scopes ──────────────────────────────────────────────────────────────
    IF p_clear_scopes THEN
        UPDATE public.memberships
           SET finance_scope = NULL, customer_scope = NULL
         WHERE id = p_membership_id;
    ELSE
        IF (p_finance_scope IS NOT NULL OR p_customer_scope IS NOT NULL)
           AND v_target.role <> 'RECEPTIONIST'
        THEN
            -- Refusing rather than ignoring. A silently dropped write here would leave an
            -- owner believing they had restricted somebody.
            RAISE EXCEPTION
                'Those settings only apply to a front desk. % is a %.',
                COALESCE((SELECT u.full_name FROM public.users u WHERE u.id = v_target.user_id),
                         'That person'),
                lower(v_target.role::text)
                USING ERRCODE = 'check_violation';
        END IF;

        UPDATE public.memberships
           SET finance_scope  = COALESCE(p_finance_scope,  finance_scope),
               customer_scope = COALESCE(p_customer_scope, customer_scope)
         WHERE id = p_membership_id;
    END IF;

    SELECT * INTO v_target FROM public.memberships WHERE id = p_membership_id;
    RETURN jsonb_build_object(
        'success',        true,
        'membership_id',  v_target.id,
        'is_active',      v_target.is_active,
        'role',           v_target.role,
        'finance_scope',  v_target.finance_scope,
        'customer_scope', v_target.customer_scope
    );
END;
$fn$;

COMMENT ON FUNCTION public.set_membership_access(UUID, BOOLEAN, public.finance_scope, public.customer_scope, BOOLEAN) IS
    'Owner-only: activate/deactivate a team member and set a front desk''s finance and '
    'customer scopes. Exists because memberships has RLS on and NO update policy, so the '
    'client-side deactivate in StaffProfilePanel matched zero rows and reported success — '
    '"locked out" staff were never locked out. An RPC rather than a policy because RLS cannot '
    'restrict which COLUMNS an update touches, and a policy wide enough for is_active would '
    'also allow rewriting role and user_id. Migration 043.';

REVOKE ALL ON FUNCTION public.set_membership_access(UUID, BOOLEAN, public.finance_scope, public.customer_scope, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_membership_access(UUID, BOOLEAN, public.finance_scope, public.customer_scope, BOOLEAN) TO authenticated;


-- ====================================================================================
-- SECTION 12 — VERIFY
-- ====================================================================================

DO $$
DECLARE
    v_n INT;
BEGIN
    -- The scopes exist.
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'finance_scope') THEN
        RAISE EXCEPTION 'Migration 043 FAILED: type finance_scope missing';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'customer_scope') THEN
        RAISE EXCEPTION 'Migration 043 FAILED: type customer_scope missing';
    END IF;

    -- The columns exist and are NULLABLE. A NOT NULL here would have rewritten every
    -- existing membership's meaning, which is the opposite of additive.
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'memberships'
           AND column_name = 'finance_scope' AND is_nullable = 'YES'
    ) THEN
        RAISE EXCEPTION 'Migration 043 FAILED: memberships.finance_scope missing or NOT NULL';
    END IF;

    -- Every helper is present.
    FOR v_n IN
        SELECT 1 FROM unnest(ARRAY[
            'current_seat_role', 'current_finance_scope', 'current_customer_scope',
            'branch_day_start', 'desk_history_horizon', 'role_performs_services',
            'get_desk_drawer_summary', 'set_membership_access'
        ]) AS fn
        WHERE NOT EXISTS (
            SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public' AND p.proname = fn
        )
    LOOP
        RAISE EXCEPTION 'Migration 043 FAILED: a helper function is missing';
    END LOOP;

    -- The four restrictive policies, and they must actually be RESTRICTIVE. A PERMISSIVE
    -- row here would GRANT access instead of removing it — the exact opposite of intent,
    -- and it would be invisible.
    SELECT count(*) INTO v_n
      FROM pg_policies
     WHERE schemaname = 'public'
       AND policyname IN ('Desk_Read_Horizon', 'Desk_Write_Horizon',
                          'Desk_Read_Horizon_Lines', 'Desk_Read_Horizon_Payments')
       AND permissive = 'RESTRICTIVE';
    IF v_n <> 4 THEN
        RAISE EXCEPTION
            'Migration 043 FAILED: expected 4 RESTRICTIVE horizon policies, found %', v_n;
    END IF;

    -- And there must be NO restrictive horizon policy on INSERT — see risk 2.
    IF EXISTS (
        SELECT 1 FROM pg_policies
         WHERE schemaname = 'public' AND tablename = 'invoices'
           AND policyname LIKE 'Desk_%Horizon%' AND cmd = 'INSERT'
    ) THEN
        RAISE EXCEPTION
            'Migration 043 FAILED: a horizon policy covers INSERT on invoices. An '
            'offline bill synced the next morning would be rejected.';
    END IF;

    -- The two permissive grants.
    SELECT count(*) INTO v_n
      FROM pg_policies
     WHERE schemaname = 'public'
       AND policyname IN ('Desk_Reads_Branch_Roster', 'Desk_Reads_Customers_When_Granted')
       AND permissive = 'PERMISSIVE';
    IF v_n <> 2 THEN
        RAISE EXCEPTION
            'Migration 043 FAILED: expected 2 PERMISSIVE desk policies, found %', v_n;
    END IF;

    -- Existing policies must be untouched. Invoices_Select is the one that three screens
    -- take their meaning from; if it is gone, something in this file overreached.
    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
         WHERE schemaname = 'public' AND tablename = 'invoices'
           AND policyname = 'Invoices_Select'
    ) THEN
        RAISE EXCEPTION 'Migration 043 FAILED: Invoices_Select is missing. It must not be touched.';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
         WHERE schemaname = 'public' AND tablename = 'memberships'
           AND policyname = 'Role Based Membership Viewing'
    ) THEN
        RAISE EXCEPTION 'Migration 043 FAILED: the original memberships policy is missing.';
    END IF;

    -- And there must still be NO update policy on memberships. Section 11 deliberately
    -- routes those writes through an RPC; a policy appearing here would reopen the ability
    -- to rewrite `role` and `user_id` directly from the client.
    IF EXISTS (
        SELECT 1 FROM pg_policies
         WHERE schemaname = 'public' AND tablename = 'memberships'
           AND cmd IN ('UPDATE', 'ALL')
    ) THEN
        RAISE EXCEPTION
            'Migration 043 FAILED: an UPDATE policy exists on memberships. Membership edits '
            'must go through set_membership_access(), which cannot be used to change role or '
            'user_id.';
    END IF;

    -- The horizon must be NULL for whoever is running this, since the SQL editor is the
    -- service role and has no membership. If this ever returns non-NULL, the fail-open
    -- branch is broken and every backend job is about to be horizon-limited.
    IF public.desk_history_horizon() IS NOT NULL THEN
        RAISE EXCEPTION
            'Migration 043 FAILED: desk_history_horizon() returned non-NULL for a session '
            'with no membership. Backend jobs would be silently restricted.';
    END IF;

    -- Nobody holds the role yet: this file grants nothing on its own.
    SELECT count(*) INTO v_n FROM public.memberships WHERE role = 'RECEPTIONIST';
    RAISE NOTICE 'Migration 043 OK — seat scopes, 5 helpers, 4 restrictive + 2 permissive '
                 'policies, 2 triggers, 1 RPC. Receptionists currently provisioned: %.', v_n;
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECKS
-- ====================================================================================
-- The SQL editor is superuser and bypasses RLS. It proves the SHAPE of this migration and
-- nothing about authorization. Everything below must be run as a REAL SIGNED-IN SESSION.
--
-- 0) THE ONE THAT MATTERS MOST — no regression. Before creating any receptionist, as
--    OWNER, then MANAGER, then STAFF: open Finance, open the Dashboard, ring up a bill.
--    All three must be indistinguishable from before this migration. The horizon policies
--    are the only thing that could have changed for them, and for all three
--    desk_history_horizon() returns NULL.
--
--      SELECT public.desk_history_horizon();     -- expect NULL for each of those roles
--
-- 1) Provision a seat. As OWNER, invite the shop's own phone number as RECEPTIONIST for
--    exactly one branch, then try two and confirm the refusal:
--
--      SELECT public.generate_invite_code('<org>', ARRAY['<branch A>','<branch B>']::uuid[],
--                                         '<phone>', 'Front Desk', 'RECEPTIONIST');
--      -- expect: A front desk belongs to ONE shop...
--
-- 2) Redeem it on the counter device, then confirm the pin holds:
--
--      SELECT public.set_user_context('<org>', '<branch A>');   -- expect true
--      SELECT public.set_user_context('<org>', '<branch B>');   -- expect ACCESS DENIED
--
-- 3) THE BILLING CHECK, on both plans. This is what fails if Section 7's roster policy is
--    wrong, and it fails as an empty dropdown rather than an error:
--
--      SELECT user_id FROM public.memberships WHERE is_active;
--      -- expect: the branch's stylists, NOT just the desk and the owner
--
--    Then ring up a real multi-line, split-payment bill through the UI on a Counter branch
--    (create_walkin_bill) and on a Full branch (direct INSERT). Both must complete.
--
-- 4) The horizon, on all four paths. With yesterday's bills present, as a DRAWER seat:
--
--      SELECT count(*) FROM public.invoices;                 -- today's only
--      SELECT count(*) FROM public.invoice_line_items;       -- today's only  <- the
--      SELECT count(*) FROM public.invoice_payments;         -- today's only  <- SECDEF
--      SELECT public.get_desk_drawer_summary();              -- cash + count for today
--
--    Paths 2 and 3 are the ones that would leak through can_write_invoice_children if
--    Section 6's child policies were missing. Then, as OWNER, set that seat's
--    finance_scope = 'BRANCH', have the desk sign in again, and confirm history appears.
--
-- 5) Revocation is immediate — the weakness this fixes. As OWNER:
--
--      UPDATE public.memberships SET is_active = false WHERE user_id = '<desk>';
--
--    The desk's very next request must fail, WITHOUT waiting out the 48-hour token.
--
-- 6) The discount cap, on both billing paths:
--      a ₹1000 bill with ₹80 off  -> succeeds
--      a ₹1000 bill with ₹300 off -> DISCOUNT TOO LARGE
--    and the same two through create_walkin_bill, which is where a policy would have missed
--    it. As STAFF, ₹300 off must still succeed — the cap is desk-only.
--
-- 7) Plan degradation. Move the seat to a BILLING_ONLY branch and set customer_scope =
--    'FULL' anyway:
--      SELECT count(*) FROM public.customers;      -- expect 0, the plan gate wins
--
-- 8) Re-run this whole file. It must succeed and change nothing.
-- ====================================================================================
