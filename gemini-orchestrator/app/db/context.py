"""TenantContext — the identity carried into every gateway session.

Reference: docs/architecture/02-identity-and-data-access.md §3, §6.

Frozen and passed explicitly down every layer (00-principles.md §4 rule 3): a
function needing the tenant takes a `TenantContext` parameter. It does not
reach for a ContextVar — that exists only at the ADK boundary, in app/agent.py.

The one thing in this module that is load-bearing rather than bookkeeping is
`claims_json`: it MUST nest org_id / branch_id / role under "app_metadata",
exactly like a real Supabase access token. That shape is not a style choice —
it is what G1 measured against the live database (see
tests/spikes/g1_g2_claims_injection.py and DECISIONS.md's app_metadata note).
Top-level keys round-trip through `current_setting` and still yield NULL from
every RLS helper: a silent, total RLS failure that presents as "no rows".
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from enum import Enum
from typing import Optional


class Mode(str, Enum):
    """Which of the two access modes a session runs under.

    Mode A (USER) switches into `authenticated` and injects verified claims.
    Mode B (SERVICE) switches into `ai_worker` with no claims at all — there is
    no JWT on the scheduled path, so there is no ambient tenant to inject.
    Mode C (anonymous token resolution) never goes through the gateway; it is a
    SECURITY DEFINER function call and has no TenantContext at all.
    """

    USER = "USER"
    SERVICE = "SERVICE"


# Doc 04 §3: 15s interactive / 60s service statement timeout.
DEFAULT_USER_TIMEOUT_MS = 15_000
DEFAULT_SERVICE_TIMEOUT_MS = 60_000


@dataclass(frozen=True)
class TenantContext:
    """Everything the gateway needs to open a correctly-scoped session.

    `claims_json` is None in SERVICE mode — Mode B has no JWT, so there is
    nothing to inject; tenancy there comes from server-side enumeration only
    (I4), never from this object's org_id/branch_id being used as a query
    parameter that a caller could otherwise forge.
    """

    mode: Mode
    org_id: str
    branch_id: Optional[str]
    user_id: Optional[str]          # None in SERVICE
    role: Optional[str]             # 'OWNER' | 'MANAGER' | 'STAFF' | 'APPRENTICE'; None in SERVICE
    claims_json: Optional[str]      # None in SERVICE; app_metadata-nested JSON in USER
    request_id: str
    timeout_ms: int = field(default=DEFAULT_USER_TIMEOUT_MS)

    @classmethod
    def from_auth(cls, auth, request_id: str, *, timeout_ms: Optional[int] = None) -> "TenantContext":
        """Build a Mode A context from a verified `AuthContext` (app/auth.py).

        `auth` is typed loosely (duck-typed on .org_id/.user_id/.role) rather
        than importing app.auth here, to keep this module free of anything
        above db/ in the dependency rule (doc 10 §2).
        """
        org_id = getattr(auth, "org_id", None)
        if not org_id:
            raise ValueError("AuthContext has no org_id; cannot build a USER TenantContext")
        role = getattr(auth, "role", None)
        branch_id = getattr(auth, "branch_id", None)
        user_id = getattr(auth, "user_id", None)

        claims = {
            "sub": str(user_id) if user_id else None,
            "role": "authenticated",
            "aud": "authenticated",
            "app_metadata": {
                "org_id": str(org_id),
                **({"branch_id": str(branch_id)} if branch_id else {}),
                **({"role": role} if role else {}),
            },
        }
        return cls(
            mode=Mode.USER,
            org_id=str(org_id),
            branch_id=str(branch_id) if branch_id else None,
            user_id=str(user_id) if user_id else None,
            role=role,
            claims_json=json.dumps(claims),
            request_id=request_id,
            timeout_ms=timeout_ms if timeout_ms is not None else DEFAULT_USER_TIMEOUT_MS,
        )

    @classmethod
    def service(
        cls,
        *,
        org_id: str,
        branch_id: Optional[str],
        request_id: str,
        timeout_ms: Optional[int] = None,
    ) -> "TenantContext":
        """Build a Mode B context. `org_id` MUST come from server-side
        enumeration (I4) — never from a request body, never from a scheduler
        payload. See doc 02 §3 Mode B.
        """
        if not org_id:
            raise ValueError("Mode B requires an enumerated org_id; refusing to build an ambient context")
        return cls(
            mode=Mode.SERVICE,
            org_id=str(org_id),
            branch_id=str(branch_id) if branch_id else None,
            user_id=None,
            role=None,
            claims_json=None,
            request_id=request_id,
            timeout_ms=timeout_ms if timeout_ms is not None else DEFAULT_SERVICE_TIMEOUT_MS,
        )
