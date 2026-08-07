"""DbGateway — THE ONLY module in the codebase that owns a Postgres connection.

Reference: docs/architecture/02-identity-and-data-access.md §6 (the six
load-bearing details), §9 (the two measured STOP GATE facts), DECISIONS.md
D-052. This is F1 — the most security-sensitive module in the build, because
everything else in `data/` and `services/` reads through it.

The orchestrator becomes its own PostgREST for the `ai` schema: per request it
replicates exactly what PostgREST does — BEGIN, SET LOCAL ROLE, inject
verified claims, run queries, COMMIT (which discards the role and the claims
with it). RLS then evaluates identically for `public` and `ai`, and `ai` never
needs to go on Supabase's Exposed schemas list.

Both gates measured against the live database (PG 17.6, 20/20 checks, two real
orgs) are load-bearing here, not just historical context:

  G1 -> claims MUST nest org_id/branch_id/role under "app_metadata"
        (TenantContext.claims_json already builds them that way; see
        app/db/context.py). Top-level keys round-trip through
        current_setting and still yield NULL from every RLS helper.
  G2 -> the ai_gateway role's membership grant needs the role-switch
        permission plus INHERIT FALSE (D-052). That clause belongs in
        migration S1, not here -- but INHERIT FALSE is exactly why this
        module must never assume ambient privileges: a query issued before
        the role switch below completes reads with `ai_gateway`'s own
        authority, which is zero table grants, by construction.
"""
from __future__ import annotations

import asyncio
import logging
import os
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any, AsyncIterator, Optional

import asyncpg
from asyncpg import Connection, Pool

from .context import Mode, TenantContext
from .errors import ErrorCode, GatewayError, map_connection_error

logger = logging.getLogger("hivance.orchestrator.db.gateway")

# Fixed literals, chosen by TenantContext.mode -- NEVER interpolated from a
# claim or from ctx.role. A token claiming role: postgres must not become a
# role switch (doc 02 §6d). ctx.role ('OWNER'/'MANAGER'/...) is an app-level
# concept RLS policies read via current_role_name(); it never appears in a
# SET LOCAL ROLE statement.
_SQL_ROLE_USER = "authenticated"
_SQL_ROLE_SERVICE = "ai_worker"

# doc 04 §3: pool acquire budget. A slow query is a statement_timeout problem
# (bounded by TenantContext.timeout_ms below); a slow ACQUIRE is a pool
# contention problem and gets its own, tighter, budget.
POOL_ACQUIRE_TIMEOUT_S = 5.0

# doc 04 §8: "Pool size per instance | 2-5" -- instances x pool must stay
# under Supabase's connection cap.
DEFAULT_POOL_MIN_SIZE = 2
DEFAULT_POOL_MAX_SIZE = 5


@dataclass
class TenantConnection:
    """A connection already scoped to `ctx` for the lifetime of one transaction.

    Not a new API -- `data/` modules call the same asyncpg query methods they
    would on a raw Connection. What's added is `.ctx`, so a caller (or a
    future query-builder, per doc 02 §9's fallback posture) can assert a
    tenant predicate is present. Construction only ever happens *after* the
    role switch and claims injection have already run (see `DbGateway.session`
    below), so holding one of these is itself evidence the scoping happened.
    """

    _conn: Connection
    ctx: TenantContext

    async def fetch(self, query: str, *args: Any) -> list[Any]:
        return await self._conn.fetch(query, *args)

    async def fetchrow(self, query: str, *args: Any) -> Optional[Any]:
        return await self._conn.fetchrow(query, *args)

    async def fetchval(self, query: str, *args: Any) -> Any:
        return await self._conn.fetchval(query, *args)

    async def execute(self, query: str, *args: Any) -> str:
        return await self._conn.execute(query, *args)

    async def executemany(self, query: str, args: Any) -> None:
        await self._conn.executemany(query, args)


class DbGateway:
    """Owns the pool, the role switch, and the claims injection.

    One instance per process (see `get_gateway()`). Nothing else opens a
    connection, switches a role, or sets a claim -- that is what makes this
    module the single thing to audit for the whole security model in doc 02.
    """

    def __init__(
        self,
        dsn: str,
        *,
        pool_min_size: int = DEFAULT_POOL_MIN_SIZE,
        pool_max_size: int = DEFAULT_POOL_MAX_SIZE,
    ) -> None:
        self._dsn = dsn
        self._pool_min_size = pool_min_size
        self._pool_max_size = pool_max_size
        self._pool: Optional[Pool] = None
        self._pool_lock = asyncio.Lock()

    async def _get_pool(self) -> Pool:
        if self._pool is not None:
            return self._pool
        async with self._pool_lock:
            if self._pool is None:
                try:
                    self._pool = await asyncpg.create_pool(
                        self._dsn,
                        min_size=self._pool_min_size,
                        max_size=self._pool_max_size,
                        # Required whenever the DSN points at Supabase's
                        # transaction-mode pooler (port 6543): prepared
                        # statements do not survive it. Harmless otherwise.
                        # Doc 02 §6(e).
                        statement_cache_size=0,
                    )
                except Exception as exc:  # noqa: BLE001
                    raise map_connection_error(exc) from exc
        return self._pool

    async def _enter_mode(self, conn: Connection, ctx: TenantContext) -> None:
        """The per-session SET LOCAL sequence. Callable only from inside
        `session()`'s already-open transaction -- SET LOCAL is a no-op
        outside one (doc 02 §6b), so this must never be called bare.
        """
        if ctx.mode is Mode.USER:
            if not ctx.claims_json:
                # A USER context with no claims is a construction bug, not a
                # runtime condition to degrade from -- TenantContext.from_auth
                # always sets claims_json. Fail loudly rather than switch role
                # with nothing to inject (which would read with ai_gateway's
                # own zero privileges and look like an empty database).
                raise GatewayError(
                    ErrorCode.INTERNAL,
                    "Mode A session requested with no claims to inject.",
                )
            await conn.execute(f"SET LOCAL ROLE {_SQL_ROLE_USER}")
            await conn.execute(
                "SELECT set_config('request.jwt.claims', $1, true)",
                ctx.claims_json,  # parameterised -- never string-interpolated (doc 02 §6c)
            )
        else:
            await conn.execute(f"SET LOCAL ROLE {_SQL_ROLE_SERVICE}")

        # SET LOCAL cannot take a bind parameter; ctx.timeout_ms is our own
        # typed int (TenantContext), never request-controlled text, so this
        # interpolation carries no injection surface.
        await conn.execute(f"SET LOCAL statement_timeout = '{int(ctx.timeout_ms)}ms'")
        await conn.execute("SET LOCAL search_path = public, ai, pg_temp")

    @asynccontextmanager
    async def session(self, ctx: TenantContext) -> AsyncIterator[TenantConnection]:
        """Async context manager yielding a `TenantConnection` scoped to `ctx`.

        Usage:
            async with gateway.session(ctx) as conn:
                rows = await conn.fetch("SELECT ...", ...)

        COMMIT (on clean exit) or ROLLBACK (on exception) discards the role,
        the claims, the timeout and the search_path together -- there is no
        step where any of those could leak past this one transaction.
        """
        pool = await self._get_pool()
        try:
            async with pool.acquire(timeout=POOL_ACQUIRE_TIMEOUT_S) as conn:
                async with conn.transaction():  # SET LOCAL needs a transaction (doc 02 §6b)
                    await self._enter_mode(conn, ctx)
                    yield TenantConnection(conn, ctx)
                # COMMIT here -- role, claims, timeout, search_path all discarded.
        except GatewayError:
            raise
        except (asyncio.TimeoutError, asyncpg.PostgresError, OSError) as exc:
            logger.warning(
                "gateway session failed request_id=%s mode=%s org_id=%s: %s",
                ctx.request_id,
                ctx.mode.value,
                ctx.org_id,
                exc,
            )
            raise map_connection_error(exc) from exc

    async def close(self) -> None:
        if self._pool is not None:
            await self._pool.close()
            self._pool = None


def _ai_database_url() -> str:
    """AI_DATABASE_URL, deliberately never DATABASE_URL.

    DATABASE_URL is already consumed by ADK's DatabaseSessionService
    (session.py) for chat-thread persistence. Reusing it here would run the
    gateway as whatever role that service connects as -- defeating G2's
    entire point, which is that `ai_gateway` holds no table privileges of
    its own (IMPLEMENTATION_PLAN.md §3, "One environment note for F1").
    """
    dsn = os.environ.get("AI_DATABASE_URL", "").strip()
    if not dsn:
        raise RuntimeError(
            "AI_DATABASE_URL is not set. The gateway must connect as ai_gateway, "
            "a role separate from whatever DATABASE_URL's session-service role is "
            "(docs/architecture/IMPLEMENTATION_PLAN.md §3). Set AI_DATABASE_URL to "
            "the Supabase Postgres connection string for the ai_gateway role."
        )
    return dsn


_gateway_singleton: Optional[DbGateway] = None


def get_gateway() -> DbGateway:
    """Process-wide singleton. Pool creation itself is lazy (first `session()`
    call), so importing this module never opens a connection.
    """
    global _gateway_singleton
    if _gateway_singleton is None:
        _gateway_singleton = DbGateway(_ai_database_url())
    return _gateway_singleton
