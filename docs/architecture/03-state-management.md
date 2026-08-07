# 03 — State management

Most AI-application bugs are state bugs: the wrong identity, a stale value, a leak
between users, or a payload that should never have entered the model's context. This
document defines every place state may live and what may go there.

---

## 1. The five tiers

| Tier | Lifetime | Storage | Holds | Never holds |
|---|---|---|---|---|
| **T1 Turn** | one turn | ADK `temp:` state + ContextVars | auth token, org_id, user_id, role, attachments, request_id | anything needed next turn |
| **T2 Conversation** | one thread | ADK session state (no prefix) + event history | `active_proposal_id`, last period discussed, tool call/response history | secrets, large payloads |
| **T3 Durable user** | forever | `public.ai_user_memory` | owner preferences ("reply in Hinglish", "₹20/haircut") | business policy |
| **T4 Durable tenant** | forever | `ai.*` | proposals, ledger, lifecycle, rulebook, calibration | per-user preference |
| **T5 System of record** | forever | `public.*` | invoices, customers, campaigns | AI drafts |

The two mistakes to watch for: **T3/T4 confusion** (a user preference is not salon
policy — see §4) and **anything from T4 leaking into T1's prompt**.

---

## 2. T1 — turn state, and why it is a ContextVar

The existing mechanism is correct and should not be redesigned:

```
main.py:136-140       request_auth_token.set(auth.token)   … ContextVars
agent.py:166-186      _seed_identity()  → callback_context.state["temp:user_auth_token"]
supa.py:78-83         client_from_state()  → tenant client bound to that token
```

Why a ContextVar rather than a parameter: **ADK owns the call stack** between the
request handler and the tool body, so there is nowhere to thread an argument through.
The ContextVar is set once at the boundary. It is task-local, so concurrent requests in
one process cannot see each other's.

Why `temp:`: keys with that prefix are **not persisted** to the session DB
(`supa.py:23-26`). An auth token in T2 would be a durable credential in a database —
exactly what you don't want.

### Rules

1. `_seed_identity` writes **every** identity key on **every** turn, including empty
   ones. `TURN_ATTACHMENTS_STATE_KEY` is already set to `[]` unconditionally
   (`agent.py:184-185`) precisely so a prior turn's attachments cannot leak forward.
   **Every new T1 key follows this pattern.** A key written only when present is a key
   that goes stale.
2. Below the ADK boundary, identity is a **parameter** (`ctx: TenantContext`). Only
   tool bodies read `tool_context.state`; they immediately convert it to a
   `TenantContext` and pass that down.
3. `request_id` is minted per turn and appears in every log line and SSE frame.

### Sub-agent propagation — RESOLVED by G3 (google-adk 2.6.2)

Gate G3 has run. Spike: `gemini-orchestrator/tests/spikes/g3_agent_tool_state.py`.
Verdict: **`temp:` propagates only via `mode='single_turn'` sub-agents. A bare
`AgentTool` does NOT propagate it.** The design in this document holds unchanged;
only the *attachment mechanism* changes.

| Mechanism | `temp:` reaches the sub-agent? | Write-back to parent? |
|---|---|---|
| `tools=[AgentTool(agent=specialist)]` | **No** — keys seen: `['user:display_name']` | No |
| `sub_agents=[specialist]`, `specialist.mode='single_turn'` | **Yes** — all four identity keys | **Yes** |

**Why `AgentTool` fails**, in two layers that each look correct alone:

1. `agent_tool.py:279-283` copies the parent's state, filtering only `_adk`-prefixed
   keys — so `temp:` keys **are** in the copy.
2. `agent_tool.py:284-288` hands that copy to `create_session()`, and
   `_session_util.extract_state_delta:54` **drops every `temp:` key**, because temp
   state has no persisted home. `AgentTool` builds a fresh `InMemorySessionService`
   per call, so the sub-agent gets a *new session* — and `temp:` cannot survive
   session creation.

Reading only step 1 suggests it works. It does not. This is why G3 was a spike and
not a source read: the earlier source-only conclusion was wrong.

`_SingleTurnAgentTool.run_async` (`agent_tool.py:369-400`) instead calls
`tool_context.run_node(...)`, which runs the sub-agent **inline in the parent's own
session**. No session is created, so nothing is stripped — and writes flow back for
free (proven: the master sees `temp:child_wrote` later in the same turn).

**Two consequences that must not be lost:**

- **This failure is silent.** Under `AgentTool`, `state.get("temp:user_auth_token")`
  returns `None`, not an error. `client_from_state` then raises `PermissionError` —
  which reads like an auth bug, from a wiring bug, in a different file. `F2`'s
  architecture test must assert that **no specialist is wrapped in a bare
  `AgentTool`** (see [10 §file-layout](10-file-layout.md)).
- **`single_turn` does not filter `_adk`-prefixed keys** (`AgentTool` does). Harmless
  here because we never write `_adk` keys. Do not start.

Seeding correction, also from G3: **`temp:` can only be seeded from a callback or a
tool, never from `create_session(state=...)`** — `extract_state_delta:54` drops it
there too. `_seed_identity` as a `before_agent_callback` is the only valid seeding
point, which is what this document already specifies.

The ContextVar fallback (`agent.py:38-54`) is **no longer needed for this purpose**
and stays where it is, for the request-scoped logging it already serves.

---

## 3. T2 — conversation state

ADK persists session state (keys without `temp:`) plus the event history.

**Use it for handles, not data.** After the finder runs:

```python
tool_context.state["active_proposal_id"] = draft.id
tool_context.state["active_proposal_period"] = draft.period_key
```

Next turn the owner says *"drop the third one"*. The master reads the id from state,
calls `amend_proposal(proposal_id, ...)`, and the rows are re-read from `ai`. The
**rows themselves are never in state** — they'd be stale the moment anything changed,
and they'd bloat every subsequent turn's context.

### Bounding conversation growth

Tool responses accumulate in event history and are replayed to the model each turn.
Three rules:

1. Tool summaries stay ≤ ~200 characters (§5).
2. Cards go through the bypass, so they never enter history.
3. Long threads get truncated by ADK; anything that must survive belongs in T3 or T4,
   not in the conversation.

---

## 4. T3 vs T4 — the distinction that protects the system

| | T3 user memory | T4 tenant policy |
|---|---|---|
| Table | `public.ai_user_memory` | `ai.salon_rulebook` |
| Scope | one user | one branch |
| Written by | the model, via `remember_preference` | **a human only** |
| Read by | the **master** prompt | the **opportunity engine** prompt |
| Example | "reply in Hinglish" | `max_discount_pct = 20` |

**The model may write T3. The model may never write T4.**

Rationale: T4 governs money. If rejection feedback appended free text to a policy
prompt, you would have unbounded growth, one bad rejection permanently skewing
behaviour, and an unreviewed memory-poisoning vector.

So rejections are stored as a **fixed enum** (`TOO_DISCOUNTED`, `WRONG_SERVICE`,
`WRONG_CUSTOMERS`, `BAD_TIMING`, `MESSAGE_TONE`, `TOO_MANY_RECIPIENTS`, `OTHER`).
Deterministic rules map repeated signals to a **proposed** rulebook edit the owner
accepts explicitly — which increments `version` and attributes the change to a human
with a timestamp.

The only free-text channel into the engine's prompt is `salon_rulebook.owner_notes`,
capped at 1000 characters, owner-authored.

### Memory is eager, and that is deliberate

`_dynamic_instruction` (`agent.py:129-163`) loads **all** memory rows every turn rather
than waiting for the model to decide to look. Correct: a preference like *"always reply
in Hinglish"* is worthless if the model must remember to check. Lazy recall suits
*facts*; eager suits *instructions*, and these are instructions.

`recall_preferences` therefore stays only for the explicit question *"what do you
remember about me?"*.

### The cache bug this creates, and the fix

Appending memory **into** `SYSTEM_PROMPT` makes the cache prefix vary per user and per
turn, so the ~90% cached-input discount claimed in `BUILD_EXPLANATION.md §5` is not
being earned. Fix in [05](05-master-agent.md): keep `SYSTEM_PROMPT` a true constant and
inject memory as a **separate later block**.

```
BLOCK 1  static master prompt      identical for every user, every turn  → cached
BLOCK 2  "What you remember: …"    per-user, changes rarely
BLOCK 3  the turn                  volatile
```

---

## 5. The UI-payload bypass

**The single most important pattern in this architecture.** It already exists at
`main.py:149-156`:

```python
for fr in event.get_function_responses() or []:
    resp = fr.response if isinstance(getattr(fr, "response", None), dict) else {}
    card = resp.get("ui_card")
    if card:
        cards.append(card)
```

A tool returns `ui_card`; the server plucks it and forwards it. **The model never sees
it.** Every tool returning structured data follows this envelope:

```python
{
  "summary": "7 opportunities worth ~₹18,400. Top: 3 birthdays this week.",  # model sees
  "ui_card": {"kind": "opportunity_list", "proposal_id": "...", "rows": [...]},  # UI only
  "state": {"active_proposal_id": "..."},                                   # → T2
}
```

Three failures prevented at once:

1. **Context exhaustion.** 150 customer rows would consume the window and degrade every
   later turn in the thread.
2. **Numeric corruption.** A value the model never sees is a value it cannot mangle
   (invariant I1).
3. **Latency.** Re-emitting a table as prose costs output tokens and seconds.

### Rules

- `summary` ≤ ~200 characters, prose, may name at most 2–3 salient figures.
- `ui_card.kind` comes from the closed enum in [09](09-data-contracts.md). An unknown
  kind must render as a graceful fallback, never a crash — an old client will receive
  new kinds.
- Cards are emitted **as they arrive**, so the owner sees the table while the model is
  still writing.
- **A tool returning >20 rows without a `ui_card` is an architecture violation** and the
  review should reject it.

---

## 6. Multi-user isolation

Four rules, each with a concrete leak it prevents.

**a) Cache keys start with `org_id`.** A cache keyed on `service_name` alone serves
salon A's price to salon B. Cache the *pool*, never tenant *data*.

**b) No `@lru_cache` on anything taking a `TenantContext`.** `get_runner()`
(`agent.py:202-205`) is correctly cached — the Runner holds no tenant state. Caching a
data function is a leak.

**c) `SET LOCAL`, never `SET`.** Covered in [02](02-identity-and-data-access.md#six-details-that-are-load-bearing).
The pool-reuse test in that document is the one that catches this.

**d) ADK sessions are keyed by `user_id`.** Two owners of the same org have separate
threads. Session lookup passes `user_id=auth.user_id`
(`main.py:125`) — a session id alone must never be sufficient to fetch a thread.

---

## 7. Concurrency

| Scenario | Behaviour |
|---|---|
| Same user, two turns at once | Allowed. Separate ContextVars. ADK may interleave writes to session state — so **never read-modify-write** T2; overwrite whole keys. |
| Two owners, one branch, both run the finder | Idempotent on `(branch_id, workflow, period_key)`. The second reuses the open proposal. |
| Two owners approve simultaneously | Status-guarded `UPDATE … WHERE status = 'AWAITING_APPROVAL'`. Second is a no-op → **409**, not a double send. |
| Scan overlaps an interactive run | Same idempotency key. Whichever lands first owns the proposal. |
| Interactive run while a proposal is open | Do not create a second. Return the existing one with its state. |

Idempotency is enforced by a **partial unique index**, not by application checks:

```sql
CREATE UNIQUE INDEX uq_ai_proposals_open
  ON ai.proposals (branch_id, workflow_code, period_key)
  WHERE status IN ('DRAFT','AWAITING_APPROVAL','APPROVED','DISPATCHING');
```

Application-level "check then insert" loses the race. The index does not.

---

## 8. Streaming and state

`/api/ai/chat` (`main.py:118-177`) buffers everything and returns once. Fine for a
3-second answer; unusable for a 15–40s opportunity scan, where a silent POST looks
broken and the owner reloads.

Add `/api/ai/chat/stream` (SSE). Keep the buffered endpoint for compatibility.

| Frame | Payload | Source |
|---|---|---|
| `progress` | `{step, message}` | **The layer doing the work**, never the model |
| `token` | `{text}` | Model narration |
| `card` | the `ui_card` | Bypass, as it arrives |
| `image` | `{storagePath, caption}` | Bypass |
| `error` | `{code, message}` | Typed error (see [04](04-failure-and-observability.md)) |
| `done` | `{session_id, request_id}` | Terminal |

**Progress messages are emitted by the tool, not invented by the model** — a model
narrating "checking birthdays…" is guessing about work it hasn't seen the result of.

State rules under streaming: T2 writes commit only on successful completion, so a
dropped connection leaves no half-updated thread. If the client disconnects mid-run, the
run continues to completion (a proposal already written stays written) — the owner finds
it on reconnect rather than losing work.
