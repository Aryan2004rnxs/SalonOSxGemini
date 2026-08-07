# 10 — File layout & module boundaries

Written for an agent about to create a file. **The question "where does this go?" must
have exactly one answer**, or the codebase grows a second way to do everything.

---

## 1. Target layout

```
gemini-orchestrator/app/
  main.py                    FastAPI app assembly only. No business logic.
  auth.py                    JWT verification (exists)
  session.py                 ADK session service (exists)
  supa.py                    PostgREST tenant client (exists)

  api/
    routes_chat.py           /api/ai/chat, /chat/stream
    routes_opportunities.py  proposal run/get/approve/reject
    routes_rulebook.py       rulebook GET/PUT
    routes_internal.py       /internal/ai/scan  (OIDC)
    sse.py                   frame encoding
    deps.py                  auth deps, require_owner, request_id

  db/
    gateway.py               THE ONLY connection owner. Pool, role switch, claims.
    context.py               TenantContext, Mode
    errors.py                asyncpg error → ErrorCode

  data/                      typed queries. One concept, one module.
    recency.py               visit recency from invoices (NOT last_visit_date)
    gaps.py                  inter-visit gaps, median, IQR
    audience.py              branch-only vs org-wide audience filter (D-050)
    capacity.py              slots, occupancy
    catalog.py               items, prices, cost, margin bands
    customers.py             traits, consent, lifecycle inputs
    revenue.py               revenue, tickets, payment mix
    queries/*.sql            named SQL files, loaded at import

  services/
    rules/                   business limits. Pure functions.
      discount_caps.py
      margin_floor.py
      contact_budget.py
      commission_guard.py
    compute/                 deterministic arithmetic. Decimal only.
      money.py
      aggregate.py
      commission_calc.py
    semantic/
      query_spec.py          query_data schema + validation
      compiler.py            spec → parameterised SQL
    narration/
      linter.py              reject digits absent from the payload
      fallback.py            deterministic renderers

  agents/
    master/
      agent.py               LlmAgent assembly
      prompts.py             BLOCK 1 constant + block assembly
    analyst/
      agent.py
      prompts.py
      plan.py                plan schema + validation

  tools/                     model-facing. Envelope in, envelope out.
    registry.py              ALL_TOOLS, asserted against the filesystem
    _envelope.py             @tool decorator: timeout, error mapping, logging
    financial.py catalog.py customers.py services.py stylist.py
    commission.py imagegen.py memory.py            (exist)
    analyst_tool.py          NOT an AgentTool — see below
    opportunities_tool.py    OWNER gate; specialist attached via sub_agents

  opportunities/             THE ENGINE. Pure library. See 08.
    engine.py registry.py context.py preflight.py
    finders/{birthday,final_callback,churned,festival,regular_due/}.py
    eligibility.py assignment.py takestep.py diversity.py
    arbitration.py copy.py draft.py approval.py attribution.py prompts.py

  tests/
    test_architecture.py     THE GUARDRAIL. Import rules, registries, layering.
    test_tools_envelope.py   parameterised over the registry
    test_gateway_isolation.py cross-tenant, pool reuse
    fixtures/
```

### Specialists attach via `sub_agents`, never `AgentTool` — G3

Gate G3 (`gemini-orchestrator/tests/spikes/g3_agent_tool_state.py`, google-adk 2.6.2)
proved that a bare `AgentTool` **strips `temp:` state**, so a specialist wrapped in one
reads tenant identity as `None`. See [03 §T1](03-state-management.md) for the root cause.

```python
# analyst/agent.py
analyst = LlmAgent(name="analyst", mode="single_turn", ...)

# agents/master/agent.py
master = LlmAgent(
    name="master",
    tools=[...fast-path FunctionTools...],
    sub_agents=[analyst, opportunity_finder],   # ADK exposes these as tools itself
    before_agent_callback=_seed_identity,
)
```

`analyst_tool.py` / `opportunities_tool.py` therefore hold the **OWNER gate and the
envelope**, not a wrapper: `llm_agent.py:1129-1146` auto-wraps a `single_turn`
sub-agent in `_SingleTurnAgentTool` and the framework does the exposing.

`test_architecture.py` asserts `AgentTool(` appears nowhere under `agents/` or
`tools/`. That assertion is load-bearing because **the failure is silent** — identity
reads as `None` and surfaces later as a `PermissionError` from `client_from_state`,
in a different file, looking like an auth bug.

Elsewhere:

```
salon-erp-base/docs/migrations/ai/ai_NN_*.sql    ai schema (next public number is 025)
salon-erp-base/src/components/ai/cards/          one renderer per card kind
scripts/verify_ai_access.mjs                     the §8 checks from doc 02
scripts/offer_lab/                               Phase 0 harness (SELECTION_VALIDATION.md)
docs/architecture/                               this directory
```

---

## 2. The dependency rule

```
api/ ──────┐
           ├──> tools/ ──> agents/ ──┐
           │                          ├──> services/ ──> data/ ──> db/
           └──> opportunities/ ───────┘
```

Allowed: downward only.

Forbidden, each with the failure it causes:

| Forbidden | Failure |
|---|---|
| `data/` → `services/` | cycle; every change touches both |
| `services/` → `tools/` | business logic becomes untestable without ADK |
| `opportunities/` → `api/` or `tools/` | engine can no longer be scheduled or tested (breaks I9) |
| any finder → another finder | adding one finder changes others |
| `db/` → anything above it | the gateway becomes app-aware |

**Enforced by `tests/test_architecture.py`**, which walks the AST for imports. Not by
review — review misses this reliably.

---

## 3. Layer contracts

| Layer | May import | Must not | Testable without |
|---|---|---|---|
| `db/` | asyncpg, stdlib | anything in `app/` above it | DB (mock conn) |
| `data/` | `db/`, stdlib | `services/`, `tools/`, ADK | LLM |
| `services/` | `data/`, `db/`, stdlib | `tools/`, `agents/`, ADK, FastAPI | LLM **and** HTTP |
| `opportunities/` | `services/`, `data/`, `db/` | FastAPI, ADK, `api/`, `tools/` | HTTP and ADK |
| `agents/` | `tools/` (registry), ADK | `data/`, `db/` directly | — |
| `tools/` | `services/`, `data/`, `opportunities/`, ADK | FastAPI | — |
| `api/` | everything | — | — |

The `services/` row is the important one: **if you can't unit-test it without an LLM and
without HTTP, it's in the wrong layer.** That single test catches most misplacement.

---

## 4. Naming

| Thing | Convention | Example |
|---|---|---|
| Module | snake_case, singular concept | `contact_budget.py` |
| Tool function | verb_noun, matches the model-facing name | `get_financial_summary` |
| Finder module | the class it finds | `churned.py` |
| SQL file | `<entity>_<purpose>.sql` | `invoices_revenue_by_day.sql` |
| Migration | `ai_NN_<topic>.sql` | `ai_05_runs_proposals.sql` |
| Reason code | SCREAMING_SNAKE, in [09](09-data-contracts.md) | `MARGIN_FLOOR` |
| Card kind | snake_case, in [09](09-data-contracts.md) | `opportunity_list` |
| Card renderer | PascalCase matching the kind | `OpportunityListCard.tsx` |

---

## 5. Where things go — the lookup table

Consult this before creating a file.

| I need to… | File | Not |
|---|---|---|
| add a metric to an existing tool | that tool + its card renderer | a new tool |
| add a new question type | a new tool **or** the analyst's semantic layer | inline SQL in the master |
| change a discount cap | `services/rules/discount_caps.py` | a prompt |
| add an opportunity class | `opportunities/finders/<new>.py` + registry + a doc | the engine |
| change how a gap is computed | `data/gaps.py` | anywhere else — one owner |
| add a card | [09](09-data-contracts.md) + renderer + producing tool | ad-hoc JSON |
| add a reason code | [09](09-data-contracts.md), then use it | a bare string |
| add a prompt rule | `agents/*/prompts.py` | a Python f-string at the call site |
| add an env var | `cloudbuild.yaml` **and** `deploy.sh` | one of them |
| change the master's routing | `agents/master/prompts.py` + a routing fixture | prompt only |

---

## 6. `tests/test_architecture.py` — the anti-drift guardrail

This file is the mechanism that keeps the architecture from eroding under
agent-authored change. It must exist **before** the second feature lands.

```python
def test_opportunities_is_pure():
    """I9: the engine must be callable from cron and tests."""
    assert_no_imports("app/opportunities", ["fastapi","google.adk","sse_starlette",
                                            "app.api","app.tools"])

def test_layering():
    assert_no_imports("app/data",     ["app.services","app.tools","app.agents","app.api"])
    assert_no_imports("app/services", ["app.tools","app.agents","app.api","google.adk"])
    assert_no_imports("app/db",       ["app.data","app.services","app.tools","app.api"])

def test_finders_are_independent():
    """Adding a finder must not change existing ones."""
    for f in finder_modules():
        assert_no_imports(f, [m for m in finder_modules() if m != f])

def test_registry_matches_filesystem():
    """A file that exists but isn't registered is a silently dead feature."""
    assert set(registry.FINDERS) == set(discover_finder_files())
    assert set(t.__name__ for t in tools.ALL_TOOLS) == set(discover_tool_functions())

def test_no_service_role_key():
    assert_absent_in_source("app/", ["service_role", "SUPABASE_SERVICE_KEY"])

def test_no_session_scoped_set():
    """SET without LOCAL leaks identity across pooled requests."""
    assert_no_regex("app/db/", r"\bSET\s+(?!LOCAL\b)")

def test_system_prompt_is_constant():
    """I8: an f-string here silently destroys the cache prefix."""
    assert_no_fstring_in("app/agents/master/prompts.py", "SYSTEM_PROMPT")

def test_every_tool_returns_envelope():
    for tool in tools.ALL_TOOLS:
        assert_returns_envelope(tool)   # success and failure paths
```

Every one of these encodes a failure that has a named cost elsewhere in these documents.

---

## 7. Migration path from the current layout

Incremental. Nothing below requires a rewrite, and each step is independently shippable.

| Step | Action | Risk |
|---|---|---|
| 1 | Add `db/`, `data/`, `services/`, `tests/test_architecture.py` | none — new files |
| 2 | Split `main.py` into `api/routes_*.py` | low — mechanical |
| 3 | Move `agent.py` → `agents/master/`; extract Block 1 as a constant | low; fixes the cache bug |
| 4 | Add `_envelope.py`; adopt in new tools, retrofit old ones when touched | none |
| 5 | Build `opportunities/` fresh against the target layout | none — new |
| 6 | Add the analyst | none — new |

**Do not rewrite working fast-path tools for consistency.** That is churn with
regression risk and no user-visible gain. They migrate when they're being changed anyway
([06](06-fast-path-tools.md#7-migration-posture)).

---

## 8. Document ownership

One topic, one owner. A new `.md` written to avoid editing the owning file splits the
topic and both rot.

| Topic | Owner |
|---|---|
| Invariants, anti-drift rules | [00](00-principles.md) |
| Components, deployment, scale | [01](01-system-topology.md) |
| Identity, RLS, `ai` schema access, roles | [02](02-identity-and-data-access.md) |
| State tiers, bypass, concurrency | [03](03-state-management.md) |
| Failures, timeouts, logging, edge cases | [04](04-failure-and-observability.md) |
| Master prompt, routing | [05](05-master-agent.md) |
| Fast-path tools | [06](06-fast-path-tools.md) |
| Analyst, semantic layer | [07](07-analyst-agent.md) |
| Engine stages, standalone contract | [08](08-opportunity-finder.md) |
| Envelopes, cards, codes, HTTP | [09](09-data-contracts.md) |
| Layout, layering, tests | this file |
| One opportunity class | `opportunities/0N-*.md` |
| Dated decisions and reversals | [DECISIONS.md](DECISIONS.md) |
