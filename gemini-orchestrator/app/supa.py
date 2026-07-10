"""Per-request Supabase client bound to the caller's JWT.

Tenant isolation lives entirely in Postgres RLS. We deliberately do NOT hold the
service-role key here: each tool builds a client whose Authorization header is
the *user's own* Supabase token, so every query returns exactly the rows that
user is allowed to see — the AI inherits the user's permissions, never more.
"""
from __future__ import annotations

import os
from typing import Any

from supabase import Client, create_client

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
SUPABASE_ANON_KEY = os.environ.get("SUPABASE_ANON_KEY", "").strip()

# Transient (non-persisted) ADK state key that carries the caller's Supabase JWT
# for the duration of a single run. The `temp:` prefix keeps it out of the
# session database.
USER_TOKEN_STATE_KEY = "temp:user_auth_token"


def tenant_client(user_token: str) -> Client:
    """Create a Supabase client that executes every query AS the given user."""
    if not SUPABASE_URL or not SUPABASE_ANON_KEY:
        raise RuntimeError("SUPABASE_URL / SUPABASE_ANON_KEY are not configured.")
    client = create_client(SUPABASE_URL, SUPABASE_ANON_KEY)
    # Replace the anon Authorization header with the user's token; the project
    # `apikey` header stays the anon key. PostgREST then evaluates RLS as this user.
    client.postgrest.auth(user_token)
    return client


def client_from_state(state: Any) -> Client:
    """Build a tenant client from ADK tool/session state (reads the transient token)."""
    token = state.get(USER_TOKEN_STATE_KEY) if state is not None else None
    if not token:
        raise PermissionError("Missing user auth token in session state; refusing to query tenant data.")
    return tenant_client(str(token))
