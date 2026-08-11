"""The one place `query_data` actually touches the gateway.

Reference: docs/architecture/10-file-layout.md §2-§3 (the dependency rule).

Per doc 10 §3's layer contract, `services/` MAY import `db/` directly;
`tools/` and `agents/` may NOT. `compiler.py`'s `compile_and_run` deliberately
takes a loosely-typed `conn`/`ctx` so its own unit tests need no database
(test_semantic.py). This module is the thin, actually-typed orchestration
above it — build a `TenantContext`, open a gateway session, compile and run
— so that `tools/analyst_tool.py` (which needs the result but must not
import `db.gateway`/`db.context` itself) has exactly one function to call.
"""
from __future__ import annotations

from ...db.context import TenantContext
from ...db.gateway import get_gateway
from .compiler import compile_and_run
from .query_spec import QueryResult, QuerySpec


async def run_query_data(
    *,
    org_id: str,
    user_id: str,
    role: str | None,
    branch_id: str | None,
    request_id: str,
    spec: QuerySpec,
) -> QueryResult:
    """Build a Mode A TenantContext from plain identity values and run `spec`.

    Takes primitives, not a pre-built AuthContext/TenantContext, so the
    caller (tools/analyst_tool.py) never has to import `db.context` either
    — it only ever reads `tool_context.state` via `app.supa`'s existing
    helpers and hands the raw strings across this one boundary.
    """
    ctx = TenantContext.from_auth(
        _StateAsAuth(org_id=org_id, user_id=user_id, role=role, branch_id=branch_id),
        request_id=request_id,
    )
    gateway = get_gateway()
    async with gateway.session(ctx) as conn:
        return await compile_and_run(conn, ctx, spec)


class _StateAsAuth:
    """Minimal duck-typed shim matching what `TenantContext.from_auth` reads
    (`.org_id` / `.user_id` / `.role` / `.branch_id`) — see db/context.py's
    own docstring: it is typed loosely on purpose so this module need not
    import `app.auth.AuthContext` (which sits above `db/` in the dependency
    rule) just to reuse the one classmethod that already builds the
    app_metadata-nested claims JSON correctly (G1's measured contract).
    """

    def __init__(self, *, org_id: str, user_id: str, role: str | None, branch_id: str | None) -> None:
        self.org_id = org_id
        self.user_id = user_id
        self.role = role
        self.branch_id = branch_id
