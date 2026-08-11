"""Verify the *Supabase* access token forwarded by the PWA.

The token is minted by services/auth-bridge (ES256) and carries
org_id / branch_id / role in `app_metadata`. We verify its signature against
Supabase's published JWKS so forged/expired tokens are rejected at the edge.
RLS remains the ultimate tenant-isolation boundary: the same token is later
attached to every Supabase query the tools make (see app/supa.py).
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any, Optional

import jwt
from jwt import PyJWKClient

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
_JWKS_URL = f"{SUPABASE_URL}/auth/v1/.well-known/jwks.json" if SUPABASE_URL else ""
_ISSUER = f"{SUPABASE_URL}/auth/v1" if SUPABASE_URL else ""

# PyJWKClient caches keys in-memory and re-fetches when it sees an unknown `kid`.
_jwk_client: Optional[PyJWKClient] = PyJWKClient(_JWKS_URL) if _JWKS_URL else None


class AuthError(Exception):
    """Raised when a request cannot be authenticated. `status` maps to HTTP."""

    def __init__(self, message: str, status: int = 401):
        super().__init__(message)
        self.status = status


@dataclass
class AuthContext:
    """Verified identity + the raw token to forward to Supabase under RLS."""

    token: str
    user_id: str
    org_id: Optional[str]
    branch_id: Optional[str]
    role: Optional[str]
    # Billing entitlement (migration 027). None on tokens minted before it existed, which
    # plan_from_state() reads as FULL.
    plan_code: Optional[str] = None


def _extract_bearer(authorization: Optional[str]) -> str:
    if not authorization or not authorization.startswith("Bearer "):
        raise AuthError("Missing or malformed Authorization header")
    token = authorization.split("Bearer ", 1)[1].strip()
    if not token:
        raise AuthError("Empty bearer token")
    return token


def verify_supabase_jwt(authorization: Optional[str]) -> AuthContext:
    """Validate the Bearer token and return the caller's identity/claims."""
    if _jwk_client is None:
        raise AuthError("Auth is not configured (SUPABASE_URL missing)", status=500)

    token = _extract_bearer(authorization)
    try:
        signing_key = _jwk_client.get_signing_key_from_jwt(token)
        claims: dict[str, Any] = jwt.decode(
            token,
            signing_key.key,
            algorithms=["ES256"],
            audience="authenticated",
            issuer=_ISSUER,
            options={"require": ["exp", "iat", "sub"]},
            leeway=10,  # tolerate minor clock skew between the bridge and Cloud Run
        )
    except jwt.ExpiredSignatureError as exc:
        raise AuthError("Token expired") from exc
    except jwt.InvalidTokenError as exc:
        raise AuthError(f"Invalid token: {exc}") from exc
    except Exception as exc:  # JWKS fetch / network failure
        raise AuthError(f"Token verification failed: {exc}", status=503) from exc

    app_meta = claims.get("app_metadata") or {}
    return AuthContext(
        token=token,
        user_id=str(claims["sub"]),
        org_id=app_meta.get("org_id"),
        branch_id=app_meta.get("branch_id"),
        role=app_meta.get("role"),
        plan_code=app_meta.get("plan_code"),
    )
