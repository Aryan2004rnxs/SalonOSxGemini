# Hivance AI — Architecture Blueprint (`BUILD_EXPLANATION.md`)

This document explains the native, multi-tenant AI Copilot: the components, the
security pipeline that carries a per-user credential through the whole execution
stack, the persistent session-store schema, and the context-caching strategy
that drives the input-token cost down by ~90% on repeated turns.

> Scope: **Phase 1** (live now) is the chat experience + orchestrator + auth +
> session persistence + three read/compute tools (financial analytics, stylist
> metrics, commission engine). **Phase 2** (marketing/Imagen, callback cron,
> festival campaigns, appointment scheduling) is designed-for but not built; see
> the roadmap at the end.

---

## 1. Components

| Layer | Location | Tech | Role |
|---|---|---|---|
| PWA chat UI | `salon-erp-base/src/components/chat/`, `src/pages/AIPage.tsx` | React 19 + TS, vanilla CSS | `ChatSidebar` (threads) + `ChatWindow` (messages) + typed part renderers |
| Chat client | `salon-erp-base/src/services/aiService.ts` | fetch + Supabase JS | Attaches the Supabase Bearer token, talks to the orchestrator |
| Orchestrator | `gemini-orchestrator/` | Python, FastAPI, `google-adk` | Verifies the token, runs the agent loop, persists threads |
| Agent + tools | `gemini-orchestrator/app/agent.py`, `app/tools/` | `google-adk`, Gemini (Vertex) | The plan→tool→observe loop; tools read Supabase under RLS |
| Auth origin | `services/auth-bridge/` | Node Cloud Function | Firebase OTP → mints the Supabase ES256 JWT (upstream of all this) |
| Data | Supabase Postgres | Postgres + RLS | Business tables (RLS-isolated) **+** ADK session/event tables |

Deploy targets: PWA → Firebase Hosting; orchestrator → **Cloud Run**
(`asia-south1`, project `salonos-500214`); Gemini via **Vertex AI**.

---

## 2. Request lifecycle (one chat turn)

```
User types → ChatWindow.onSend
  → aiService.sendChatMessage()  reads supabase.auth.getSession().access_token
  → POST {VITE_ORCHESTRATOR_URL}/api/ai/chat
       headers: Authorization: Bearer <supabase_jwt>
       body:    { session_id, message }
  → FastAPI (Cloud Run):
      1. verify_supabase_jwt(): JWKS signature check + aud/iss/exp    [app/auth.py]
      2. user_id := jwt.sub ; load-or-create ADK session (user_id, session_id)
      3. bind the token to THIS invocation (transient; never persisted)
      4. Runner runs the LlmAgent:
           model plans → calls a tool → tool builds an RLS-scoped Supabase
           client with the user's token → query → result → model composes reply
      5. collect the assistant text + any tool "ui_card" → MessagePart[]
      6. persist the turn to the session store
  → 200 { session_id, parts: MessagePart[] }
  → ChatWindow renders text / card / audio / image parts
```

---

## 3. Security pipeline — one credential, end to end

**Design principle:** the AI must have *exactly* the data access of the human
using it — never more. We achieve this by making the **user's own Supabase JWT**
the single credential that flows through every layer, and by letting **Postgres
RLS** be the one and only isolation boundary.

### 3.1 Why the Supabase token (not the Firebase token)
Firebase is only the OTP login. `services/auth-bridge` verifies the Firebase ID
token and **mints a Supabase-compatible ES256 JWT** whose `app_metadata` carries
`org_id`, `branch_id`, and `role` (`services/auth-bridge/index.js:mintSupabaseJwt`).
Every RLS policy keys off those claims, e.g.:

```sql
org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
```

A raw Firebase token has **no `org_id` claim**, so it cannot drive RLS. The PWA
therefore forwards the **Supabase** `access_token` (from `useAuth().session` /
`supabase.auth.getSession()`), which is the only token the database understands.

### 3.2 Edge verification (defense in depth)
`app/auth.py` verifies the token before any work:
- fetch + cache Supabase's JWKS at `{SUPABASE_URL}/auth/v1/.well-known/jwks.json`,
- check the **ES256** signature, `aud = "authenticated"`, `iss = {SUPABASE_URL}/auth/v1`, and `exp`,
- extract `sub` (→ ADK `user_id`) and the `app_metadata` claims (for logging/labeling).

A forged, tampered, or expired token is rejected with `401` before the agent runs.

### 3.3 Transient credential binding (not persisted)
The verified token is bound to **this invocation only** and made available to the
tools. It is stored under a **transient** key (ADK `temp:` prefix →
`temp:user_auth_token`), which the `DatabaseSessionService` does **not** write to
disk. So the bearer never lands in the session database; it lives only for the
duration of the run and is dropped afterward.

### 3.4 RLS-scoped data access inside every tool
`app/supa.py` builds a fresh Supabase client per tool call and binds the user's
token to it:

```python
client = create_client(SUPABASE_URL, SUPABASE_ANON_KEY)  # anon apikey (project id)
client.postgrest.auth(user_token)                         # Authorization = user JWT
```

Now every `client.table(...).select(...)` runs **as that user**, and RLS filters
to their org/branch/role automatically. The orchestrator holds **no service-role
key** — there is no code path that can bypass RLS.

### 3.5 Multi-user concurrency guarantee
The rule is: *never share one authenticated client between requests.* Each
request verifies its own token, binds it to its own invocation, and each tool
call constructs its own token-bound client. ADK keys runs by
`(user_id, session_id)`, and Cloud Run autoscales stateless instances. So with N
users chatting at once, User A's token can never serve User B's query — isolation
holds at both the app layer (per-request clients) and the database (RLS).

---

## 4. Session store schema

Chat threads are persisted by ADK's `DatabaseSessionService`, pointed at the
**existing Supabase Postgres** via `DATABASE_URL` (pooled connection). ADK
auto-creates and owns its tables (conceptually: **sessions**, **events**, and
scoped **app/user state**). These are orchestrator infrastructure and are
distinct from the RLS-protected business tables; a chat "thread" = one ADK
session, keyed by `(app_name, user_id, session_id)`.

**State scoping** (why the token is safe here):

| State key form | Scope | Persisted to DB? |
|---|---|---|
| `temp:user_auth_token` | single invocation | **No** (transient) |
| `some_key` | the session (thread) | Yes |
| `user:pref` | across the user's sessions | Yes |
| `app:config` | app-wide | Yes |

The token uses `temp:`, so it is never persisted — only session/thread content is.

**Message JSON contract** (the boundary between orchestrator and PWA — mirrored
in `app/schemas.py` and `salon-erp-base/src/components/chat/types.ts`):

```jsonc
// POST /api/ai/chat  → response
{
  "session_id": "…",
  "parts": [
    { "type": "text", "text": "Today you billed ₹18,400 across 12 clients." },
    { "type": "card", "title": "Financial summary · Today",
      "rows": [ { "label": "Revenue · Today", "value": "₹18,400", "emphasis": true },
                { "label": "Completed bills", "value": "12" } ],
      "actions": [ { "label": "Compare to yesterday", "prompt": "compare to yesterday" } ] }
    // Phase 2 also: { "type": "audio", "url", "transcript" }
    //              { "type": "image", "url", "downloadUrl", "caption" }
  ]
}
```

`GET /api/ai/sessions` → `{ sessions: [{ id, title, updated_at }] }`;
`GET /api/ai/sessions/{id}` → `{ id, title, messages: [{ id, role, parts, created_at }] }`;
`DELETE /api/ai/sessions/{id}` → removes the thread. All session routes are
scoped server-side to the caller's `user_id` (the token `sub`).

---

## 5. Context caching — ~90% structural input discount

Every chat turn re-sends a large, **stable** prefix: the system instruction (the
agent's role, rules, and tool descriptions) and the tool schemas. On Vertex AI
Gemini, that repeated prefix is billed at a steep discount when cached:

- **Implicit caching** (on by default for Gemini 2.x on Vertex) automatically
  discounts repeated prefixes when a new request's leading tokens match a recent
  one — no code change, best-effort.
- **Explicit caching** (`CachedContent`) pins the system instruction + tool
  definitions (and, later, the per-tenant salon profile) as a named cache with a
  TTL. Subsequent turns reference the cache id, so those input tokens bill at the
  cached rate (~75–90% cheaper than fresh input) plus a small storage cost.

To maximize the hit rate we keep the cached prefix **byte-stable**: the system
prompt and tool set are fixed, and per-request variability (the user's message,
their live data) is appended *after* the cached prefix, never interleaved. For a
chat that re-sends a multi-thousand-token instruction+tools prefix each turn,
this is where the "90%+ discount on repeated input tokens" comes from.

Per-tenant note: an explicit cache can be created per salon (keyed by `org_id`)
so a salon's profile/context is cached across that salon's turns without leaking
across tenants.

---

## 6. Tool catalog

**Phase 1 (live), `app/tools/`** — all RLS-scoped via the caller's token:
1. `get_financial_summary(period)` — revenue, completed bills, average bill, payment mix (`invoices` + `invoice_payments`).
2. `get_stylist_metrics(period)` — per-stylist revenue, service count, commission (`invoice_line_items` → `users`).
3. `calculate_commissions(month, flat_amount_per_service, service_keyword)` — monthly payouts supporting both catalog **percentage** and **flat-rate** rules (e.g. ₹20/haircut), computed over `invoice_line_items` (no schema change).

Each tool returns structured data **and** a `ui_card` payload; the FastAPI layer
lifts `ui_card` into a `card` MessagePart so the UI shows a clean readout
alongside the model's prose.

---

## 7. Phase 2 roadmap (designed-for, not built)

- **Content & Visual Marketing** — Gemini copy + **Imagen 3** (Vertex) → save to
  `gs://salon-marketing-posters-prod/` → return a signed URL as an `image` part.
- **Callback / "slack-day" engine** — Cloud Scheduler → Cloud Run job → find
  customers inactive 60+ days (`customers.last_visit_date` / `next_callback_date`)
  → Gemini drafts win-back copy tuned to quiet weekdays → stage into campaign tables.
- **Festival-aware campaigns** — Indian holiday registry + salon location → Gemini localized promo copy.
- **Auto-scheduling** — deferred until an `appointments` table exists; a
  `ScheduleTool` seam is reserved in `app/tools/` so it drops in without
  refactoring the agent.
