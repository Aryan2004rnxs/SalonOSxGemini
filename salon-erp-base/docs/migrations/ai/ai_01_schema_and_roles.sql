-- ====================================================================================
-- MIGRATION ai_01 — THE `ai` SCHEMA, AND THE TWO ROLES THAT MAKE CLAIMS INJECTION WORK
-- ====================================================================================
-- Reference: docs/architecture/02-identity-and-data-access.md (the whole file),
--            docs/architecture/DECISIONS.md D-005, D-052.
--
-- THE PROBLEM THIS SOLVES
-- ------------------------------------------------------------------------------------
-- Three requirements that look mutually exclusive: (1) AI state lives in a schema
-- separate from `public`; (2) the AI reads under the calling user's RLS, never a
-- service-role key; (3) that schema must be unreachable from a browser. PostgREST
-- only serves schemas on Supabase's Exposed-schemas list, and anything on that list is
-- reachable by anon with a client-side mistake. Exposing `ai` breaks (3); using a
-- service-role key to reach it unexposed breaks (2).
--
-- The resolution (doc 02 §2): the orchestrator becomes its own PostgREST for `ai`. Per
-- request it opens a transaction, `SET LOCAL ROLE authenticated`, injects the verified
-- JWT claims via `set_config('request.jwt.claims', ...)`, runs the query, commits. RLS
-- then evaluates identically to a PostgREST request, and `ai` never needs to be on the
-- Exposed-schemas list, because the browser has no transport that reaches it at all.
--
-- THE TWO ROLES
-- ------------------------------------------------------------------------------------
--   ai_gateway  — the role the orchestrator's asyncpg pool actually connects as. It
--                 holds NO table privileges of its own (checked below and in S12) — a
--                 query issued before the role switch below completes must fail rather
--                 than run with ambient authority. It is granted membership in
--                 `authenticated` (Mode A: interactive, claims injected) and `ai_worker`
--                 (Mode B: scheduled, enumerated tenant, no claims) so it can switch
--                 into either mid-transaction.
--   ai_worker   — the service-path role (Mode B doc 02 §3). NOLOGIN — nothing connects
--                 as it directly. No BYPASSRLS. Every public-schema grant below is
--                 enumerated one table at a time, never `GRANT ... ON ALL TABLES`,
--                 because a blanket grant would silently include every table added
--                 later, which is exactly when nobody is looking (R5).
--
-- D-052 — THE PG16+ MEMBERSHIP GRANT, MEASURED ON THIS DATABASE (PG 17.6)
-- ------------------------------------------------------------------------------------
-- PostgreSQL 16 split role membership into three independent options: ADMIN (may grant
-- onward), SET (may `SET ROLE` to it), INHERIT (privileges apply ambiently). `CREATE
-- ROLE` grants its creator ADMIN only — verified live: immediately after creating
-- ai_gateway, pg_auth_members showed {admin_option: true, set_option: false,
-- inherit_option: false}. Without an explicit `WITH SET TRUE`, the gateway raises
-- "permission denied to set role" on its first request — which reads like a platform
-- restriction and is really a missing grant clause (see G2's own postmortem in
-- DECISIONS.md D-052).
--
-- `INHERIT FALSE` is the security half, not a formality. With inheritance, ai_gateway
-- would carry `authenticated`'s and `ai_worker`'s privileges AMBIENTLY, so a code path
-- that forgot to switch role and inject claims would still read rows, under whatever
-- identity the pool happened to hold. With INHERIT FALSE, ai_gateway reads ZERO rows
-- until it has explicitly `SET LOCAL ROLE`'d and (for Mode A) injected claims — fail
-- closed by construction, not by remembering. G2 measured this directly on this
-- database: `ai_gateway` with no claims injected reads 0 rows from `public.customers`.
--
-- `ai` IS NOT ADDED TO SUPABASE'S "EXPOSED SCHEMAS" LIST
-- ------------------------------------------------------------------------------------
-- This is a dashboard/PostgREST config setting outside this SQL file's reach, so it
-- cannot be enforced here — it is a manual verification step and is asserted by
-- scripts/verify_ai_access.mjs (S12) rather than by this migration. Recorded here so
-- the omission is visible: nothing in this file adds `ai` to that list, and nothing
-- ever should.
--
-- HOW TO RUN: whole file, one execution. Idempotent — every statement uses IF NOT
-- EXISTS / OR REPLACE / a guarded DO block, and the second run is a no-op except for
-- the grant statements, which are themselves idempotent (a repeated GRANT is legal).
-- ====================================================================================

CREATE SCHEMA IF NOT EXISTS ai;

COMMENT ON SCHEMA ai IS
    'AI subsystem state: proposals, ledgers, inferred data. Separate from public so the '
    'salon''s own books are never mixed with AI drafts. Not on Supabase''s Exposed '
    'schemas list -- reachable only through the orchestrator''s own claims-injecting '
    'gateway (app/db/gateway.py). See docs/architecture/02-identity-and-data-access.md.';

-- ------------------------------------------------------------------------------------
-- SECTION 1 — THE TWO ROLES
-- ------------------------------------------------------------------------------------

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_gateway') THEN
        -- LOGIN so the orchestrator's pool can connect as it directly (doc 02 §4 table).
        -- NOSUPERUSER / NOCREATEDB / NOCREATEROLE / NOBYPASSRLS / NOREPLICATION: this
        -- role's only job is to SET LOCAL ROLE into one of the two identities below.
        -- A password must be set separately (Supabase dashboard or ALTER ROLE ...
        -- PASSWORD, never committed to source) before AI_DATABASE_URL can authenticate
        -- as it.
        CREATE ROLE ai_gateway
            LOGIN
            NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_worker') THEN
        -- NOLOGIN: nothing connects as ai_worker directly. It is reached only by
        -- ai_gateway switching into it under Mode B (doc 02 §3). No BYPASSRLS: RLS
        -- still applies to it, enforced by the "_worker_all" USING(TRUE) policies each
        -- ai table gets below in the per-table sections of later migrations.
        CREATE ROLE ai_worker
            NOLOGIN
            NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
    END IF;
END $$;

-- D-052: SET TRUE makes the switch legal at all (PG16+ ADMIN-only-by-default). INHERIT
-- FALSE is what makes the gateway fail closed. Re-granting is idempotent -- Postgres
-- treats a repeated GRANT ... WITH ... as an update to the same membership row, not an
-- error.
GRANT authenticated TO ai_gateway WITH SET TRUE, INHERIT FALSE;
GRANT ai_worker      TO ai_gateway WITH SET TRUE, INHERIT FALSE;

-- ------------------------------------------------------------------------------------
-- SECTION 2 — SCHEMA-LEVEL GRANTS
-- ------------------------------------------------------------------------------------

-- ai_gateway itself gets NOTHING here -- no schema usage, no table privileges. Its
-- authority comes entirely from the roles it switches into via SET LOCAL ROLE (doc 02
-- §4: "a query run without first switching role fails rather than running with
-- ambient authority"). Once switched, it runs AS authenticated or ai_worker, which
-- already hold their own USAGE on public (pre-existing) and, for ai_worker, USAGE on
-- ai granted below.
GRANT USAGE ON SCHEMA ai TO ai_worker;
GRANT USAGE ON SCHEMA ai TO authenticated;

-- Deliberately NOT granted: PUBLIC, anon. Nothing in `ai` is ever reachable by an
-- anonymous request; Mode C (anonymous offer-token resolution) goes through a
-- SECURITY DEFINER function in `public` (ai_08_functions.sql), never a direct grant.
REVOKE ALL ON SCHEMA ai FROM PUBLIC;

-- Default privileges for anything created later in `ai` without an explicit grant:
-- nothing to PUBLIC. Every later migration enumerates its own grants; this is the
-- backstop against a table someone forgets to lock down.
ALTER DEFAULT PRIVILEGES IN SCHEMA ai REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA ai REVOKE ALL ON TABLES FROM PUBLIC;

-- ------------------------------------------------------------------------------------
-- SECTION 3 — ai_worker'S public-SCHEMA READ ACCESS
-- ------------------------------------------------------------------------------------
-- Enumerated one table at a time (R5 / D-006's sibling rule): the tables the engine's
-- SQL-only stages (S0 preflight, S1 finders, S2 eligibility, S3 cap, S11 attribution)
-- read under Mode B. NEVER `GRANT ... ON ALL TABLES IN SCHEMA public` -- that would
-- silently hand ai_worker every table added to `public` from now on.

GRANT SELECT ON
    public.organizations,
    public.branches,
    public.memberships,
    public.staff_branch_assignments,
    public.customers,
    public.customer_notes,
    public.invoices,
    public.invoice_line_items,
    public.invoice_payments,
    public.appointments,
    public.catalog_items,
    public.salon_profiles,
    public.branch_operating_hours,
    public.branch_hour_overrides,
    public.branch_closures,
    public.branch_booking_settings,
    public.active_campaigns,
    public.campaign_offers,
    public.offer_services,
    public.campaign_delivery_logs
TO ai_worker;

-- The only public-schema WRITE surface for the whole engine: S10 (approve + promote)
-- and S11 (attribution) are the only stages that touch `public` at all (D-047 -- a
-- draft never lands in active_campaigns before approval). Note that dispatch (S10)
-- actually runs under the OWNER's own JWT via Mode A per D-044, so this ai_worker
-- write grant exists for the SCHEDULED path's bookkeeping only (e.g. writing
-- campaign_delivery_logs for backward compatibility with CustomersPage.tsx); it is not
-- how a proposal gets promoted.
GRANT INSERT ON
    public.campaign_delivery_logs
TO ai_worker;

-- Read-only helper functions the finders and lifecycle recompute need under Mode B,
-- where there is no JWT to drive the authenticated-role versions of these checks.
-- Signatures confirmed live against this database before granting (a wrong signature
-- makes the GRANT itself fail, which is the intended place to find out):
--   org_timezone(uuid, uuid), salon_visit_days(uuid, uuid, text),
--   is_branch_closed_on(uuid, date).
GRANT EXECUTE ON FUNCTION public.org_timezone(uuid, uuid)              TO ai_worker;
GRANT EXECUTE ON FUNCTION public.salon_visit_days(uuid, uuid, text)    TO ai_worker;
GRANT EXECUTE ON FUNCTION public.is_branch_closed_on(uuid, date)       TO ai_worker;

-- public.get_recall_context is deliberately NOT granted here. It raises
-- insufficient_privilege when current_org_id() is NULL (020:151-155), which is always
-- true under Mode B (no JWT, no claims). The service path reimplements its median-gap
-- logic in app/data/gaps.py instead (doc 02 §3 Mode A, doc 05-regular-due §3), and a
-- test asserts the two stay numerically identical. Granting EXECUTE here would not
-- make it callable under Mode B -- it would just be a grant nobody can use, which is
-- exactly the kind of drift-prone no-op D-052's INHERIT FALSE philosophy warns against.

-- ------------------------------------------------------------------------------------
-- VERIFICATION
-- ------------------------------------------------------------------------------------
-- 1) ai_gateway holds no direct table privileges anywhere -- expect 0 rows:
--      SELECT * FROM information_schema.table_privileges WHERE grantee = 'ai_gateway';
--
-- 2) Neither role has BYPASSRLS -- expect both FALSE:
--      SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname IN ('ai_gateway','ai_worker');
--
-- 3) The PG16+ membership options are exactly right -- expect both rows
--    {set_option: true, inherit_option: false}:
--      SELECT roleid::regrole::text AS switched_into, set_option, inherit_option
--        FROM pg_auth_members
--       WHERE member = 'ai_gateway'::regrole;
--
-- 4) ai_worker's public grants match the enumerated list exactly (no more, no fewer) --
--    cross-check against this file's SECTION 3 list:
--      SELECT table_name, privilege_type FROM information_schema.role_table_grants
--       WHERE grantee = 'ai_worker' AND table_schema = 'public'
--       ORDER BY table_name, privilege_type;
--
-- 5) `ai` is unreachable from PUBLIC/anon -- expect 0 rows:
--      SELECT * FROM information_schema.role_usage_grants
--       WHERE object_schema = 'ai' AND grantee IN ('PUBLIC','anon');
--
-- 6) Fail-closed sanity (repeats G2's own measurement) -- as a role that can SET ROLE
--    ai_gateway, inside one transaction, with NO claims injected:
--      SET LOCAL ROLE ai_gateway; SET LOCAL ROLE ai_worker;
--      SELECT count(*) FROM public.customers;   -- expect a permission-denied style
--                                                -- failure or 0 rows, never real data,
--                                                -- because ai_worker's grants above
--                                                -- are real, so this specifically
--                                                -- tests that RLS -- not the absence of
--                                                -- a grant -- is doing the enforcing.
--      -- (RLS on public.customers is org-scoped; ai_worker's queries always carry an
--      -- explicit tenant predicate from server-side enumeration, never relying on RLS
--      -- alone under Mode B -- see doc 02 §3 Mode B.)
--
-- MANUAL STEP, NOT ENFORCEABLE FROM SQL: confirm in the Supabase dashboard (Project
-- Settings -> API -> Exposed schemas) that `ai` is NOT in that list. scripts/
-- verify_ai_access.mjs (S12) checks this via the PostgREST OpenAPI document at runtime.
-- ====================================================================================
