"""ErrorCode — the closed enum from docs/architecture/09-data-contracts.md §2 —
and the mapping from asyncpg/connection failures onto it.

Nothing in `app/db/` raises a bare asyncpg exception past this module. Per
00-principles.md R5, a tool raising into the model is forbidden (I7); the
`@tool` envelope decorator (F6, a later task) is what turns a `GatewayError`
into the `{"ok": False, "error": {...}}` shape. This module's job is narrower:
give that decorator (and anything else calling the gateway) a typed exception
with a code already attached, instead of a raw driver exception it would have
to `isinstance`-sniff itself.
"""
from __future__ import annotations

import asyncio
from enum import Enum
from typing import Optional


class ErrorCode(str, Enum):
    """Closed enum. Adding one is a change to docs/architecture/09-data-contracts.md."""

    NOT_AUTHENTICATED = "NOT_AUTHENTICATED"
    NOT_PERMITTED = "NOT_PERMITTED"
    NO_DATA = "NO_DATA"
    NEEDS_SETUP = "NEEDS_SETUP"
    INVALID_INPUT = "INVALID_INPUT"
    TRUNCATED = "TRUNCATED"
    UPSTREAM_UNAVAILABLE = "UPSTREAM_UNAVAILABLE"
    TIMEOUT = "TIMEOUT"
    INTERNAL = "INTERNAL"


class GatewayError(Exception):
    """The only exception type that crosses out of app/db/.

    Carries a code from the closed enum plus an owner-safe message. `hint` is
    the owner-facing next action for NEEDS_SETUP (doc 09 §1).
    """

    def __init__(self, code: ErrorCode, message: str, *, hint: Optional[str] = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.hint = hint

    def __repr__(self) -> str:  # pragma: no cover - debugging aid only
        return f"GatewayError(code={self.code!r}, message={self.message!r})"


def map_connection_error(exc: BaseException) -> GatewayError:
    """Classify a failure raised while acquiring/using the gateway's pool.

    Deliberately narrow: this only recognises the asyncpg/stdlib exception
    shapes the gateway itself can produce (statement timeout, role-switch
    denial, pool exhaustion, connection loss). It does not attempt to guess
    at application-level errors (e.g. a SECURITY DEFINER function's own
    RAISE) — those are mapped at the call site, which knows what it asked for.

    asyncpg is imported lazily inside the function so this module — and
    ErrorCode/GatewayError, which callers above db/ need to reference for
    envelope construction — stays importable without the driver installed.
    """
    import asyncpg

    if isinstance(exc, asyncio.TimeoutError):
        # Pool acquire exceeded its 5s budget (doc 04 §3) — a resource
        # contention symptom, not a slow query. Framed as "try again", not
        # "narrow your query".
        return GatewayError(
            ErrorCode.UPSTREAM_UNAVAILABLE,
            "The database is busy. Please try again in a moment.",
        )

    if isinstance(exc, asyncpg.QueryCanceledError):
        # SET LOCAL statement_timeout fired. No retry — it will time out
        # again on the same query (doc 04 §4).
        return GatewayError(
            ErrorCode.TIMEOUT,
            "That query took too long to run. Try a narrower range.",
        )

    if isinstance(
        exc,
        (
            asyncpg.InvalidAuthorizationSpecificationError,
            asyncpg.InsufficientPrivilegeError,
        ),
    ):
        # SET LOCAL ROLE denied, or a query ran under a role with no grant.
        # Distinct from NO_DATA on purpose (D-048): this is a permissions
        # failure, not an empty result, and the owner sees a different message
        # for each.
        return GatewayError(
            ErrorCode.NOT_PERMITTED,
            "This action needs owner access.",
        )

    if isinstance(
        exc,
        (
            asyncpg.TooManyConnectionsError,
            asyncpg.CannotConnectNowError,
            asyncpg.ConnectionDoesNotExistError,
            asyncpg.ConnectionFailureError,
            OSError,
        ),
    ):
        return GatewayError(
            ErrorCode.UPSTREAM_UNAVAILABLE,
            "The database is temporarily unavailable. Please try again in a moment.",
        )

    # Anything else is our bug, not the caller's — F6 in the doc 04 taxonomy.
    return GatewayError(
        ErrorCode.INTERNAL,
        "Something went wrong on our side.",
    )
