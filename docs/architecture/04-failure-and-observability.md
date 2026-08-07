# 04 — Failure handling & observability

Design principle: **every failure has a named class, a defined owner-visible outcome,
and a log line that identifies it.** An AI system that fails ambiguously is worse than
one that fails loudly, because the owner cannot tell a bug from an empty result.

---

## 1. Failure taxonomy

Six classes. Each has one correct response, and conflating them is the usual mistake.

| Class | Example | Retry? | Owner sees | Log |
|---|---|---|---|---|
| **F1 Auth** | expired JWT, wrong role | no | "Please sign in again" / "Owner-only" | INFO |
| **F2 Not permitted** | STAFF asks for customers | no | "This needs owner access" | INFO |
| **F3 No data** | no invoices in period | no | "No data for that period" | INFO |
| **F4 Needs setup** | WhatsApp disabled, rulebook empty | no | Setup prompt + the exact next action | INFO |
| **F5 Transient** | Vertex 429/503, pool timeout | **yes, bounded** | Nothing, if the retry succeeds | WARN |
| **F6 Defect** | our bug, bad SQL, contract violation | no | Generic apology + `request_id` | **ERROR** |

**F2 vs F3 is the one that is currently ambiguous and must not be.**
`app/tools/customers.py:1-15` documents it: a STAFF caller gets zero rows from RLS,
which is indistinguishable from "no customers exist" at the data layer.

The fix is to check role **before** querying:

```python
role = role_from_state(tool_context.state)
if role not in ("OWNER", "MANAGER"):
    return err("NOT_PERMITTED", "Customer lists are available to owners and managers.")
rows = ...
if not rows:
    return err("NO_DATA", "No customers match that filter.")
```

Two different messages, two different UI treatments, no guessing. **Every new tool does
this.** Never `SELECT` first and infer permission from emptiness.

---

## 2. Tools never raise into the model

A tool that raises gives ADK an opaque failure, and the model narrates something
invented. Every tool returns a typed envelope:

```python
{"ok": False, "error": {"code": "NO_DATA", "message": "No completed bills for July."}}
```

Codes are the closed enum in [09](09-data-contracts.md). The master prompt instructs:
*relay the message, do not retry, do not invent an alternative.*

Implementation: a `@tool` decorator that wraps the body, catches everything, maps known
exceptions to codes, and logs unknowns as F6 with the `request_id`. **No tool body
contains a bare `try/except` that swallows** — the decorator owns that, so behaviour is
uniform and one fix improves every tool.

---

## 3. Timeouts, at every layer

Unbounded waits are the failure that turns one slow query into a dead instance.

| Layer | Limit | Mechanism |
|---|---|---|
| Postgres statement | 15s interactive · 60s service | `SET LOCAL statement_timeout` in the gateway |
| Pool acquire | 5s | asyncpg `timeout=` |
| Vertex call | 30s | client timeout |
| One tool | 45s | `asyncio.wait_for` in the decorator |
| Interactive turn | 90s | request-level; SSE sends `error` then `done` |
| Scheduled batch | 20 min | under Scheduler's 30-min `attemptDeadline` |

**The interactive ceiling drives a design constraint.** A 90-second turn budget is why
the opportunity finder narrows to ~30 candidates in SQL before its single batched LLM
pass. Per-customer LLM calls over 250 customers cannot fit and must never be attempted
on this path. The architecture is shaped by this number.

---

## 4. Retries

| Failure | Policy |
|---|---|
| Vertex 429/503 | 3 attempts, exponential backoff 1s/2s/4s, jittered |
| Vertex 400 (bad request) | **no retry** — it's our prompt; F6 |
| Pool timeout | 1 retry |
| Statement timeout | **no retry** — it will time out again; F6, and fix the query |
| Malformed model JSON | 1 retry with a repair instruction, then deterministic fallback |
| Anything with a side effect | **no blind retry** — idempotency key first |

Never retry a write without an idempotency key. The partial unique index on
`ai.proposals` (see [03](03-state-management.md#7-concurrency)) is what makes a retried
scan safe.

---

## 5. Degradation ladder

Each component fails to a *lesser* answer, never to an error page.

| Component fails | Degrades to |
|---|---|
| Memory load | Base prompt. A memory hiccup must never break chat. **Already correct** at `agent.py:140-144`. |
| One of five finders | The other four, with a visible note: "Couldn't check festivals this time." |
| The offer-assignment LLM pass | Deterministic default mechanism per class. Proposal still lands. |
| Copywriter | Deterministic f-string template. |
| Analyst planning | Fast-path tool if one covers the question; else "I can't break that down yet." |
| Streaming | Buffered endpoint. |
| Gateway unavailable | Fast-path PostgREST tools keep working. |

**Partial success is a first-class outcome.** A proposal built from four of five finders
is useful, and saying which one failed is honest. Silently returning four is not.

---

## 6. `NO_ACTION` is a success

Every stage may terminate with a machine-readable reason. **A silent empty result is a
bug**, and the reason codes are what make the funnel explainable to an owner.

```
INSUFFICIENT_HISTORY · STAGE_0_MANUAL_ONLY · RULEBOOK_INCOMPLETE · TENANT_INACTIVE
MESSAGING_DISABLED · WALLET_LOW · PROPOSAL_PENDING · COOLDOWN_ACTIVE · NO_CAPACITY
OCCUPANCY_HIGH · NO_VALID_PLAY · MODEL_RECOMMENDS_NO_ACTION · FESTIVAL_COLLISION
```

Per-customer exclusions accumulate in `suppression_reasons TEXT[]` so the UI can show
the funnel:

> 248 customers → 31 opted out → 12 have bookings → 40 messaged recently → 18 due →
> **7 selected**

That view is what makes the system trustworthy. An owner who can see why 241 people were
excluded believes the 7. And the model must be told explicitly that proposing nothing is
acceptable — otherwise it will always invent something.

---

## 7. Observability

### Structured logs

Every line carries `request_id`, `org_id`, `branch_id`, `user_id`, `mode`, `component`.
**Never** a phone number, a customer name, or a token.

```json
{"ts":"...","level":"INFO","request_id":"...","org_id":"...","component":"opportunities",
 "event":"finder_complete","finder":"birthday","candidates":6,"ms":180}
```

### The eight events that matter

| Event | Why |
|---|---|
| `route_decision` | **Misrouting is invisible** — the owner just gets a worse answer. Log intent + chosen tool + confidence. Without this you cannot measure misroute rate. |
| `tool_call` | name, ms, ok, error code |
| `llm_call` | model, input/output tokens, cached tokens, ms |
| `finder_complete` | per finder: candidates, ms |
| `validation_reject` | which filter, which candidate — **this is how you learn the rules are too tight** |
| `proposal_created` | proposal id, play count, target count |
| `owner_decision` | verdict + reason enum — the feedback loop's raw material |
| `no_action` | reason code |

### Cost tracking

Log `cached_content_token_count` on every LLM call. Without it you cannot tell whether
the cache-prefix discipline in [05](05-master-agent.md) is actually working — and
prompt-cache regressions are silent and expensive.

### Metrics worth alerting on

| Metric | Alert |
|---|---|
| F6 rate | > 1% of turns |
| p95 turn latency | > 20s interactive |
| Misroute rate (sampled review) | > 10% |
| Validation reject rate | > 60% — rules are too tight, or the model is being handed a bad menu |
| Cached-token ratio | < 50% — prefix discipline has regressed |
| Scan completion | any branch skipped two weeks running |

---

## 8. Resource limits

| Limit | Value | Reason |
|---|---|---|
| Concurrent tool calls per turn | 4 | Bounds fan-out; matches the finder's batch concurrency |
| Concurrent finder branches per scan batch | 5 | One salon must not starve the pool |
| Pool size per instance | 2–5 | Instances × pool must stay under Supabase's connection cap |
| Rate limit | 30 turns/user/hour, 200/org/hour | Cost containment and abuse |
| Max rows into a card | 200 | Beyond that, paginate |
| Max recipients per proposal | 40 default, 100 hard cap | Under the 250/24h shared WhatsApp ceiling |

The WhatsApp ceiling deserves emphasis: **250 unique recipients per rolling 24 hours,
shared across every tenant** on an unverified number. One salon over-sending degrades
delivery for all of them, which is why recipient caps live in SQL where no prompt or
owner setting can override them.

---

## 9. Prompt-injection posture

Untrusted text reaches the model from `customer_notes`, customer names, service names,
and the owner's own message. Assume it is adversarial.

| Control | Where |
|---|---|
| Identity never a model-controlled parameter | I4. Tenant comes from the JWT or enumeration. |
| Untrusted text is fenced and labelled | Prompt builder wraps it: `<customer_note untrusted="true">…</customer_note>` |
| Model output validated before any effect | Take-step, narration linter, template linter |
| No model-generated SQL | I5 / R5 |
| Role gates in code | Tool body, not prompt text |
| Structured output schemas | `response_schema` on every structured call |

The worst realistic outcome of a successful injection is therefore **a bad suggestion
the owner rejects** — not data exfiltration and not an unapproved send. That is the
property the controls exist to guarantee.

---

## 10. Edge cases

Grouped by cause. Each has one correct behaviour; ambiguity here is what produces
inconsistent code.

### Time
- All salon-facing dates resolve through `org_timezone(org_id, branch_id)`. The server
  runs UTC; salons are IST. Naked `CURRENT_DATE` is off by 5h30m and wrong near
  midnight — the bug appears only in evening usage.
- Birthday windows compare `(month, day)` with **year wraparound**, never a constructed
  date. `birth_day = 29 AND birth_month = 2` in a non-leap year → treat as 1 March.
- `period_key` is the ISO week computed in IST.

### Tenancy
- A customer may exist in two branches of one org (`customers` is unique on
  `(org_id, phone_number)`, `branch_id` separate) → dedupe per branch; never two
  branches' offers in one week.
- `catalog_items.branch_id IS NULL` means org-wide → every catalog query needs
  `(branch_id IS NULL OR branch_id = $1)`.
- An owner in multiple orgs: the JWT's `org_id` is authoritative, re-verified per
  request.

### Data quality
- Blank `full_name` → excluded. A WhatsApp template variable may never be empty.
- Phone: new rows are bare 10 digits (`upsert_walkin_customer`, migration 018); legacy
  rows hold `+91…`. Normalise both; unparseable → excluded with a reason.
- All `cost_price` NULL → use the assumed service margin, set `used_assumed_cogs`, and
  **surface it in the UI**. A margin computed from an assumption must look different
  from one computed from data.
- Guard three division-by-zeros with `NULLIF`: recency index (median gap = 0), revenue
  velocity (dwell = 0), occupancy (capacity = 0).
- `appointments.services` is untyped JSONB and is not always an array (the trigger
  checks `jsonb_typeof`); legacy key `duration_mins` coexists with `duration_minutes`.
- Every revenue and visit query filters `invoice_status = 'COMPLETED'`. The enum also
  contains `CANCELLED`, `REFUNDED`, `DRAFT`.

### Model output
- Offer code not in the pre-filtered menu → candidate rejected, walk to the next. **No
  LLM retry loop.**
- Empty candidate list → `MODEL_RECOMMENDS_NO_ACTION`. A success.
- A digit in narration that is absent from the computed payload → reject, fall back to
  the deterministic string. This is the I1 backstop.

### Owner actions
- Approve after `expires_at` → 409 `PROPOSAL_EXPIRED`.
- Raise a discount above `max_discount_pct` → reject, naming the exact cap.
- Wallet spent between propose and approve → re-check; offer a reduced list; 402 if
  zero.
- Reject → cooldown does **not** apply (a rejection is not a send), but do not re-run
  before the next scheduled period.
- Partial dispatch → per-target `send_status`; `DISPATCH_FAILED` only if zero sent.

### Messaging
- `admin_whatsapp_permissions.is_premium_enabled` defaults **false** for every new
  branch, so a 403 is **routine, not exotic** → surface as a setup prompt (F4), never as
  an error.
- A play that cannot be expressed in an approved template is invalid. **Never generate a
  template.**
- The bridge is on Render's free tier (15–50s cold starts behind a 25s client timeout).
  Do not change that timeout without confirming the tier hasn't moved to paid.
