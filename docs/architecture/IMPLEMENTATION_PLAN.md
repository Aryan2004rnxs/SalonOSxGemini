# Implementation plan

Task sequence for the architecture in this directory. One task = one commit, task ID in the
message.

**This plan supersedes the task sequence in
`plans/workflow/regular_offer_planning/IMPLEMENTATION_PLAN.md`.** That document remains
authoritative for the *statistical design* of the regular-offer workflow (its §4 L0–L5, §5
subsystems, §8 edge-case register). What changes here is the **architecture**: cron-first
background worker → master agent with agent-tools; `ai_worker` service role → claims
injection; two-request HITL machine → interactive proposal. Where the two disagree on
structure, this file wins. Where they disagree on a formula, that file wins.

---

## 0. Rules for the executing agent

1. **No independent architectural decisions.** Every table, endpoint, threshold, and file
   path is specified here or in the doc this task cites. Something missing → **STOP and
   ask.** Do not invent a default.
2. **`GATE` markers are blocking.** Halt, report, wait.
3. **The model never does arithmetic** (I1). The most important rule in this plan.
4. **Nothing customer-visible without owner approval** (I2).
5. **Never guess a contract you can read.** Open the file. Residual ambiguity is a GATE.
6. **Read the doc a task cites before starting it.** Every task names one.
7. **One task per commit.** Do not batch.
8. **Migrations are append-only.** Never edit one after reporting it applied.
9. **Report honestly.** Test fails → say so with output. Skipped → say so. Could not verify
   → say so.
10. **Do not "fix" adjacent code** you weren't asked to touch, even when it's wrong. Note it;
    move on. Two named examples: `deploy.sh:31` omits `GEMINI_IMAGE_MODEL`, and
    `agent.py:129-163` breaks the cache prefix. **F3 fixes the second on purpose.** Nothing
    else in that class gets touched incidentally.

---

## 1. Shape of the plan

Six tracks. **Two run in parallel from day one**, which is the whole point of the sequencing.

```
G   Gates            3 spikes. Everything else waits on G1+G2.
F   Foundation       gateway, data layer, layering test, envelope, streaming.
S   Schema           the ai schema.
E   Engine           the four deterministic finders + stages.
A   Analyst          plan → query → compute → narrate.
P   Phase 0          validation of regular_due.  ← runs in PARALLEL with F/S/E
R   Regular-due      gated on P.
```

Critical path: `G → F → S → E → ship four finders`. Phase 0 runs alongside; R starts only
when P clears.

**Ship the deterministic before the probabilistic** ([00](00-principles.md) §5). Four
finders and the analyst deliver real value with no unvalidated model in the path.

---

## 2. Track G — Gates (blocking, do first)

Three spikes. All three are cheap and all three can invalidate a design decision. Running
them first is the difference between a two-day correction and a two-week one.

| Gate | Status | Spike |
|---|---|---|
| G1 — claims injection | **BLOCKED** — needs `AI_DATABASE_URL` | `tests/spikes/g1_g2_claims_injection.py` (written, runnable) |
| G2 — role grants | **BLOCKED** — same credential | same file |
| G3 — `temp:` across the sub-agent boundary | **PASS, with a mechanism change** | `tests/spikes/g3_agent_tool_state.py` |

### G1 — Claims injection works · GATE · BLOCKED ON CREDENTIAL

Reference: [02 §9](02-identity-and-data-access.md#9-stop-gates-before-implementation).

Spike is written and self-checking: `gemini-orchestrator/tests/spikes/g1_g2_claims_injection.py`.
It refuses to run without a connection string rather than guessing, and it is read-only
except for G2's role creation, which it tears down.

```bash
AI_DATABASE_URL=postgresql://postgres:<pw>@<host>:6543/postgres \
G1_ORG_ID=<a real org uuid with customers> \
G1_OTHER_ORG_ID=<a different org uuid> \
python gemini-orchestrator/tests/spikes/g1_g2_claims_injection.py
```

What it asserts:

1. The deployed `current_org_id()` / `current_role_name()` / `current_branch_id()`
   bodies — read live via `pg_get_functiondef`, not from the repo file.
2. **`auth.jwt() -> 'app_metadata' ->> 'org_id'` sees the injected claim.**
3. `public.current_org_id()` returns the injected org.
4. A policy-gated `SELECT` returns that org's rows and **no** others.
5. With `G1_OTHER_ORG_ID`: another org's rows are invisible (the negative that catches
   a missing policy — 4 alone passes on an empty table).
6. After the transaction ends, the connection has **no claims and no role**.

> **Correction to this plan's earlier text.** It said the helpers resolve from
> `current_setting('request.jwt.claims', true)`. They do not — `002d_rls_hardening.sql:51-65`
> reads **`auth.jwt() -> 'app_metadata'`**. Two consequences: the probe must assert
> `auth.jwt()` specifically (a `current_setting` round-trip would pass while RLS still saw
> nothing), and **the injected claims JSON must nest `org_id` / `branch_id` / `role` under
> `app_metadata`**. Top-level keys round-trip through `current_setting` and still yield
> `NULL` from every helper — a silent, total RLS failure that presents as "no rows".
> Carry this into F1.

**Report the actual SQL and output.** If step 3 fails, stop: the fallback in
[02 §9](02-identity-and-data-access.md#9-stop-gates-before-implementation) (Mode B +
mandatory tenant predicate + a query builder that refuses to compile without one) becomes
the design, and F1 changes shape.

### G2 — Role grants are permitted on managed Supabase · GATE · BLOCKED ON CREDENTIAL

Same file, same invocation; needs the `postgres` role. Skippable with `--skip-g2`.

1. `CREATE ROLE ai_gateway NOLOGIN` (or LOGIN with a password if the pooler needs it).
2. `GRANT authenticated TO ai_gateway` — **does managed Supabase permit this?**
3. `SET LOCAL ROLE authenticated` as `ai_gateway` — does it succeed?
4. Confirm `ai_gateway` holds **no table privileges of its own**, so a missing role switch
   fails loudly rather than reading with the wrong identity, and does **not** have
   `BYPASSRLS`.

If (2) or (3) is refused, report before changing anything.

### G3 — `temp:` state across the sub-agent boundary · GATE · **RESOLVED**

Reference: [03 §T1](03-state-management.md). Spike:
`gemini-orchestrator/tests/spikes/g3_agent_tool_state.py`. **google-adk 2.6.2**
(`requirements.txt` floors at `>=2.4.0,<3` — this result is version-specific; pin it if it
becomes load-bearing).

**Result: PASS — but only via `mode='single_turn'` sub-agents.**

| Mechanism | `temp:` in | write-back out |
|---|---|---|
| `tools=[AgentTool(agent=specialist)]` | **FAIL** — only `['user:display_name']` arrives | no |
| `sub_agents=[specialist]` + `mode='single_turn'` | **PASS** — all four identity keys | **yes** |

`AgentTool` copies parent state filtering only `_adk` keys (`agent_tool.py:279-283`), then
passes the copy to `create_session()`, where `_session_util.extract_state_delta:54` drops
every `temp:` key (`:284-288`). Two layers, each correct alone. `_SingleTurnAgentTool`
instead calls `tool_context.run_node(...)` (`:369-400`), running inline in the parent's
session, so nothing is stripped.

Design in [03](03-state-management.md) holds. Three consequences:

- **E17 and the analyst attach via `sub_agents=[...]`, not `AgentTool`.** Updated in
  [10](10-file-layout.md) and [05 §2](05-master-agent.md).
- **F2 must assert `AgentTool(` appears nowhere** under `agents/` or `tools/`. The failure
  is *silent* — identity reads `None`, surfacing later as a `PermissionError` from
  `client_from_state`, in a different file. Only a test catches it.
- `single_turn` does **not** filter `_adk`-prefixed keys (`AgentTool` does). Harmless; we
  never write them. Do not start.

Also proven: **`temp:` cannot be seeded via `create_session(state=...)`** — it is dropped
there too. `_seed_identity` as a `before_agent_callback` is the only valid seeding point.

---

## 3. Track F — Foundation

| ID | Task | Doc | Notes |
|---|---|---|---|
| **F1** | `app/db/gateway.py`, `context.py`, `errors.py` | [02 §6](02-identity-and-data-access.md) | `SET LOCAL` only; needs a transaction; claims via `set_config` **parameterised**; role name a fixed literal, never from a claim; `statement_cache_size=0` for the transaction-mode pooler; pinned `search_path` |
| **F2** | `tests/test_architecture.py` + `test_gateway_isolation.py` | [10 §6](10-file-layout.md#6-teststest_architecturepy--the-anti-drift-guardrail) | **Includes the pool-reuse leak test** and the **`AgentTool(` ban** (G3/D-051 — the failure is silent, so only a test catches it). Write this before the second feature, not after |
| **F3** | Extract `SYSTEM_PROMPT` to `agents/master/prompts.py` as a constant; move per-user memory to Block 2 | [05](05-master-agent.md) | Fixes the `agent.py:129-163` f-string. Assert the prefix is byte-identical across two users |
| **F4** | `app/data/recency.py` + `gaps.py` + **`audience.py`** | [06 §6](06-fast-path-tools.md#6-known-defect-to-fix), [05-regular-due §3](opportunities/05-regular-due.md), [09 §8](09-data-contracts.md#8-audience-scope--org-wide-vs-branch-only) | Derived recency from `invoices`, not `last_visit_date`. **Parity test against `get_recall_context`**. `audience.py` + `queries/branch_attribution.sql` **already written** (D-050); it needs the F1 gateway to run against and unit tests for the four `filter_to_branch` branches |
| **F5** | Repoint `get_customer_insights(focus="lapsed")` at `data/recency.py`; add the OWNER/MANAGER check | [06 §5](06-fast-path-tools.md#5-permission-checks-go-first) | First real defect fix the owner will notice. **Also has no branch filter today** — all four focuses query `customers` org-wide (`app/tools/customers.py:71-214`), so a two-branch owner sees the other branch's lapsed list. Correct for a *read* (RLS is org-scoped, and an owner is entitled to it) but label the branch in the card rather than silently mixing. **Do not apply D-050's filter here** — `audience_scope` governs who is *messaged*, not what an owner may *see* |
| **F6** | `tools/_envelope.py` `@tool` decorator; adopt in new tools | [09 §1](09-data-contracts.md#1-tool-envelope) | Do **not** retrofit working tools (R: no churn) |
| **F7** | Split `main.py` → `api/routes_*.py`, `deps.py` (`require_owner`, `request_id`) | [10 §7](10-file-layout.md#7-migration-path-from-the-current-layout) | Mechanical. Assert existing endpoints unchanged |
| **F8** | `POST /api/ai/chat/stream` + `api/sse.py`; frontend consumes it | [09 §4](09-data-contracts.md#4-sse-frames) | `progress` emitted by the working layer, never the model |
| **F9** | Structured logging: the eight events, incl. `route_decision` and `validation_reject` | [04](04-failure-and-observability.md) | Ship before the engine — you cannot debug a funnel you don't log |

**F1 depends on G1+G2. F3 depends on nothing** and is the cheapest real win in the plan
(restores the prompt-cache discount immediately).

**One environment note for F1:** `DATABASE_URL` already exists as a Cloud Run secret and is
consumed by ADK's `DatabaseSessionService` (`session.py:24`). The gateway needs a **separate**
URL for the `ai_gateway` role — add `AI_DATABASE_URL`. Reusing `DATABASE_URL` would run the
gateway as whatever role the session service uses, which defeats G2's entire point.

---

## 4. Track S — Schema

`salon-erp-base/docs/migrations/ai/`, prefix `ai_NN_`. Next **public** migration is `025`
(`024_line_item_write_scope.sql` exists); the subfolder never collides.

Every file idempotent (`IF NOT EXISTS`, `CREATE OR REPLACE`, `DROP POLICY IF EXISTS` before
`CREATE POLICY`), opening with a *why* comment block in the house style of
`002d_rls_hardening.sql`.

| ID | File | Contents |
|---|---|---|
| **S1** | `ai_01_schema_and_roles.sql` | schema, `ai_gateway` role, enumerated grants, **`ai` NOT in Exposed schemas** |
| **S2** | `ai_02_catalog_and_rulebook.sql` | `offer_catalog`, `salon_rulebook`, `service_cadence`. Includes `salon_rulebook.audience_scope TEXT NOT NULL DEFAULT 'BRANCH_ONLY' CHECK (audience_scope IN ('BRANCH_ONLY','ORG_WIDE'))` — D-050, [09 §8](09-data-contracts.md#8-audience-scope--org-wide-vs-branch-only) |
| **S3** | `ai_03_capabilities.sql` | `salon_capabilities`, `item_attributes`, `branch_ai_state` |
| **S4** | `ai_04_context.sql` | `customer_lifecycle`, `customer_features`, `salon_briefing` |
| **S5** | `ai_05_runs_proposals.sql` | `runs`, `run_steps`, `proposals`, `proposal_plays`, `proposal_targets` + **the partial unique index** ([03 §7](03-state-management.md#7-concurrency)) |
| **S6** | `ai_06_ledger_tokens.sql` | `contact_ledger`, `offer_tokens`, `ranking_features`, `outcome_ledger` |
| **S7** | `ai_07_festivals.sql` | the four tables from [04-festival §2](opportunities/04-festival.md) |
| **S8** | `ai_08_functions.sql` | the five `SECURITY DEFINER` writers ([02 §5](02-identity-and-data-access.md)) + `resolve_offer_token` |
| **S9** | `ai_09_seed_offer_catalog.sql` | 24 primitives from `plans/offers.md`, both capability axes |
| **S10** | `ai_10_seed_festivals.sql` | 18 months, Maharashtra-weighted. **Gated on G4 below** |
| **S11** | `ai_11_cron.sql` | nightly lifecycle recompute, proposal expiry, festival runway alarm, log pruning. **Pure SQL only** — `pg_net` is absent |
| **S12** | `scripts/verify_ai_access.mjs` | the ten CI assertions from [02 §8](02-identity-and-data-access.md) |

Every `ai` table gets:

```sql
ALTER TABLE ai.<t> ENABLE ROW LEVEL SECURITY;   -- NOT automatic for SQL-created tables
GRANT SELECT, INSERT, UPDATE, DELETE ON ai.<t> TO authenticated;
CREATE POLICY "<t>_owner_rw" ON ai.<t> FOR ALL TO authenticated
  USING      (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER')
  WITH CHECK (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');
```

(Omit on global tables with no `org_id`: `offer_catalog`, `festivals`, `festival_calendar`.)

**Never `GRANT ... ON ALL TABLES`.** Enumerate. A blanket grant silently includes every table
added later, which is exactly when nobody is looking.

### G4 — Festival calendar data · GATE

18 months of instances, dates **cited per date**, plus proposed MAJOR/MINOR per `salon_type`.
Blocks S10, which blocks the festival finder. **Do not guess lunar dates** — a wrong Diwali
date is a wrong campaign for every customer of every salon simultaneously.

---

## 5. Track E — Engine

| ID | Task | Doc |
|---|---|---|
| **E1** | `opportunities/{engine,registry,context}.py` — `run()` skeleton, `RunOptions`, `ProposalDraft`, `dry_run` | [08 §1](08-opportunity-finder.md#1-standalone-by-construction) |
| **E2** | `preflight.py` — S0, every gate with its reason code | [08 §3](08-opportunity-finder.md#3-s0--preflight-gates) |
| **E3** | `finders/birthday.py` | [01-birthday](opportunities/01-birthday.md) |
| **E4** | `finders/final_callback.py` | [02-final-callback](opportunities/02-final-callback.md) |
| **E5** | `eligibility.py` — S2, incl. the **commented** birthday `HAS_FUTURE_BOOKING` exemption | [08 §5](08-opportunity-finder.md#5-s2--eligibility) |
| **E6** | `services/rules/contact_budget.py` | [08 §5](08-opportunity-finder.md#5-s2--eligibility) |
| **E7** | `finders/regular_due/lifecycle.py` + the nightly recompute + `branch_ai_state` maturity | [05-regular-due §3](opportunities/05-regular-due.md) |
| **E8** | `finders/churned.py` | [03-churned](opportunities/03-churned.md) |
| **E9** | `services/rules/festival_overlap.py` (pure, tested standalone) | [04-festival §6](opportunities/04-festival.md#6-overlap-with-other-classes--the-t17-correction) |
| **E10** | `finders/festival.py` | [04-festival](opportunities/04-festival.md) |
| **E11** | `assignment.py` — S4, the one LLM pass, menu pre-filtering | [08 §6](08-opportunity-finder.md#6-s4--offer-assignment-the-one-llm-pass) |
| **E12** | `takestep.py` + `services/rules/{discount_caps,margin_floor,commission_guard}.py` | [08 §7](08-opportunity-finder.md#7-s5--take-step) |
| **E13** | `diversity.py` — S6, holdback, jitter, depth non-escalation | [08 §8](08-opportunity-finder.md#8-s6--diversity-fatigue-holdback) |
| **E14** | `arbitration.py` — S7, priority, deferral logging | [opportunities README §4](opportunities/README.md#4-cross-class-priority-and-why-it-isnt-a-score) |
| **E15** | `copy.py` — S8 + the narration linter | [08 §2](08-opportunity-finder.md#2-stage-sequence) |
| **E16** | `draft.py` — S9, `ai.proposals` **only**, idempotent | [08 §9](08-opportunity-finder.md#9-s9--the-draft-and-where-it-must-not-be-written) |
| **E17** | `tools/opportunities_tool.py` — OWNER gate in the body; finder attached via `sub_agents=[...]` with `mode='single_turn'` (G3) | [08 §9](08-opportunity-finder.md#9-s9--the-draft-and-where-it-must-not-be-written) |
| **E18** | `api/routes_opportunities.py` — run / get / approve / reject | [09 §7](09-data-contracts.md#7-http-surface) |
| **E19** | `approval.py` — S10, promote + dispatch with the owner's JWT | [08 §10](08-opportunity-finder.md#10-s10--approve-and-dispatch) |
| **E20** | `/o/{token}` portal route + `ai.resolve_offer_token` + **billing "Apply to this bill"** | [08 §11](08-opportunity-finder.md#11-s11--attribution) |
| **E21** | `attribution.py` — the six-stage funnel + feedback edges | [08 §11](08-opportunity-finder.md#11-s11--attribution) |
| **E22** | `api/routes_internal.py` — `POST /internal/ai/scan`, OIDC, **no tenant in body**, chunked | [08 §1](08-opportunity-finder.md#scheduled-path-tenant-comes-from-enumeration) |

### Two shippable milestones inside E

- **E1–E6 + E16–E18: the first thing an owner sees.** Two finders, real proposals, approve
  and reject. No `regular_due`, no festival calendar, no LLM in the selection path. This is
  the milestone to aim for — it proves the whole architecture end to end with the two
  finders that cannot be wrong about their trigger.
- **E7–E10: churned + festival.** Needs lifecycle (E7) and the calendar (G4).

`regular_due` is **not** in track E. It is track R.

---

## 6. Track A — Analyst

| ID | Task | Doc |
|---|---|---|
| **A1** | `services/semantic/{query_spec,compiler}.py` — typed spec → parameterised SQL, per-entity filter allowlist, compiler-applied `COMPLETED` filter | [07 §3](07-analyst-agent.md#3-query_data--the-typed-semantic-layer) |
| **A2** | `services/compute/*` — the closed operation set, `Decimal` only, `{value, inputs, formula}` | [07 §4](07-analyst-agent.md#4-compute--deterministic-arithmetic) |
| **A3** | `agents/analyst/{agent,prompts,plan}.py` — the structured plan + its validator | [07 §2](07-analyst-agent.md#2-loop-shape) |
| **A4** | `services/narration/{linter,fallback}.py` — reject any digit absent from the payload | [07 §5](07-analyst-agent.md#the-narration-linter) |
| **A5** | `tools/analyst_tool.py` + master routing rules + a routing fixture set | [05 §3](05-master-agent.md) |
| **A6** | `derivation` + `comparison` card renderers | [09 §3](09-data-contracts.md#3-card-kinds) |

**A2 before A3.** Build the arithmetic, then let a model plan against it. The reverse order
produces a planner that emits rule kinds nothing implements.

Track A is independent of S and E and can be interleaved freely.

---

## 7. Track P — Phase 0

Owned entirely by
[`plans/workflow/regular_offer_planning/SELECTION_VALIDATION.md`](../../plans/workflow/regular_offer_planning/SELECTION_VALIDATION.md).
Tasks **P0–P14** with STOP GATEs at P1, P6, P7, P8, P13, P14. Do not restate them here — one
owner per topic.

Two things this plan adds:

1. **P runs in parallel with F, S, E, and A.** It writes no migration, touches no production
   data, and lives in `scripts/offer_lab/`. Nothing in tracks F/S/E/A waits on it.
2. **P1 is a hard gate on data handling:** the dump must be sanitised and the connection
   **verified read-only before any run** — `load_real.py` asserts it by attempting a write
   and requiring failure.

---

## 8. Track R — Regular due (gated on P)

| ID | Task | Doc |
|---|---|---|
| **R1** | Promote `scripts/offer_lab/pipeline.py` → `finders/regular_due/{shrinkage,uplift,incrementality,ranker}.py`. **A move, not a rewrite** | [05-regular-due §10](opportunities/05-regular-due.md#10-relationship-to-phase-0) |
| **R2** | `finders/regular_due/__init__.py` — the Finder implementation + registration | [05-regular-due §2](opportunities/05-regular-due.md) |
| **R3** | `ai.ranking_features` population — **features cannot be reconstructed later** | [05-regular-due §4](opportunities/05-regular-due.md) |
| **R4** | The archetype fixtures → `tests/fixtures/archetypes/`; the V0–V2 refusal assertions become permanent regression tests | [05-regular-due §9](opportunities/05-regular-due.md) |
| **R5** | Hysteresis — **only if** Phase 0 stability < 0.30 | [05-regular-due §6](opportunities/05-regular-due.md) |

R5 is conditional on purpose. Adding hysteresis without evidence is complexity in the ranking
path with nothing to point at.

---

## 9. Deployment

| ID | Task | Notes |
|---|---|---|
| **D1** | `AI_DATABASE_URL` secret; `AI_OPPORTUNITIES_ENABLED=false`; `OIDC_AUDIENCE` — in **`cloudbuild.yaml` AND `deploy.sh`** | The two paths already drift (`deploy.sh:31` omits `GEMINI_IMAGE_MODEL`). Add to both. **Do not fix the pre-existing drift in this task** — note it |
| **D2** | Assert `SUPABASE_SERVICE_KEY` appears **nowhere** in the orchestrator env or source | Absence is the control (I3). A CI grep, not a review item |
| **D3** | Cloud Scheduler commands documented in `gemini-orchestrator/README.md`: `ai-opportunity-scan` `0 2 * * 1` UTC (= Mon 07:30 IST; **IST has no DST, so this is stable forever**), OIDC + `roles/run.invoker`. **Provide the `gcloud` commands; do not run them** | `attemptDeadline` maxes at 30 min → the endpoint must be chunked |
| **D4** | End-to-end on ONE branch with the flag on for that branch only | **GATE** — report before any wider enablement |

---

## 10. What ships when

| Milestone | Contains | Owner-visible value |
|---|---|---|
| **M0** | G1–G3, F1–F4, F9 | nothing yet — the floor everything stands on |
| **M1** | F5, F3, F8 | lapsed list is correct; chat streams; prompt cache earns its discount |
| **M2** | S1–S8, E1–E6, E16–E18 | **birthday + callback proposals, approve/reject.** The first real feature |
| **M3** | E7–E10, S10 | churned + festival |
| **M4** | A1–A6 | the salary question, comparisons, derivations |
| **M5** | E11–E15, E19–E22 | LLM offer assignment, dispatch, attribution |
| **M6** | R1–R5 | regular due — **after** Phase 0 |

M2 is the milestone that matters. It is a complete vertical slice — finder → eligibility →
draft → card → approve → dispatch — with **no unvalidated model anywhere in it.** Everything
after M2 adds a finder or a specialist to a structure that has already been proven end to
end.

---

## 11. Open questions

Blocking, in order:

0. **A Postgres connection string for `xtvobisolpgiinvqpcrv`** — blocks G1 and G2, which
   block F1, which blocks all of S and E. Needed as `AI_DATABASE_URL`, from Supabase
   Dashboard → Project Settings → Database → Connection string (URI); G2's role checks
   additionally need the `postgres` role. Nothing local can supply it: `psql` is not on
   PATH, no `.env` in the repo holds a `DATABASE_URL` (only `SUPABASE_URL` and
   `SUPABASE_SERVICE_ROLE_KEY`), and the installed `supabase` CLI (v2.102.0) is
   authenticated to a **different account** — `supabase projects list` shows only
   `yoincnfnbwbvffalkcly` and `bijivuhguitbqdkvdopg`. The spike is written and will not
   run without it, by design.
1. **Festival dates + MAJOR/MINOR ratings** — blocks S10 → E10. (G4)
2. **Does Meta accept `/` in a dynamic URL suffix?** T1's `m/` base suggests the slash lives
   in the *approved base path*, so `/o/` may need to be baked into the approved URL rather
   than passed as a suffix. Blocks E20 and every template submission.
3. **Commission model per branch.** If `GROSS_PERCENTAGE`, cash and percentage discounts are
   forbidden outright and the live menu shrinks further. Blocks E12's real behaviour, not its
   code.
4. **`max_discount_pct = 20` and `min_margin_floor_pct = 55` are placeholders.** Confirm
   before the first real send.
5. **Five new WhatsApp templates** (M2–M6 in the plan's §5.8) are each a separate async Meta
   approval on the critical path. **Submit early.** Build all five with
   `https://booking.hivance.app/o/{{1}}` as the approved button URL — free at submission,
   expensive to retrofit.

Non-blocking but decide before M5: whether the bridge gains a service-key campaign path (a
security change needing its own review) or dispatch stays inside the owner's approve request
using their JWT. **The plan of record is the latter** — the bridge 403s SERVICE_KEY today
(`whatsappController.js:449-451`), and that is the right posture.

---

## 12. Definition of done, per track

- **G** — all three spikes reported with actual output; any design change recorded in
  [DECISIONS.md](DECISIONS.md).
- **F** — `tests/test_architecture.py` green; the pool-reuse leak test green; the prompt
  prefix byte-identical across two users.
- **S** — every migration idempotent on a fresh DB **and** on re-run; `verify_ai_access.mjs`
  passes including "`ai` is not an exposed schema".
- **E** — every `NO_ACTION` path writes a machine-readable reason (**a silent no-op is a
  bug**); interactive and scheduled runs produce identical drafts on the same fixture; zero
  rows in `public.active_campaigns` after S9.
- **A** — plan fixtures stable; the linter rejects a fabricated digit; no float in `compute`.
- **P** — the verdict report, per criterion: pass / fail / not-provable-offline.
- **R** — V0–V2 refusal assertions permanent; gap parity with `get_recall_context` green.
