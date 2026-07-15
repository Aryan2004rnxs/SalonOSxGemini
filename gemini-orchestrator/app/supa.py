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

# Transient (non-persisted) ADK state keys carrying the caller's identity for
# the duration of a single run. The `temp:` prefix keeps them out of the
# session database (verified against google-adk State.TEMP_PREFIX).
USER_TOKEN_STATE_KEY = "temp:user_auth_token"
# The caller's org_id (from the verified JWT app_metadata). Needed to stamp rows
# the AI writes on the user's behalf (e.g. ai_user_memory.org_id).
USER_ORG_STATE_KEY = "temp:user_org_id"


def org_from_state(state: Any) -> str:
    """Read the caller's org_id from transient state (set by the agent callback)."""
    org_id = state.get(USER_ORG_STATE_KEY) if state is not None else None
    if not org_id:
        raise PermissionError("Missing org_id in session state; refusing to write tenant data.")
    return str(org_id)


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
