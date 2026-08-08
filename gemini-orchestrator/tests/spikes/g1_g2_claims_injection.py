"""G1 + G2 — can the orchestrator be its own PostgREST for the `ai` schema?

Reference: docs/architecture/02-identity-and-data-access.md §9 (both STOP GATEs),
           docs/architecture/IMPLEMENTATION_PLAN.md §2 G1/G2

WHY THIS SPIKE EXISTS
---------------------
Doc 02 resolves the central contradiction of the AI subsystem (ai schema separate +
RLS as the calling user + unreachable from a browser) by having the orchestrator
replicate what PostgREST does per request, over its own asyncpg connection:

    BEGIN
      SET LOCAL ROLE authenticated
      SELECT set_config('request.jwt.claims', <verified claims>, true)
      ... queries ...
    COMMIT                                  -- role + claims discarded

If that does not work, doc 02 §2 does not hold and the whole design changes shape
(fallback: Mode B + a mandatory tenant predicate + a query builder that refuses to
compile without one -- materially weaker). So this is a gate, not a test.

G1 asks: does claims injection actually drive the RLS helpers?
G2 asks: does managed Supabase permit the role grant and the role switch at all?

THE DETAIL THAT DECIDES G1
--------------------------
`public.current_org_id()` (002d_rls_hardening.sql:52-65) does NOT read
`current_setting('request.jwt.claims')` directly. It reads:

    auth.jwt() -> 'app_metadata' ->> 'org_id'

Two consequences the plan text did not capture:

  1. The probe must assert `auth.jwt()` specifically. Asserting only that
     current_setting round-trips would pass while RLS still saw nothing.
  2. The injected claims JSON must nest org_id / branch_id / role under
     `app_metadata`, exactly as a real Supabase access token does. Injecting them
     at the top level round-trips through current_setting and still yields NULL
     from every helper -- a silent, total RLS failure that looks like "no rows".

USAGE
-----
    AI_DATABASE_URL=postgresql://user:pass@host:6543/postgres \
    G1_ORG_ID=<a real org uuid> \
    G1_OTHER_ORG_ID=<a different org uuid> \
    python gemini-orchestrator/tests/spikes/g1_g2_claims_injection.py

`AI_DATABASE_URL` (not DATABASE_URL) on purpose: per IMPLEMENTATION_PLAN §3, reusing
DATABASE_URL would run the gateway as whatever role ADK's DatabaseSessionService
connects as (session.py:24), defeating G2's entire point.

For G2's role-creation checks the URL must belong to a superuser-ish role (Supabase's
`postgres`). G1 alone runs as any role that may SET LOCAL ROLE authenticated.

READ-ONLY, with one exception: G2 step 1 creates a role. It is dropped in a teardown,
and `--skip-g2` omits it entirely. Nothing else writes.

Exit: 0 = both gates pass · 1 = a gate failed (design change required) · 2 = could not run
"""

from __future__ import annotations

import asyncio
import json
import os
import sys

try:
    import asyncpg
except ImportError:
    print("FAIL: asyncpg not installed.  pip install asyncpg")
    sys.exit(2)

DB_URL = os.environ.get("AI_DATABASE_URL") or os.environ.get("DATABASE_URL")
ORG_ID = os.environ.get("G1_ORG_ID")
OTHER_ORG_ID = os.environ.get("G1_OTHER_ORG_ID")
SKIP_G2 = "--skip-g2" in sys.argv

GATEWAY_ROLE = "ai_gateway"  # a fixed literal, never interpolated from a claim

results: list[tuple[str, bool, str]] = []


def check(name: str, passed: bool, detail: str = "") -> bool:
    results.append((name, passed, detail))
    print(f"  [{'PASS' if passed else 'FAIL'}] {name}" + (f"   {detail}" if detail else ""))
    return passed


def claims_for(org_id: str, role: str = "OWNER", user_id: str | None = None) -> str:
    """A verified-claims payload shaped exactly like a Supabase access token.

    org_id / branch_id / role live under `app_metadata` because that is where
    002d_rls_hardening.sql:52-65 looks for them. Getting this shape wrong is the
    single most likely way for this design to fail silently.
    """
    return json.dumps(
        {
            "sub": user_id or "00000000-0000-0000-0000-0000000000aa",
            "role": "authenticated",
            "aud": "authenticated",
            "app_metadata": {"org_id": org_id, "role": role},
        }
    )


async def g1(conn: asyncpg.Connection) -> None:
    print(f"\n{'=' * 72}\nG1 — claims injection drives the RLS helpers\n{'=' * 72}")

    # Step 1: read the helper definitions from the live DB, not from the repo.
    # The repo file is what we intended; pg_get_functiondef is what is deployed.
    for fn in ("current_org_id", "current_role_name", "current_branch_id"):
        try:
            src = await conn.fetchval(
                "SELECT pg_get_functiondef(p.oid) FROM pg_proc p "
                "JOIN pg_namespace n ON n.oid = p.pronamespace "
                "WHERE n.nspname = 'public' AND p.proname = $1",
                fn,
            )
        except Exception as e:  # noqa: BLE001
            check(f"read deployed definition of public.{fn}()", False, f"{type(e).__name__}: {e}")
            continue
        if not src:
            check(f"public.{fn}() exists", False, "not found in the live database")
            continue
        uses_auth_jwt = "auth.jwt()" in src
        uses_setting = "request.jwt.claim" in src
        check(
            f"public.{fn}() resolves from auth.jwt() or request.jwt.claims",
            uses_auth_jwt or uses_setting,
            f"auth.jwt()={uses_auth_jwt} current_setting={uses_setting}",
        )
        if uses_setting and not uses_auth_jwt:
            print(
                "         NOTE: singular `request.jwt.claim.<key>` form detected --\n"
                "         doc 02 §9 says set BOTH settings in that case."
            )

    # Step 2: the round trip that actually matters, inside one transaction.
    tx = conn.transaction()
    await tx.start()
    try:
        await conn.execute("SET LOCAL ROLE authenticated")
        check("SET LOCAL ROLE authenticated succeeds", True)

        await conn.execute(
            "SELECT set_config('request.jwt.claims', $1, true)", claims_for(ORG_ID)
        )

        seen_role = await conn.fetchval("SELECT current_user")
        check("current_user is now `authenticated`", seen_role == "authenticated", f"got {seen_role!r}")

        # auth.jwt() specifically -- this is the assertion the plan was missing.
        jwt_org = await conn.fetchval(
            "SELECT auth.jwt() -> 'app_metadata' ->> 'org_id'"
        )
        check(
            "auth.jwt() sees the injected app_metadata.org_id",
            jwt_org == ORG_ID,
            f"got {jwt_org!r}",
        )

        got_org = await conn.fetchval("SELECT public.current_org_id()")
        check(
            "public.current_org_id() returns the injected org",
            str(got_org) == ORG_ID,
            f"got {got_org!r}",
        )

        got_role = await conn.fetchval("SELECT public.current_role_name()")
        check(
            "public.current_role_name() returns the injected role",
            got_role == "OWNER",
            f"got {got_role!r}",
        )

        # Step 3: RLS actually filters. A helper returning the right value proves
        # the plumbing; only a policy-gated SELECT proves the gate.
        rows = await conn.fetch(
            "SELECT DISTINCT org_id FROM public.customers LIMIT 50"
        )
        orgs = {str(r["org_id"]) for r in rows}
        check(
            "policy-gated SELECT returns ONLY the injected org's rows",
            orgs.issubset({ORG_ID}),
            f"distinct org_ids seen: {orgs or '{} (no rows -- inconclusive, use an org with data)'}",
        )
        if not orgs:
            print(
                "         WARNING: zero rows. This cannot distinguish 'RLS works'\n"
                "         from 'the org is empty'. Re-run with an org that has customers."
            )

        # Step 4: cross-tenant negative. The test that would catch a missing policy.
        if OTHER_ORG_ID:
            leaked = await conn.fetchval(
                "SELECT count(*) FROM public.customers WHERE org_id = $1",
                OTHER_ORG_ID,
            )
            check(
                "another org's rows are invisible under these claims",
                leaked == 0,
                f"visible rows from the other org: {leaked}",
            )
        else:
            print("  [skip] cross-tenant negative -- set G1_OTHER_ORG_ID to run it")
    finally:
        await tx.rollback()  # read-only spike: never commit

    # Step 5: identity must not survive the transaction. This is the property that
    # makes a shared pool safe, and the one a bare `SET` would silently break.
    after_user = await conn.fetchval("SELECT current_user")
    check(
        "role is discarded after the transaction ends",
        after_user != "authenticated",
        f"current_user is now {after_user!r}",
    )
    after_claims = await conn.fetchval(
        "SELECT current_setting('request.jwt.claims', true)"
    )
    check(
        "claims are discarded after the transaction ends",
        not after_claims,
        f"leftover claims: {after_claims!r}",
    )


async def g2(conn: asyncpg.Connection) -> None:
    print(f"\n{'=' * 72}\nG2 — managed Supabase permits the role grant + switch\n{'=' * 72}")

    exists = await conn.fetchval(
        "SELECT 1 FROM pg_roles WHERE rolname = $1", GATEWAY_ROLE
    )
    created_here = False

    if exists:
        print(f"  [note] role {GATEWAY_ROLE} already exists -- not recreating, not dropping")
    else:
        try:
            await conn.execute(f"CREATE ROLE {GATEWAY_ROLE} NOLOGIN")
            created_here = True
            check(f"CREATE ROLE {GATEWAY_ROLE} NOLOGIN", True)
        except Exception as e:  # noqa: BLE001
            check(f"CREATE ROLE {GATEWAY_ROLE}", False, f"{type(e).__name__}: {e}")
            return

    try:
        try:
            await conn.execute(f"GRANT authenticated TO {GATEWAY_ROLE}")
            check("GRANT authenticated TO ai_gateway is permitted", True)
        except Exception as e:  # noqa: BLE001
            check(
                "GRANT authenticated TO ai_gateway is permitted",
                False,
                f"{type(e).__name__}: {e}  <-- doc 02 §9 Gate 2 fails; report before changing anything",
            )
            return

        # PostgreSQL 16 split role membership into three independent options:
        # ADMIN (may grant onwards), SET (may `SET ROLE` to it), INHERIT (gets its
        # privileges ambiently). `CREATE ROLE` gives its creator ADMIN only —
        # verified on this database: pg_auth_members showed
        # {admin_option: True, set_option: False, inherit_option: False}.
        #
        # So the connecting role needs an EXPLICIT `WITH SET TRUE` before it can
        # switch, and the S1 migration must contain that clause. Without it the
        # gateway raises "permission denied to set role" at runtime — which reads
        # like a platform restriction and is really a missing grant.
        #
        # `INHERIT FALSE` is deliberate and load-bearing: the gateway must hold
        # authority only while it has explicitly switched, never ambiently
        # (doc 02 §4). Membership alone must confer nothing.
        try:
            await conn.execute(
                f"GRANT {GATEWAY_ROLE} TO CURRENT_USER WITH SET TRUE, INHERIT FALSE"
            )
            check("GRANT ai_gateway TO CURRENT_USER WITH SET TRUE (PG16+ requirement)", True)
        except Exception as e:  # noqa: BLE001
            check(
                "GRANT ai_gateway TO CURRENT_USER WITH SET TRUE (PG16+ requirement)",
                False,
                f"{type(e).__name__}: {e}",
            )

        # Does the switch work *as* that role? Nested transaction, rolled back.
        # Each step takes its own savepoint: a failed SET ROLE aborts the
        # transaction, and every later probe would then report a misleading
        # InFailedSQLTransactionError instead of its own real result.
        tx = conn.transaction()
        await tx.start()
        try:
            await conn.execute("SAVEPOINT sp_switch")
            try:
                await conn.execute(f"SET LOCAL ROLE {GATEWAY_ROLE}")
                who_gw = await conn.fetchval("SELECT current_user")
                await conn.execute("RELEASE SAVEPOINT sp_switch")
                check(
                    f"connecting role can SET LOCAL ROLE {GATEWAY_ROLE}",
                    who_gw == GATEWAY_ROLE,
                    f"got {who_gw!r}",
                )
            except Exception as e:  # noqa: BLE001
                await conn.execute("ROLLBACK TO SAVEPOINT sp_switch")
                check(
                    f"connecting role can SET LOCAL ROLE {GATEWAY_ROLE}",
                    False,
                    f"{type(e).__name__}: {e}",
                )

            # The real gateway path: from inside ai_gateway, reach `authenticated`.
            await conn.execute("SAVEPOINT sp_auth")
            try:
                await conn.execute("SET LOCAL ROLE authenticated")
                who = await conn.fetchval("SELECT current_user")
                await conn.execute("RELEASE SAVEPOINT sp_auth")
                check(
                    "ai_gateway can SET LOCAL ROLE authenticated",
                    who == "authenticated",
                    f"got {who!r}",
                )
            except Exception as e:  # noqa: BLE001
                await conn.execute("ROLLBACK TO SAVEPOINT sp_auth")
                check(
                    "ai_gateway can SET LOCAL ROLE authenticated",
                    False,
                    f"{type(e).__name__}: {e}",
                )

            # Membership must confer nothing on its own (INHERIT FALSE above).
            # If this reads rows, a forgotten claims injection would silently
            # read with ambient authority instead of failing closed.
            await conn.execute("SAVEPOINT sp_ambient")
            try:
                await conn.execute("RESET ROLE")
                await conn.execute(f"SET LOCAL ROLE {GATEWAY_ROLE}")
                seen = await conn.fetchval("SELECT count(*) FROM public.customers")
                await conn.execute("RELEASE SAVEPOINT sp_ambient")
                check(
                    "ai_gateway reads NO rows without claims injected (fails closed)",
                    seen == 0,
                    f"rows visible with no claims: {seen}",
                )
            except Exception as e:  # noqa: BLE001
                await conn.execute("ROLLBACK TO SAVEPOINT sp_ambient")
                check(
                    "ai_gateway reads NO rows without claims injected (fails closed)",
                    False,
                    f"{type(e).__name__}: {e}",
                )
        finally:
            await tx.rollback()

        # The role must hold no privileges of its own, so a forgotten role switch
        # fails loudly instead of reading with ambient authority (doc 02 §4).
        own_privs = await conn.fetchval(
            """
            SELECT count(*) FROM information_schema.table_privileges
            WHERE grantee = $1
            """,
            GATEWAY_ROLE,
        )
        check(
            "ai_gateway holds no table privileges of its own",
            own_privs == 0,
            f"direct table grants: {own_privs}",
        )

        bypass = await conn.fetchval(
            "SELECT rolbypassrls FROM pg_roles WHERE rolname = $1", GATEWAY_ROLE
        )
        check("ai_gateway does NOT have BYPASSRLS", bypass is False, f"rolbypassrls={bypass}")
    finally:
        if created_here:
            try:
                await conn.execute(f"REVOKE authenticated FROM {GATEWAY_ROLE}")
                await conn.execute(f"REVOKE {GATEWAY_ROLE} FROM CURRENT_USER")
                await conn.execute(f"DROP ROLE {GATEWAY_ROLE}")
                print(f"  [note] cleaned up: dropped {GATEWAY_ROLE} (the spike created it)")
            except Exception as e:  # noqa: BLE001
                print(f"  [note] could NOT drop {GATEWAY_ROLE}: {e}  -- drop it by hand")


async def main() -> int:
    if not DB_URL:
        print(
            "Cannot run: no connection string.\n\n"
            "  AI_DATABASE_URL is not set. Supply the Supabase Postgres URL:\n"
            "    Dashboard -> Project Settings -> Database -> Connection string (URI)\n\n"
            "  AI_DATABASE_URL=postgresql://... G1_ORG_ID=<uuid> \\\n"
            "    python gemini-orchestrator/tests/spikes/g1_g2_claims_injection.py\n\n"
            "  G2's role checks additionally need the `postgres` role."
        )
        return 2
    if not ORG_ID:
        print("Cannot run: G1_ORG_ID is not set (needs a real org uuid to assert against).")
        return 2

    # statement_cache_size=0: required if the URL points at Supabase's transaction-mode
    # pooler (port 6543) -- prepared statements do not survive it. Doc 02 §6(e).
    try:
        conn = await asyncpg.connect(DB_URL, statement_cache_size=0)
    except Exception as e:  # noqa: BLE001
        print(f"Cannot run: could not connect. {type(e).__name__}: {e}")
        return 2

    try:
        who = await conn.fetchval("SELECT current_user")
        ver = await conn.fetchval("SELECT version()")
        print(f"connected as {who!r}\n{ver.split(',')[0]}")

        await g1(conn)
        if SKIP_G2:
            print(f"\n{'=' * 72}\nG2 — SKIPPED (--skip-g2)\n{'=' * 72}")
        else:
            await g2(conn)
    finally:
        await conn.close()

    failed = [n for n, ok, _ in results if not ok]
    print(f"\n{'=' * 72}\nVERDICT\n{'=' * 72}")
    print(f"  {len(results) - len(failed)}/{len(results)} checks passed")
    if failed:
        print("\n  FAILED:")
        for n in failed:
            print(f"    - {n}")
        print(
            "\n  Do NOT write app/db/gateway.py yet. Per doc 02 §9, a failure here\n"
            "  changes the mechanism: fall back to Mode B (ai_worker) plus a mandatory\n"
            "  tenant predicate and a query builder that refuses to compile without one.\n"
            "  Report the output above before changing any document."
        )
        return 1

    print(
        "\n  Both gates pass. Claims injection is a valid mechanism:\n"
        "  `ai` stays off Supabase's Exposed schemas list, and RLS still evaluates\n"
        "  as the calling user. F1 (app/db/gateway.py) is unblocked.\n"
        "\n  Carry into F1: claims MUST nest org_id/branch_id/role under\n"
        "  `app_metadata` -- top-level keys round-trip and still yield NULL."
    )
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
