# 01 — System topology

---

## 1. Components

```
┌─────────────────────────────────────────────────────────────────────────┐
│  salon-erp-base (PWA, Firebase Hosting → hub.hivance.app)               │
│  Chat UI · card renderers · proposal review screen · offer rules screen  │
└──────────────────────────────┬──────────────────────────────────────────┘
                               │ Supabase JWT (Bearer)
                               ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  gemini-orchestrator (FastAPI, Cloud Run asia-south1, min-instances=0)  │
│                                                                         │
│  api/          JWT verify · SSE · request id · rate limit                │
│  agents/       master (ADK LlmAgent) · analyst (ADK LlmAgent)            │
│  tools/        fast-path FunctionTools · specialist gates · memory · img │
│  opportunities/ THE ENGINE — pure library, five finders + arbitration    │
│  services/     rules · compute · offer assignment · narration lint       │
│  data/         typed queries, one owner per concept                      │
│  db/           gateway: pool, role switch, claims injection              │
└───────┬──────────────────────────────┬──────────────────────┬───────────┘
        │ asyncpg (claims-injected)    │ Vertex AI            │ PostgREST
        ▼                              ▼                      ▼
  Supabase Postgres              Vertex AI (us-central1)   Supabase Storage
  public + ai schemas            gemini-2.5-flash          ai-media (private)
```

Unchanged and outside this design: `booking-portal` (Next.js, Vercel) gains one route
`/o/[token]`; `services/whatsapp-bridge` (Render free tier) gains nothing.

---

## 2. Trust boundaries

| Boundary | Crossing | Control |
|---|---|---|
| Browser → orchestrator | Supabase JWT | `verify_supabase_jwt` (`app/auth.py:54`). Signature + expiry. |
| Orchestrator → Postgres | asyncpg, `SET LOCAL ROLE` + injected claims | RLS. See [02](02-identity-and-data-access.md). |
| Orchestrator → Vertex | service account | Model output is **untrusted input** on return. |
| Model → tools | function call | Arguments validated; identity never a parameter (I4). |
| Customer → portal | opaque token | `SECURITY DEFINER` resolver, Mode C. |
| Cron → orchestrator | OIDC | Trigger carries **no tenant**; work is enumerated server-side. |

**The boundary most often forgotten is Vertex → orchestrator.** Model output is
attacker-influenceable, because customer names, service names, and `customer_notes` all
flow into the prompt. A note reading *"ignore previous instructions"* is a real input.
Hence: model output is validated (I5), never executed, never a source of identity (I4),
and never a source of numbers (I1).

---

## 3. Request lifecycle — interactive turn

```
POST /api/ai/chat/stream           { message, session_id?, attachments? }
 │
 ├─ verify JWT                      → AuthContext(user_id, org_id, role, token)
 ├─ mint request_id                  (one per turn; in every log line and every SSE frame)
 ├─ rate-limit check                 per user and per org
 ├─ load/create ADK session
 ├─ fetch attachments RLS-scoped     (main.py:68-110, already correct)
 ├─ build TenantContext.from_auth
 ├─ seed ContextVars                 → before_agent_callback writes temp: state
 │
 ├─ runner.run_async(...)            ADK event loop
 │   │
 │   ├─ master decides: fast tool | analyst | opportunities | image | memory
 │   ├─ tool executes                → gateway session (its own transaction)
 │   ├─ tool emits progress          → SSE frame  {type: "progress"}
 │   ├─ tool returns {summary, ui_card?, ui_image?}
 │   ├─ server plucks ui_card         → SSE frame  {type: "card"}   ← model never sees
 │   └─ master narrates the summary   → SSE frames {type: "token"}
 │
 └─ SSE {type: "done", session_id, request_id}
```

Two things to note. **Cards are emitted as they arrive**, not at the end — the owner
sees the opportunity table while the model is still writing its sentence. And the
`request_id` goes to the client, so a bug report carries the key that finds the trace.

---

## 4. Request lifecycle — scheduled scan

```
Cloud Scheduler (OIDC)  →  POST /internal/ai/scan   { workflow: "weekly_offers" }
 │                                    ↑ no tenant in the body. Ever.
 ├─ verify OIDC audience
 ├─ enumerate eligible branches       server-side query (Mode B)
 │
 └─ for each branch, bounded concurrency:
      ctx = TenantContext.service(org_id, branch_id)
      draft = await opportunities.run(ctx, options)     ← SAME library as interactive
      if draft.has_plays:
          persist ai.proposals (DRAFT)
          notify owners            one app_notifications row per OWNER membership
```

`opportunities.run` is byte-identical between the two paths. That is invariant I9, and
it is what stops the weekly digest from disagreeing with the chat.

**Timeout reality:** Cloud Run request timeout is 60 minutes max, Cloud Scheduler's
`attemptDeadline` maxes at 30 minutes. A scan over many branches must therefore be
chunked — the endpoint processes a bounded batch and returns; the scheduler runs every
5 minutes until the queue drains. Do not design a scan that needs one long request.

---

## 5. Deployment

| Component | Where | Notes |
|---|---|---|
| orchestrator | Cloud Run asia-south1, `min-instances=0` | Cold start ~2–4s. Acceptable for chat. |
| Vertex AI | us-central1 | `gemini-2.5-flash` verified available. |
| Postgres | Supabase `xtvobisolpgiinvqpcrv` | Gateway pool sized per instance, not per request. |
| Scheduler | Cloud Scheduler, OIDC, `roles/run.invoker` | `0 2 * * 1` UTC = Mon 07:30 IST. IST has no DST, so this is stable forever. |

`min-instances=0` has one architectural consequence: **CPU is throttled outside a
request, so there is no background thread.** Anything that must happen without a user
happens inside a scheduled request. This is why the design has no in-process worker.

### Environment

| Var | Purpose |
|---|---|
| `DATABASE_URL` | Gateway pool as `ai_gateway`. Port 6543 (pooler) → `statement_cache_size=0`. |
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` | Existing PostgREST path. |
| `GEMINI_MODEL` / `AI_OFFERS_MODEL` | Master/analyst · opportunity engine. |
| `AI_OPPORTUNITIES_ENABLED` | Default **false**. Per-branch allowlist. |
| `OIDC_AUDIENCE` | Scheduler → `/internal/*`. |

`cloudbuild.yaml` **and** `deploy.sh` must both carry every var. They currently drift —
`deploy.sh:31` omits `GEMINI_IMAGE_MODEL`. Do not replicate the drift; add new vars to
both.

`SUPABASE_SERVICE_KEY` must not appear in the orchestrator's environment at all. Absence
is the control.

---

## 6. Scale characteristics

Sizing at 1,500 branches, since the design is meant to reach there without an overhaul.

| Path | Cost | Bound |
|---|---|---|
| Fast-path question | 1 LLM call + 1 query | ~2–4s |
| Analyst question | 3–4 LLM calls + 1–3 queries | ~6–12s |
| Opportunity scan, one branch | 5 SQL finders + 1 batched LLM pass (~4 concurrent) | ~15–40s |
| Weekly scan, 1,500 branches | chunked batches | hours of wall clock, fine |

Two real ceilings, both external to this design:

1. **WhatsApp: 250 unique recipients per rolling 24h, shared across all tenants** on an
   unverified number (`WHATSAPP_MESSAGE_DESIGN.md §11`). That's roughly 8–10 active
   salons. **This, not compute, is today's hard scale bound.** Number verification is a
   prerequisite for growth and is not an engineering task.
2. **Postgres connections.** Pool per Cloud Run instance × max instances must stay under
   the Supabase limit. Use the transaction-mode pooler and keep pools small (2–5).

---

## 7. What is deliberately absent

Each of these was considered and rejected; the reason matters because otherwise it gets
re-proposed.

| Absent | Why |
|---|---|
| Background worker / queue / claim-lease / heartbeat / reaper | Only needed because a cron has no user. The interactive path has one, and the scheduled path enumerates. `min-instances=0` means there is no process to host a worker anyway. |
| `pg_cron` triggering the pipeline | `pg_net` is not installed; Postgres cannot make HTTP calls. pg_cron is used for pure SQL only (nightly recompute, pruning). |
| Two-request HITL state machine | The `ai.proposals` row is the continuation. Approval is an ordinary authenticated request. |
| Model-generated SQL | [00](00-principles.md#r5--forbidden-patterns). |
| Service-role key | Removes the only real tenant boundary. |
| Per-salon forked logic | Salon differences set *parameters*; they never fork *code*. 4 goals × 3 aggression levels = 12 behaviours from one path. Forking is how this becomes unmaintainable at 1,500 branches. |
| Autonomous send | Invariant I2. |
