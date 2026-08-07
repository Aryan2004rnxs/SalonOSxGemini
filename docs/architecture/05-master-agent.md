# 05 — Master agent

The single agent the salon talks to. Its job is **routing, narration, and rendering** —
nothing else.

Implementation: `app/agents/master/` (currently `app/agent.py`).

---

## 1. Responsibilities

| Does | Does not |
|---|---|
| Interpret intent, pick a tool | Query the database directly |
| Chain tools within a turn | Compute anything (invariant I1) |
| Narrate a tool's `summary` | Reformat a tool's structured rows |
| Ask a clarifying question when genuinely ambiguous | Decide business policy |
| Relay a typed error verbatim | Retry a failed tool on its own initiative |
| Save durable user preferences | Write tenant policy (T4 — see [03](03-state-management.md#4-t3-vs-t4--the-distinction-that-protects-the-system)) |

The master **never** talks to Postgres. If it needs a fact, a tool fetches it. This is
what keeps the prompt small enough to stay cached and makes every data path testable
without an LLM.

---

## 2. Tool surface — hybrid, not pure delegation

Pure delegation is tempting and wrong. *"What's today's revenue?"* is 1 model call + 1
tool today. Through an analyst agent it becomes master → analyst → tool → analyst
summarises → master narrates = **4 model calls**: a 3–4× latency and cost regression on
the most common question in the product.

So route by **question shape**, not by domain.

```
MASTER
├─ FAST PATH — direct FunctionTools, one hop, single lookup
│    get_financial_summary · get_service_analytics · get_staff_service_breakdown
│    get_stylist_metrics · calculate_commissions · get_customer_insights
│    get_catalog_pricing
│
├─ sub_agent  analyst              derived · multi-step · what-if · comparison
├─ sub_agent  opportunity_finder   the 5 classes + offer assignment   [OWNER ONLY]
├─ FunctionTool generate_or_edit_image
└─ FunctionTool remember_preference · recall_preferences · forget_preference
```

The two specialists are attached as `sub_agents=[...]` with `mode='single_turn'`, **not**
as `AgentTool`s. ADK exposes them to the model as tools either way; only `single_turn`
carries `temp:` identity across the boundary. Gate G3 proved `AgentTool` silently drops
it — [03 §T1](03-state-management.md), [10](10-file-layout.md).

### The routing rule, stated for the prompt

| Question shape | Route | Example |
|---|---|---|
| One lookup, one period, no derivation | **fast path** | "Today's revenue?" · "Facial price?" |
| Comparison, hypothetical, or multi-step arithmetic | **analyst** | "How does this month compare?" · "Salary if base were ₹2,000?" |
| "What should I do?" / "find me business" | **opportunity_finder** | "Any opportunities?" · "Who should I message?" |
| Create or edit an image | **image** | "Make a Diwali poster" |
| A lasting preference stated | **remember** | "I pay ₹20 per haircut" |

**Ambiguity is allowed and handled by calling both.** *"Is my business doing okay?"*
legitimately spans analyst and opportunity_finder. Prefer calling both and synthesising
over guessing — but log `route_decision` either way, because misrouting is invisible: the
owner receives a worse answer and never knows a wrong turn was taken.

### One analyst, not several

Splitting into financial-analyst / customer-analyst / staff-analyst recreates today's
nine-tool sprawl one level down and adds routing ambiguity — *"how much revenue did
lapsed customers bring?"* belongs to two of them. One analyst with a typed query layer
covers all of it.

---

## 3. Prompt architecture — three blocks, and why

Cached input bills at roughly a tenth of fresh input, and Gemini's implicit caching keys
on a **stable prefix**. So block order is a cost decision, not a style one.

```
BLOCK 1  STABLE     role · routing rules · tool list · output contract · prohibitions
                    → module-level constant. NEVER an f-string.
BLOCK 2  SEMI       "What you remember about this user: …"   (per-user, rare change)
BLOCK 3  VOLATILE   the turn's message and attachments
```

**The current bug.** `_dynamic_instruction` (`agent.py:129-163`) returns
`f"{SYSTEM_PROMPT}\n\n…{remembered}\n"` — memory is concatenated *into* the system
instruction, so the prefix varies per user **and** per turn. The ~90% cached-input
discount claimed in `BUILD_EXPLANATION.md §5` is not being earned.

**The fix:** keep `SYSTEM_PROMPT` intact and untouched as Block 1; emit memory as a
separate, clearly delimited block after it. The content the model sees is the same; the
prefix becomes stable.

Never put a timestamp, `request_id`, `session_id`, or `period_key` above Block 3. That
is the commonest way to silently destroy a prefix.

Verify it worked: log `cached_content_token_count` and alert if the cached ratio drops
below 50% ([04](04-failure-and-observability.md#cost-tracking)).

---

## 4. What Block 1 must contain

The existing `SYSTEM_PROMPT` (`agent.py:56-126`) is well-built and mostly stays. Six
additions, each preventing a specific failure:

1. **Tool list with routing hints.** One line per tool saying when to use it *and when
   not to*. The existing `get_catalog_pricing` entry is the model to copy: *"factual
   menu, NOT what actually sold (that's get_service_analytics)"* — negative guidance is
   what prevents the most common misroute.

2. **The no-arithmetic prohibition, explicitly.** *"Never compute, estimate, or adjust a
   number. Every figure comes from a tool. If a tool didn't return it, say you don't
   have it."*

3. **The card contract.** *"Structured results are displayed automatically. Do NOT
   re-list rows or figures. Add one or two sentences of insight."* Already present at
   `agent.py:115-117` and load-bearing — without it the model re-emits the whole table.

4. **Error relay.** *"If a tool returns an error, relay its message. Do not retry, do
   not substitute a different tool, do not invent an alternative answer."*

5. **`NO_ACTION` is legitimate.** *"'Nothing to do this week' is a valid, useful
   answer. Never manufacture an opportunity."* Omit this and the model always invents
   something.

6. **Permission honesty.** *"Some capabilities are owner-only. If a tool says not
   permitted, relay that plainly — never work around it with another tool."*

Keep the existing period-defaulting rule (*default to today and say which period you
used*) — it's good UX and prevents a clarifying round trip.

---

## 5. Chaining and the "scratchpad" question

**No scratchpad component is needed.** Three separate needs, and only one requires
anything new:

| Need | Mechanism |
|---|---|
| Chain tool calls within a turn | **Free.** ADK keeps every call and response in context for the rest of the turn. That *is* the scratchpad. |
| Decide what to display | **Not the model's job.** The `ui_card` bypass at `main.py:149-156` routes structured data to the UI directly. |
| Carry a handle across turns | **ADK session state** (T2). `state["active_proposal_id"]` survives to the next turn. |

What replaces a scratchpad is a discipline: **big payloads bypass the model; the model
gets a summary and a handle.** See [03](03-state-management.md#5-the-ui-payload-bypass).

Chaining limits: max 4 tool calls per turn; max 2 sequential rounds. Beyond that the
question belongs to the analyst, which has a planning step designed for it.

---

## 6. Streaming and progress

The owner must see motion during a 15–40 second finder run, or the UI reads as broken.

- `progress` frames are emitted by **the tool doing the work** — never invented by the
  model, which cannot know the result of work it hasn't seen.
- Cards stream as they arrive, so the table appears while narration is still being
  written.
- Narration begins only after the tool returns.

See [03](03-state-management.md#8-streaming-and-state) for the frame contract.

---

## 7. Model choice

`gemini-2.5-flash` (env `GEMINI_MODEL`). Correct for this role: routing plus 1–2
sentences of narration is not a reasoning-heavy task, and the master runs on every
single turn, so it is the most cost-sensitive component in the system.

Where a stronger model may be justified: the analyst's *planning* step and the offer
assignment pass. Both are per-request configurable and both are rare relative to master
turns. Do not upgrade the master.

---

## 8. Testable properties

Routing correctness needs a fixture set, not vibes.

1. **Routing fixtures.** ~40 labelled questions → expected route. Run on every prompt
   change. A prompt edit that improves one route and breaks three is otherwise
   invisible.
2. **Prefix stability.** Two turns from two different users produce byte-identical Block
   1. Assert on the string, not on a token count.
3. **No arithmetic.** Given a tool returning `{revenue: 12345}`, no digit appears in the
   narration that isn't in the payload.
4. **Card silence.** Given a 50-row card, narration length stays under ~300 characters
   and does not enumerate rows.
5. **Error relay.** Given `{ok: false, code: NOT_PERMITTED}`, the reply states the
   limitation and calls no further tool.
6. **Role gate.** A STAFF caller invoking `opportunity_finder` gets `NOT_PERMITTED` from
   the **tool body** — never from prompt text, because the model decides whether to call
   it.

---

## 9. Adding a tool — the exact change budget

Three files. If your change touches more, the abstraction is wrong; stop and say so.

1. `app/tools/<name>.py` — implementation returning the standard envelope
2. `app/tools/registry.py` — register it
3. `app/agents/master/prompts.py` — one line in the tool list, with negative guidance

Then: a routing fixture for it, and its entry in [09](09-data-contracts.md) if it
introduces a card kind.
