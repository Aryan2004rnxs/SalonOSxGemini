"""Per-request Supabase client bound to the caller's JWT.

Tenant isolation lives entirely in Postgres RLS. We deliberately do NOT hold the
service-role key here: each tool builds a client whose Authorization header is
the *user's own* Supabase token, so every query returns exactly the rows that
user is allowed to see — the AI inherits the user's permissions, never more.
"""
from __future__ import annotations

import os
from typing import Any, Optional

import httpx
from supabase import Client, create_client

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
SUPABASE_ANON_KEY = os.environ.get("SUPABASE_ANON_KEY", "").strip()

# Bucket holding AI Copilot media (uploads + generated images). Private: every read
# is RLS-checked against the caller's org (see salon-erp-base/docs/ai_media.sql).
AI_MEDIA_BUCKET = "ai-media"

# Transient (non-persisted) ADK state keys carrying the caller's identity for
# the duration of a single run. The `temp:` prefix keeps them out of the
# session database (verified against google-adk State.TEMP_PREFIX).
USER_TOKEN_STATE_KEY = "temp:user_auth_token"
# The caller's org_id (from the verified JWT app_metadata). Needed to stamp rows
# the AI writes on the user's behalf (e.g. ai_user_memory.org_id).
USER_ORG_STATE_KEY = "temp:user_org_id"
# The caller's uid + role, and this turn's attachments — seeded transiently so tools
# can gate on role (image generation is Owner/Manager only) and edit an attached image.
USER_ID_STATE_KEY = "temp:user_id"
USER_ROLE_STATE_KEY = "temp:user_role"
# The caller's branch_id (may be None for an org-wide OWNER session). Needed by
# anything building a db.context.TenantContext (the analyst's gateway-backed
# query_data, A5) — RLS's invoices policy branches on whether branch_id is
# present at all (salonos_rls.sql: NULL branch_id + OWNER/MANAGER = org-wide;
# otherwise scoped to that one branch), so omitting it is not "no filter", it
# is the WRONG filter for a MANAGER whose token actually carries one.
USER_BRANCH_STATE_KEY = "temp:user_branch_id"
# The caller's billing entitlement ('FULL' | 'BILLING_ONLY', migration 027). Tools that belong
# to features the Counter plan does not include refuse on this — in the tool body, returning
# NOT_PERMITTED, never by being hidden from the prompt (doc 05 §8). Note this is the JWT CLAIM
# and is therefore only a fast path: the tables themselves are gated by a RESTRICTIVE policy
# reading branches.plan_code, so a stale claim cannot actually leak a row.
USER_PLAN_STATE_KEY = "temp:user_plan_code"
TURN_ATTACHMENTS_STATE_KEY = "temp:turn_attachments"


def org_from_state(state: Any) -> str:
    """Read the caller's org_id from transient state (set by the agent callback)."""
    org_id = state.get(USER_ORG_STATE_KEY) if state is not None else None
    if not org_id:
        raise PermissionError("Missing org_id in session state; refusing to write tenant data.")
    return str(org_id)


def uid_from_state(state: Any) -> str:
    """Read the caller's user id from transient state (set by the agent callback)."""
    uid = state.get(USER_ID_STATE_KEY) if state is not None else None
    if not uid:
        raise PermissionError("Missing user id in session state.")
    return str(uid)


def role_from_state(state: Any) -> str:
    """Read the caller's role ('OWNER'/'MANAGER'/'STAFF'/'APPRENTICE'), upper-cased."""
    role = state.get(USER_ROLE_STATE_KEY) if state is not None else None
    return str(role or "").strip().upper()


def plan_from_state(state: Any) -> str:
    """Read the caller's plan_code, upper-cased. Absent ⇒ 'FULL'.

    Fails OPEN, matching public.current_plan_code(): a session whose claim predates migration
    027 belongs to a salon that has always had the whole product, and hiding paid features from
    them would be the worse error. The tables are gated in Postgres regardless.
    """
    plan = state.get(USER_PLAN_STATE_KEY) if state is not None else None
    return str(plan or "FULL").strip().upper()


def is_counter_plan(state: Any) -> bool:
    """True when this session is on the billing-only Counter plan."""
    return plan_from_state(state) == "BILLING_ONLY"


def branch_from_state(state: Any) -> Optional[str]:
    """Read the caller's branch_id, or None for an org-wide session.

    Unlike org_from_state/uid_from_state, absence is not a permission error
    here — a JWT with no branch_id claim (an org-wide OWNER dashboard) is a
    legitimate identity, not a broken one (doc 02 §3 Mode A).
    """
    branch_id = state.get(USER_BRANCH_STATE_KEY) if state is not None else None
    return str(branch_id) if branch_id else None


def token_from_state(state: Any) -> str:
    """Read the caller's raw Supabase token (for direct Storage GET/POST)."""
    token = state.get(USER_TOKEN_STATE_KEY) if state is not None else None
    if not token:
        raise PermissionError("Missing user auth token in session state.")
    return str(token)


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


class StorageError(Exception):
    """Raised when an object fetch/upload against Supabase Storage fails."""


def _storage_object_url(path: str) -> str:
    if not SUPABASE_URL:
        raise RuntimeError("SUPABASE_URL is not configured.")
    # Clean, RLS-checked read path for a single object in the private bucket.
    return f"{SUPABASE_URL}/storage/v1/object/{AI_MEDIA_BUCKET}/{path.lstrip('/')}"


def download_media(user_token: str, path: str, *, max_bytes: int = 10 * 1024 * 1024) -> bytes:
    """Fetch one object from the ai-media bucket AS the given user.

    Deliberately a direct HTTP GET with the user's bearer token rather than the
    supabase-py storage client: tenant_client only auths PostgREST, and Storage
    reads are gated by their own RLS policy on storage.objects. Passing the user's
    JWT here means Postgres enforces org isolation on the object exactly as it does
    for tabular data — a path outside the caller's org returns 400/404, never bytes.

    `max_bytes` is a defensive ceiling matching the bucket's 10 MB limit.
    """
    if not SUPABASE_ANON_KEY:
        raise RuntimeError("SUPABASE_ANON_KEY is not configured.")

    headers = {"apikey": SUPABASE_ANON_KEY, "Authorization": f"Bearer {user_token}"}
    try:
        with httpx.Client(timeout=20.0) as client:
            resp = client.get(_storage_object_url(path), headers=headers)
    except httpx.HTTPError as exc:
        raise StorageError(f"Storage request failed: {exc}") from exc

    if resp.status_code != 200:
        # 400/404 here is the normal RLS denial for an object outside the caller's org.
        raise StorageError(f"Could not read media (status {resp.status_code}).")

    data = resp.content
    if len(data) > max_bytes:
        raise StorageError(f"Media exceeds the {max_bytes}-byte limit.")
    return data


def upload_media(
    user_token: str, path: str, data: bytes, content_type: str, *, upsert: bool = False
) -> None:
    """Upload one object to the ai-media bucket AS the given user (RLS-enforced).

    Used by the image-generation tool to write results back into the caller's own
    org/user folder. The Storage insert policy requires the key's first two folders
    to be the caller's org_id and uid — so this can only ever write where allowed.
    """
    if not SUPABASE_ANON_KEY:
        raise RuntimeError("SUPABASE_ANON_KEY is not configured.")

    headers = {
        "apikey": SUPABASE_ANON_KEY,
        "Authorization": f"Bearer {user_token}",
        "Content-Type": content_type,
        # Supabase honors x-upsert to allow overwriting an existing key.
        "x-upsert": "true" if upsert else "false",
    }
    try:
        with httpx.Client(timeout=30.0) as client:
            resp = client.post(_storage_object_url(path), headers=headers, content=data)
    except httpx.HTTPError as exc:
        raise StorageError(f"Storage upload failed: {exc}") from exc

    if resp.status_code not in (200, 201):
        raise StorageError(f"Could not upload media (status {resp.status_code}): {resp.text[:200]}")
