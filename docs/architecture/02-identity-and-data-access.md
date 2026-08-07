# 02 — Identity & data access

**This document resolves the central design contradiction of the AI subsystem.** Read
it before writing any code that touches the database.

---

## 1. The contradiction, stated precisely

Three requirements that appear to be mutually exclusive:

1. **AI state lives in a separate `ai` schema.** Not in `public`. AI drafts, proposals,
   ledgers, and inferred data must not be mixed with the salon's books.
2. **The AI reads data as the calling user, under RLS.** No service-role key. Today
   `app/supa.py:67-75` builds a Supabase client whose `Authorization` header is the
   user's own token, so Postgres RLS is the real gate and the AI inherits exactly the
   caller's permissions — never more.
3. **The `ai` schema is not reachable from a browser.** A client-side query mistake, or
   a compromised frontend, must not be able to read or write AI state.

The apparent deadlock: requirement 2 works because PostgREST evaluates RLS from the
forwarded JWT. But PostgREST only serves schemas on Supabase's **Exposed schemas**
list. So either you add `ai` to that list — which breaks requirement 3, because
anything PostgREST can serve, a browser with an anon key can call — or you leave it off
and the user-token path cannot reach `ai` at all.

Both horns are bad:

| Approach | Fails |
|---|---|
| Expose `ai` to PostgREST | Requirement 3. The client becomes a direct writer of AI state. You now need `INSERT`/`UPDATE` policies for `authenticated` on draft tables, so a forged request can inject a proposal that bypasses every validator in the engine. |
| Leave `ai` unexposed, use the service-role key for it | Requirement 2. Service-role bypasses RLS entirely, so tenant isolation for AI reads becomes "we remembered the `WHERE` clause", and forgetting one leaks another salon's data instead of returning nothing. |

---

## 2. The resolution: claims injection over a direct Postgres connection

**The false premise is that "RLS as the caller" requires PostgREST.** It does not. RLS
is a Postgres feature. PostgREST is one client that happens to configure it.

What PostgREST actually does per request is mundane:

1. Verify the JWT.
2. Open a transaction.
3. `SET LOCAL ROLE` to the role named in the token's `role` claim (`authenticated`).
4. Set `request.jwt.claims` to the verified claims JSON.
5. Run the query. RLS policies call `auth.jwt()`, which reads that setting.
6. Commit. The role and setting are discarded with the transaction.

The orchestrator can do exactly the same thing over its own connection — and it already
does step 1. `app/auth.py:54` (`verify_supabase_jwt`) verifies the token and produces
an `AuthContext` with `org_id`, `user_id`, and `role`.

So: **the orchestrator becomes its own PostgREST for the `ai` schema.**

```
Browser ──JWT──> orchestrator ──asyncpg──> Postgres
                      │                       │
              verify JWT (app/auth.py)        │
                      │                       │
                      └── BEGIN                
                          SET LOCAL ROLE authenticated
                          SELECT set_config('request.jwt.claims', $verified, true)
                          SET LOCAL statement_timeout = '15s'
                          … queries against public AND ai …
                          COMMIT   ← role + claims discarded
```

RLS now evaluates identically for `public` and `ai`. And because the connection is the
orchestrator's, `ai` never goes on the Exposed schemas list — **there is no HTTP route
from a browser to `ai` at all.** All three requirements hold simultaneously:

| Requirement | How it holds |
|---|---|
| `ai` is separate | It's a real separate schema with its own migrations. |
| RLS as the caller | Claims injection. The policy predicates are the same ones PostgREST triggers. |
| Unreachable from a browser | Not exposed to PostgREST. Reachable only via authenticated orchestrator endpoints. |

This is strictly stronger than the PostgREST path, because the client cannot even
attempt a query against `ai`.

### Why this is safe

The claims being injected are **the output of our own verification**, not user input.
The browser sends a signed JWT; `verify_supabase_jwt` checks the signature and
expiry; only then are the claims serialised into the setting. An attacker who could
forge claims here could equally forge them to PostgREST — the trust root is the same
signature check.

### Why not just expose `ai` and rely on RLS

Even with correct policies, exposing `ai` means the client is a legitimate writer of AI
state. You would need `INSERT` policies for `authenticated` on `ai.proposals`, which
means a crafted request can create a proposal that never went through the margin veto,
the discount cap, or the template linter — and the owner, who is also the approver,
can then approve it. Keeping the write path inside the orchestrator keeps the
validators non-optional.

Secondary reasons: PostgREST cannot express the multi-statement transactional write the
finder needs (proposal + plays + targets + ledger, atomically), and every exposed table
is permanent API surface.

---

## 3. Three access modes

Exactly three. Any new data access uses one of them; a fourth is a design change
requiring an update to this document.

### Mode A — User-bound (interactive)

**Used by:** the master agent, fast-path tools, the analyst, and the interactive
opportunity finder. Every chat turn.

**Identity:** verified JWT → `SET LOCAL ROLE authenticated` + injected claims.
**Authority:** whatever RLS grants that user. The AI can never exceed the human.
**Writes:** only through narrow `SECURITY DEFINER` functions (§5).

A property worth naming: under this mode `public.current_org_id()` returns a real
value, so **JWT-dependent functions work.** `public.get_recall_context`
(migration `020:151-155`) raises `insufficient_privilege` when `current_org_id()` is
NULL — under claims injection it does not, so the interactive path can call it
directly. That removes the need to reimplement its median-gap logic on this path. The
service path still cannot call it (§Mode B), so the reimplementation is still required
there, and the two must stay numerically identical.

### Mode B — Service (scheduled / no human)

**Used by:** the cron path of the opportunity finder, nightly lifecycle recompute,
reapers, calibration jobs.

**Identity:** a dedicated Postgres role `ai_worker`. `NOLOGIN` for direct auth, **no
`BYPASSRLS`**, grants enumerated one table at a time — never `GRANT … ON ALL TABLES`,
because future tables would inherit access silently.

**Authority — the critical rule:** there is no JWT, so there is no ambient tenant.
**Tenant identity comes from a server-side enumeration**, never from request input:

```python
# The scheduled entrypoint enumerates its own work. The trigger carries no tenant.
branches = await gateway.service_query(ENUMERATE_ELIGIBLE_BRANCHES)
for b in branches:
    ctx = TenantContext.service(org_id=b.org_id, branch_id=b.branch_id)
    await opportunities.run(ctx, options)
```

A scheduled trigger that accepted `{"branch_id": ...}` from its caller would be a
tenant-impersonation endpoint. The trigger says *"run the weekly scan"* and nothing
more. This is the same rule the bridge already enforces by resolving `branchId` from
`req.user` rather than the body (`whatsappController.js:544-547`).

Mode B writes to `ai` only, plus the two narrow `public` INSERT paths at approval.

### Mode C — Anonymous token resolution

**Used by:** `GET /o/{token}` on the booking portal, when a customer taps an offer link.

**Identity:** none. The token *is* the authorisation.
**Mechanism:** `SECURITY DEFINER` function, `search_path` pinned, `GRANT EXECUTE TO
anon, authenticated`, with the generator `REVOKE`d from those roles.

This mirrors `015_receipt_tokens.sql` exactly — resolver at `:141`, grant at `:232`,
revoke at `:235` — including its Crockford base32 alphabet minus `I/L/O/U`, because
tokens get read aloud and typed from WhatsApp. Do not invent a new token scheme.

---

## 4. Roles and grants

| Role | Purpose | Login | BYPASSRLS |
|---|---|---|---|
| `ai_gateway` | The role the orchestrator's pool connects as. Its only job is to `SET LOCAL ROLE`. | yes | **no** |
| `authenticated` | Existing Supabase role. Mode A switches into it. | — | no |
| `ai_worker` | Mode B. | no | **no** |
| `anon` | Existing. Mode C via `EXECUTE` only. | — | no |

`ai_gateway` is granted membership in `authenticated` and `ai_worker` so it can switch
into either. It holds **no table privileges of its own** — a query run without first
switching role fails rather than running with ambient authority. That is deliberate:
forgetting the role switch must be loud.

### RLS on every `ai` table

RLS is **not** automatic for SQL-created tables. Every one gets:

```sql
ALTER TABLE ai.<t> ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON ai.<t> TO ai_worker;
CREATE POLICY "<t>_worker_all" ON ai.<t>
  FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);

-- Mode A: OWNER of the owning org may read. No INSERT/UPDATE policy — writes go
-- through SECURITY DEFINER functions only (§5).
GRANT SELECT ON ai.<t> TO authenticated;
CREATE POLICY "<t>_owner_read" ON ai.<t>
  FOR SELECT TO authenticated
  USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');
```

Global tables with no `org_id` (`ai.offer_catalog`, `ai.festival_calendar`) get the
worker policy and a read-all policy for `authenticated`, since they contain no tenant
data.

`ai_worker`'s `public` grants are enumerated explicitly in
`ai_01_schema_and_roles.sql`. `public.get_recall_context` is **not** granted — it
requires a JWT and would raise.

---

## 5. Writes: narrow functions, not table policies

Mode A never gets an `INSERT` or `UPDATE` policy on `ai` tables. Writes go through
`SECURITY DEFINER` functions with narrow signatures:

| Function | Purpose |
|---|---|
| `ai.create_proposal(...)` | Creates proposal + plays + targets atomically. Stamps `org_id` from `current_org_id()`, never from an argument. |
| `ai.record_decision(proposal_id, verdict, reason_code, edits)` | Owner accept/reject/edit. Status-guarded. |
| `ai.approve_and_promote(proposal_id)` | The only path that writes `public.active_campaigns`. Re-runs validation. |
| `ai.log_contact(...)` | Appends to the contact ledger. |
| `ai.resolve_offer_token(token)` | Mode C. |

Every one: `search_path = public, pg_temp` pinned (house rule from
`002d_rls_hardening.sql`), `REVOKE ALL … FROM PUBLIC` then granted narrowly, and
**tenant columns derived from session context rather than parameters** — so a caller
cannot stamp another org's id even if they reach the function.

This centralises validation. There is exactly one way a proposal comes into existence,
and it is a function that checks things.

---

## 6. The gateway module

One module owns all of this: `app/db/gateway.py`. Nothing else opens a connection,
switches a role, or sets a claim.

```python
class DbGateway:
    """The only path from Python to Postgres. Owns the pool, the role switch,
    and the claims injection. See docs/architecture/02-identity-and-data-access.md."""

    @asynccontextmanager
    async def session(self, ctx: TenantContext):
        async with self._pool.acquire() as conn:
            async with conn.transaction():          # SET LOCAL requires a transaction
                if ctx.mode is Mode.USER:
                    await conn.execute("SET LOCAL ROLE authenticated")
                    await conn.execute(
                        "SELECT set_config('request.jwt.claims', $1, true)",
                        ctx.claims_json,             # verified claims, parameterised
                    )
                else:
                    await conn.execute("SET LOCAL ROLE ai_worker")
                await conn.execute(f"SET LOCAL statement_timeout = '{ctx.timeout_ms}ms'")
                await conn.execute("SET LOCAL search_path = public, ai, pg_temp")
                yield TenantConnection(conn, ctx)
            # COMMIT/ROLLBACK discards role, claims, timeout, search_path.
```

### Six details that are load-bearing

**a) `SET LOCAL`, never `SET`.** The pool is shared across tenants. A session-scoped
`SET` outlives the request and the next caller on that connection inherits the previous
caller's identity — a cross-tenant leak with no error. `SET LOCAL` is discarded at
transaction end. **A `SET` without `LOCAL` in this codebase is a security bug, and the
lint in §8 rejects it.**

**b) `SET LOCAL` only works inside a transaction.** Outside one it silently applies to
nothing. Hence the unconditional `conn.transaction()`, even for a single read.

**c) Parameterise the claims.** `SET LOCAL` cannot take a bind parameter, so use
`set_config(..., true)` — the `true` makes it transaction-local. This keeps the JSON out
of the SQL string entirely.

**d) The role name is a fixed literal.** `authenticated` and `ai_worker` are constants
in code, chosen by an enum, never interpolated from a token claim. A token claiming
`role: postgres` must not become a role switch.

**e) Transaction-mode pooling.** If `DATABASE_URL` points at Supabase's pooler in
transaction mode (port 6543), asyncpg must be created with `statement_cache_size=0` —
prepared statements do not survive the pooler. `SET LOCAL` inside an explicit
transaction is safe in transaction mode; that is precisely the guarantee it offers.

**f) `search_path` is pinned.** Pinned on the connection and separately inside every
`SECURITY DEFINER` function, so a schema shadowing attack has no surface.

### TenantContext

```python
@dataclass(frozen=True)
class TenantContext:
    mode: Mode                    # USER | SERVICE
    org_id: str
    branch_id: str | None
    user_id: str | None           # None in SERVICE
    role: str | None              # 'OWNER' | ... ; None in SERVICE
    claims_json: str | None       # None in SERVICE. org_id/branch_id/role MUST be
                                  # nested under "app_metadata" — see §9 Gate 1
    request_id: str
    timeout_ms: int

    @classmethod
    def from_auth(cls, auth: AuthContext, request_id: str) -> "TenantContext": ...

    @classmethod
    def service(cls, *, org_id, branch_id, request_id) -> "TenantContext": ...
```

Frozen, and **passed explicitly** down every layer. Per [00](00-principles.md#4-multi-tenant-discipline)
rule 3, the ContextVar exists only at the ADK boundary (because ADK controls the call
stack into tools); everything below takes a parameter. A function that reaches for
ambient identity cannot be unit-tested and cannot be reasoned about under concurrency.

---

## 7. Two transports, one identity model

The existing fast-path tools use `supabase-py` (`client.table(...)`) over PostgREST.
The gateway uses asyncpg. Both enforce RLS as the caller, so this is two transports
with one identity model — not two security models.

The rule:

| Use | Transport |
|---|---|
| Simple `public` reads that already work | PostgREST (`app/supa.py`) — leave them alone |
| Anything touching `ai` | Gateway. PostgREST has no route. |
| Joins, aggregation, window functions | Gateway. PostgREST cannot express them without a view per question. |
| Multi-statement atomic writes | Gateway. |
| Anything new | Gateway. |

Do not rewrite working tools for consistency's sake — that's churn with a regression
risk and no user-visible gain. New code uses the gateway; old code migrates when it is
being changed anyway.

---

## 8. Verification

`scripts/verify_ai_access.mjs`, run in CI. Every check maps to a specific failure.

| # | Assertion | Failure it catches |
|---|---|---|
| 1 | `ai` is **not** in Supabase Exposed schemas | The whole point of §2. A UI change re-exposing it. |
| 2 | Every `ai` table has `relrowsecurity = true` | RLS isn't automatic for SQL-created tables. |
| 3 | Every `ai` table has ≥1 policy | RLS enabled with no policy denies everything — fails closed, but silently breaks the feature. |
| 4 | No role in the AI path has `rolbypassrls` | The single worst possible regression. |
| 5 | `ai_worker`'s `public` grants match the enumerated list exactly | Grant creep. |
| 6 | `ai_gateway` holds no direct table privileges | Forgetting the role switch must fail loudly. |
| 7 | Every `SECURITY DEFINER` function in `ai` has a pinned `search_path` | Schema shadowing. |
| 8 | No `GRANT … ON ALL TABLES` appears in any `ai_*.sql` | Future tables inheriting access. |
| 9 | Source lint: no `SET ` without `LOCAL` in `app/db/` | Cross-tenant identity leak. |
| 10 | Source lint: `service_role` / `SUPABASE_SERVICE_KEY` appear nowhere under `app/` | RLS bypass. |

### Tests that must exist before the gateway is trusted

1. **Cross-tenant read.** Org A's context queries a row belonging to org B → zero rows.
   Run for `public` *and* `ai` tables.
2. **Role leakage across pool reuse.** Run an OWNER query, then a STAFF query, forcing
   the same connection. Assert the second sees STAFF-visible rows only. **This is the
   test that catches a `SET` that should have been `SET LOCAL`.**
3. **Service mode has no ambient tenant.** A Mode B query without an enumerated
   `org_id` returns nothing or errors — never everything.
4. **`ai_worker` cannot write `public.invoices`.** Assert the permission denial.
5. **Claims round-trip.** Under Mode A, `SELECT public.current_org_id()` equals the
   JWT's `org_id`, and `current_role_name()` equals its role.

---

## 9. STOP GATE before implementation

Two facts must be verified against the live database, not assumed. Both are cheap to
check and expensive to be wrong about.

**Gate 1 — the claims contract.** Spike:
`gemini-orchestrator/tests/spikes/g1_g2_claims_injection.py` (written; **blocked on
`AI_DATABASE_URL`**, see [IMPLEMENTATION_PLAN §11](IMPLEMENTATION_PLAN.md#11-open-questions)).

The helpers do **not** read `current_setting('request.jwt.claims')` directly.
`002d_rls_hardening.sql:51-65` reads:

```sql
CREATE OR REPLACE FUNCTION public.current_org_id()
RETURNS UUID AS $$
    SELECT NULLIF(auth.jwt() -> 'app_metadata' ->> 'org_id', '')::uuid;
$$ LANGUAGE sql STABLE;
```

`current_branch_id()` and `current_role_name()` follow the same shape, and the
`public.customers` policies inline it (`salonos_rls.sql:351-355`). Two consequences:

1. **Assert `auth.jwt()` specifically.** A test that only shows
   `current_setting('request.jwt.claims', true)` round-tripping would pass while RLS still
   saw nothing — `auth.jwt()` parses that setting, and a shape it does not recognise
   yields `NULL` silently.
2. **Nest the injected claims under `app_metadata`**, exactly as a real Supabase access
   token does:

```json
{"sub": "...", "role": "authenticated", "aud": "authenticated",
 "app_metadata": {"org_id": "...", "branch_id": "...", "role": "OWNER"}}
```

Top-level `org_id` round-trips through `current_setting` and still yields `NULL` from
every helper — a **silent, total RLS failure that presents as "no rows"**, which is the
single most likely way for this design to appear broken when it is not. This is
`TenantContext.claims_json`'s contract; F1 must build it this way.

Prove it end to end, and include the **cross-tenant negative**: assert another org's rows
are invisible. A policy-gated `SELECT` returning only your org's rows also passes on an
empty table.

If the helpers ever move to the older singular `request.jwt.claim.<key>` form, set both
settings. **If injection does not work, the resolution in §2 does not hold and the design
must change** — do not proceed on the assumption that it does.

**Gate 2 — role-switch privilege.** Confirm the connecting role can
`SET LOCAL ROLE authenticated` on your Supabase instance, and that
`GRANT authenticated TO ai_gateway` is permitted. Managed Postgres sometimes restricts
role membership.

Report the result of both before writing the gateway. A "no" on either changes the
mechanism but not the goal: keep `ai` unexposed, and never bypass RLS.

**Fallback if Gate 1 fails:** keep `ai` unexposed and access it through Mode B
(`ai_worker`) *plus* an explicit `org_id`/`branch_id` predicate on every query, with the
tenant taken from the verified `AuthContext` — never from an argument the model
controls. That is materially weaker (it makes correctness depend on remembering the
predicate rather than on Postgres enforcing it), so it needs a compensating control: a
query-builder that refuses to compile a query against an org-scoped `ai` table unless a
tenant predicate is present. Prefer §2. Use this only if forced.
