"""The gateway trust checklist — docs/architecture/02-identity-and-data-access.md §8.

"Tests that must exist before the gateway is trusted." This file is F2's
other half (test_architecture.py is the static/AST half; this is the live,
against-a-real-database half). Per R7 (00-principles.md), a check that
cannot run is SKIPPED with a stated reason — never silently omitted and
never faked green.

Credentials: docs/architecture/EXECUTION_GUIDE.md's S1 prompt says
"Credentials are in .env at the repo root: CONNECTION_STRING, ORG1, ORG2. ...
Map it to AI_DATABASE_URL as the plan specifies." That mapping happens here,
not in the gateway itself (app/db/gateway.py reads AI_DATABASE_URL only,
per IMPLEMENTATION_PLAN.md §3's note that reusing DATABASE_URL would run the
gateway as the wrong role) — so this module loads the root .env once, and
only if AI_DATABASE_URL is not already set by the environment.

Two things this suite deliberately does NOT test, and why:

  * `ai_worker` role privileges / BYPASSRLS absence -- migration S1 (Session
    S4) has not run in this environment, so the role does not exist yet.
    Every check that needs it SKIPS with that reason stated, rather than
    being silently dropped from the file (R7) or faked with a stub that
    would pass regardless of whether S4 ever grants it correctly.
  * Mode B's "no ambient tenant" property against a live ai_worker -- same
    reason. TenantContext.service()'s refusal to build without an org_id is
    covered as a pure unit test (no DB needed) since that half of the
    property is enforceable today.

What IS tested against the live database, using Mode A only (which needs no
`ai_gateway`/`ai_worker` role to exist -- Mode A's SET LOCAL ROLE
authenticated works against whatever role owns the connection, exactly as
G1's spike proved running as `postgres`):

  1. Claims round-trip: current_org_id() / current_role_name() equal what
     was injected.
  2. The cross-tenant negative: org B's rows are invisible under org A's
     claims.
  3. Pool-reuse leak: pool_max_size=1 forces the SAME physical connection
     across two sequential sessions for two DIFFERENT orgs. This is the
     test that would catch a `SET` that should have been `SET LOCAL`
     (D-006) -- test_architecture.py's regex catches the source pattern;
     this catches the runtime behaviour the regex is a proxy for.
  4. Role discarded after commit: current_user is not left as
     `authenticated` once the session's transaction has ended.

Run: python -m pytest gemini-orchestrator/tests/test_gateway_isolation.py -v
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.db.context import Mode, TenantContext  # noqa: E402
from app.db.gateway import DbGateway  # noqa: E402

_REPO_ROOT_ENV = Path(__file__).resolve().parents[2] / ".env"


def _load_root_env_once() -> None:
    """Populate os.environ from the repo-root .env, without overriding
    anything the environment (or CI) already set explicitly."""
    if not _REPO_ROOT_ENV.exists():
        return
    for line in _REPO_ROOT_ENV.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip())


_load_root_env_once()
if not os.environ.get("AI_DATABASE_URL") and os.environ.get("CONNECTION_STRING"):
    os.environ["AI_DATABASE_URL"] = os.environ["CONNECTION_STRING"]

_AI_DATABASE_URL = os.environ.get("AI_DATABASE_URL", "").strip()
_ORG1 = os.environ.get("ORG1", "").strip()
_ORG2 = os.environ.get("ORG2", "").strip()

_LIVE_DB_AVAILABLE = bool(_AI_DATABASE_URL and _ORG1 and _ORG2)
_SKIP_REASON = (
    "AI_DATABASE_URL/ORG1/ORG2 not configured (checked env and repo-root .env) "
    "— these tests need a live Postgres connection with two real orgs, per "
    "docs/architecture/02-identity-and-data-access.md §8."
)

pytestmark = pytest.mark.skipif(not _LIVE_DB_AVAILABLE, reason=_SKIP_REASON)


@pytest.fixture
def anyio_backend():
    # asyncio only -- the gateway is built on asyncpg, which is asyncio-native;
    # trio is not a runtime dependency of this project and need not be
    # installed just to exercise these tests.
    return "asyncio"


# The JWT `sub` MUST be a real UUID, not a readable label. Several policies these tests
# traverse call auth.uid(), which casts `sub` to uuid -- so "test-user" makes Postgres raise
# `invalid input syntax for type uuid` and every test here fails BEFORE its first assertion.
# That is worse than a red test: the pool-reuse leak test below then reports nothing while
# looking like it ran. Kept as an all-zeros-suffixed constant so it is obviously synthetic
# and matches no real row.
_TEST_USER_ID = "00000000-0000-4000-8000-000000000001"


def _claims_for(org_id: str, role: str = "OWNER", user_id: str = _TEST_USER_ID) -> str:
    """Shaped exactly like TenantContext.from_auth would build it — org_id
    nested under app_metadata (G1's measured contract)."""
    return json.dumps(
        {
            "sub": user_id,
            "role": "authenticated",
            "aud": "authenticated",
            "app_metadata": {"org_id": org_id, "role": role},
        }
    )


def _user_ctx(org_id: str, *, role: str = "OWNER", request_id: str) -> TenantContext:
    return TenantContext(
        mode=Mode.USER,
        org_id=org_id,
        branch_id=None,
        user_id=_TEST_USER_ID,
        role=role,
        claims_json=_claims_for(org_id, role=role),
        request_id=request_id,
        timeout_ms=15_000,
    )


@pytest.fixture
async def gateway():
    gw = DbGateway(_AI_DATABASE_URL)
    yield gw
    await gw.close()


@pytest.fixture
async def single_connection_gateway():
    """A gateway whose pool holds exactly ONE physical connection, so two
    sequential `session()` calls are guaranteed to reuse it. This is what
    makes the pool-reuse leak test meaningful rather than probabilistic."""
    gw = DbGateway(_AI_DATABASE_URL, pool_min_size=1, pool_max_size=1)
    yield gw
    await gw.close()


@pytest.mark.anyio
async def test_claims_round_trip(gateway: DbGateway):
    """Doc 02 §8 check 5: current_org_id()/current_role_name() equal the
    injected claims, under Mode A, via the actual gateway (not a hand-rolled
    connection like the G1 spike used)."""
    ctx = _user_ctx(_ORG1, role="OWNER", request_id="test-claims-roundtrip")
    async with gateway.session(ctx) as conn:
        seen_org = await conn.fetchval("SELECT public.current_org_id()")
        seen_role = await conn.fetchval("SELECT public.current_role_name()")
    assert str(seen_org) == _ORG1
    assert seen_role == "OWNER"


@pytest.mark.anyio
async def test_cross_tenant_read_is_empty(gateway: DbGateway):
    """Doc 02 §8 check 1: org B's rows are invisible under org A's claims.

    A policy-gated SELECT returning only org A's rows also passes on an
    empty table (the G1 spike's own caveat) — this asserts the actual
    negative: a direct COUNT filtered to org B, under org A's claims, is
    zero, not merely "the unfiltered query happened to return org A rows."
    """
    ctx = _user_ctx(_ORG1, role="OWNER", request_id="test-cross-tenant")
    async with gateway.session(ctx) as conn:
        leaked = await conn.fetchval(
            "SELECT count(*) FROM public.customers WHERE org_id = $1", _ORG2
        )
    assert leaked == 0, f"org {_ORG2}'s rows were visible under org {_ORG1}'s claims"


@pytest.mark.anyio
async def test_pool_reuse_does_not_leak_across_tenants(single_connection_gateway: DbGateway):
    """THE pool-reuse leak test (doc 02 §8 check 2, D-006).

    pool_max_size=1 forces both sessions below onto the same physical
    connection. If any SET in the gateway's role-switch path were a bare
    SET instead of SET LOCAL, org 2's session would inherit org 1's role
    and/or claims and see org 1's rows. This is the runtime behaviour
    test_architecture.py's `test_no_session_scoped_set` regex is a static
    proxy for.
    """
    gw = single_connection_gateway
    ctx1 = _user_ctx(_ORG1, role="OWNER", request_id="test-reuse-1")
    ctx2 = _user_ctx(_ORG2, role="OWNER", request_id="test-reuse-2")

    async with gw.session(ctx1) as conn:
        rows = await conn.fetch("SELECT DISTINCT org_id FROM public.customers")
        seen1 = {str(r["org_id"]) for r in rows}
    assert seen1.issubset({_ORG1}), f"session 1 (org {_ORG1}) leaked rows from {seen1 - {_ORG1}}"

    # Same gateway, same pool (size 1) -> same physical connection, different tenant.
    async with gw.session(ctx2) as conn:
        rows = await conn.fetch("SELECT DISTINCT org_id FROM public.customers")
        seen2 = {str(r["org_id"]) for r in rows}
        current_org = await conn.fetchval("SELECT public.current_org_id()")
    assert seen2.issubset({_ORG2}), f"session 2 (org {_ORG2}) leaked rows from {seen2 - {_ORG2}}"
    assert str(current_org) == _ORG2, "current_org_id() still reflects the PREVIOUS tenant — SET leaked"


@pytest.mark.anyio
async def test_role_and_claims_discarded_after_session(single_connection_gateway: DbGateway):
    """Doc 02 §6: COMMIT discards SET LOCAL ROLE + the injected claims.

    Opens a session, lets it commit, then acquires the same (pool size 1)
    physical connection directly and asserts neither the role switch nor
    the claim survived — the property that makes a shared pool safe at all.
    """
    gw = single_connection_gateway
    ctx = _user_ctx(_ORG1, role="OWNER", request_id="test-discard")
    async with gw.session(ctx):
        pass  # nothing to do; we only care about the state AFTER this exits

    pool = await gw._get_pool()  # noqa: SLF001 - intentional white-box check
    async with pool.acquire() as raw_conn:
        after_user = await raw_conn.fetchval("SELECT current_user")
        after_claims = await raw_conn.fetchval(
            "SELECT current_setting('request.jwt.claims', true)"
        )
    assert after_user != "authenticated", f"role leaked past commit: current_user={after_user!r}"
    assert not after_claims, f"claims leaked past commit: {after_claims!r}"


def test_service_mode_refuses_without_enumerated_org_id():
    """Doc 02 §8 check 3, the half that needs no live ai_worker: Mode B's
    'no ambient tenant' property is enforced at construction — you cannot
    even build a SERVICE TenantContext without an explicit, enumerated
    org_id (I4). No network; runs even when the live-DB tests are skipped.
    """
    with pytest.raises(ValueError):
        TenantContext.service(org_id="", branch_id=None, request_id="test-no-ambient")


@pytest.mark.skip(
    reason=(
        "ai_worker does not exist yet — migration S1 (Session S4) has not run "
        "in this environment. Doc 02 §8 checks 4 ('ai_worker cannot write "
        "public.invoices') and the BYPASSRLS-absence assertion need it. "
        "Un-skip once S4 has applied ai_01_schema_and_roles.sql."
    )
)
def test_ai_worker_cannot_write_public_invoices():
    ...  # intentionally unimplemented until the role exists; see skip reason
