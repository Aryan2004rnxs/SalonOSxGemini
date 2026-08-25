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
U   Owner UI         cards, proposal page, rulebook, capability inbox.   ← §8b
P   Phase 0          validation of regular_due.  ← runs in PARALLEL with F/S/E
R   Regular-due      gated on P.
D   Deployment       Cloud Run config, Scheduler, one-branch rollout.
```

**Track U was added 2026-08-08** after an audit found the eleven card kinds and three named
screens in doc 09 had no owning task. Without it M2 ships as endpoints with no screen.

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
| G1 — claims injection | **PASS** — 12/12, incl. the cross-tenant negative | `tests/spikes/g1_g2_claims_injection.py` |
| G2 — role grants | **PASS** — 8/8, after a PG16 grant correction | same file |
| G3 — `temp:` across the sub-agent boundary | **PASS, with a mechanism change** | `tests/spikes/g3_agent_tool_state.py` |

**All three gates are cleared. F1 is unblocked.** Run of record: PostgreSQL **17.6**,
managed Supabase (`xtvobisolpgiinvqpcrv`), 20/20 checks, two real orgs.

### G1 — Claims injection works · GATE · **PASS**

Reference: [02 §9](02-identity-and-data-access.md#9-stop-gates-before-implementation).

Spike is written and self-checking: `gemini-orchestrator/tests/spikes/g1_g2_claims_injection.py`.
It refuses to run without a connection string rather than guessing, and it is read-only
except for G2's role creation, which it tears down.

```bash
AI_DATABASE_URL=postgresql://postgres:<pw>@<host>:5432/postgres \
G1_ORG_ID=<a real org uuid with customers> \
G1_OTHER_ORG_ID=<a different org uuid> \
python gemini-orchestrator/tests/spikes/g1_g2_claims_injection.py
```

Use the **session pooler (5432)**, not the transaction pooler (6543): G2 issues
`CREATE ROLE`. `statement_cache_size=0` is set regardless, since the transaction pooler
is what F1 will run against in production.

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

**Result: 12/12.** All six assertions hold, including step 5 — with two real orgs, the
other org's rows were invisible (0 visible), so the policy is genuinely filtering rather
than the table merely being empty. The `app_metadata` nesting requirement is confirmed
empirically: the probe reported `auth.jwt()=True current_setting=False` for all three
helpers, i.e. they resolve **only** through `auth.jwt()`.

### G2 — Role grants are permitted on managed Supabase · GATE · **PASS**

Same file, same invocation; needs the `postgres` role. Skippable with `--skip-g2`.

1. `CREATE ROLE ai_gateway NOLOGIN` — permitted.
2. `GRANT authenticated TO ai_gateway` — permitted.
3. `SET LOCAL ROLE ai_gateway` then `SET LOCAL ROLE authenticated` — both succeed, **but
   only after the PG16 grant correction below.**
4. `ai_gateway` holds no table privileges of its own (0) and does **not** have `BYPASSRLS`.
5. Added: `ai_gateway` with no claims injected reads **0 rows** from `public.customers` —
   it fails closed, so a forgotten claims injection cannot read with ambient authority.

> **PG16+ role-membership correction — this changes the S1 migration.**
>
> The first run failed step 3 with `permission denied to set role "ai_gateway"`, which
> looked like a managed-Supabase restriction. It was not. PostgreSQL 16 split role
> membership into three independent options — ADMIN (may grant onwards), SET (may
> `SET ROLE` to it), INHERIT (gets privileges ambiently) — and **`CREATE ROLE` grants its
> creator ADMIN only.** Verified directly: after `CREATE ROLE`, `pg_auth_members` showed
> `{admin_option: True, set_option: False, inherit_option: False}`.
>
> So `ai_01_schema_and_roles.sql` (S1) **must** contain:
>
> ```sql
> GRANT ai_gateway TO <connecting_role> WITH SET TRUE, INHERIT FALSE;
> ```
>
> `SET TRUE` is what makes the switch legal. **`INHERIT FALSE` is load-bearing:** the
> gateway must hold authority only while it has explicitly switched, never ambiently
> ([02 §4](02-identity-and-data-access.md)) — that is what makes assertion 5 above hold.
> Omit the clause and the gateway raises at runtime, reading like a platform limitation
> when it is a one-line missing grant.
>
> Note this is a property of the *creator's* membership, not of Supabase. It will bite
> identically on any self-hosted PG16+.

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
| **F10** | `app/authz/capabilities.py` — the `Capability` enum, `CAPABILITY_ROLES`, `require()` | [11 §3](11-engine-runtime.md#3-capabilities) | **Added 2026-08-25 (D-060).** The engine is OWNER-only; the copilot stays OWNER + MANAGER. **Positive enumeration** — read `041_role_enumeration_hardening.sql` first. Do not touch `main.py`'s `_AI_ALLOWED_ROLES`; that is the separate surface gate. The test asserting MANAGER holds no money-facing capability *is* the control |
| **F11** | `app/meter/` — the `Meter` port, `UserMeter`, `ServiceMeter`; needs migration **`ai_13`** | [11 §4](11-engine-runtime.md#4-metering) | **Added 2026-08-25 (D-061).** `public.claim_ai_usage` cannot serve the scheduled path: it derives identity from the session, `release_ai_usage` expires after 10 minutes, and `ai_usage_ledger` has RLS with no policy. Reserve-then-commit, separate ceiling from chat |

**F1's dependency on G1+G2 is cleared** (both PASS — see §2). **F3 depends on nothing** and
is the cheapest real win in the plan (restores the prompt-cache discount immediately).

**F1–F3 and F9 are done** (2026-08-08). **F10 belongs with S5** — E17's OWNER gate calls it.
**F11 belongs with S12** — nothing bills until the first LLM pass exists.

Carry into F1, both measured rather than assumed:
- Claims **must** nest `org_id` / `branch_id` / `role` under `app_metadata` (G1).
- The role grant **must** be `WITH SET TRUE, INHERIT FALSE` (G2 / **D-052**).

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
| **S1** | `ai_01_schema_and_roles.sql` | schema, `ai_gateway` role, enumerated grants, **`ai` NOT in Exposed schemas**. Must include `GRANT ai_gateway TO <connecting_role> WITH SET TRUE, INHERIT FALSE` — **D-052**, verified on PG 17.6; omitting `SET TRUE` breaks the gateway at runtime, omitting `INHERIT FALSE` removes its fail-closed property |
| **S2** | `ai_02_catalog_and_rulebook.sql` | `offer_catalog`, `salon_rulebook`, `service_cadence`. **`salon_rulebook`'s complete column set is [09 §10](09-data-contracts.md)** — including `brand_posture`, `max_brand_risk`, `festival_greeting_opt_in` (new), and `audience_scope TEXT NOT NULL DEFAULT 'BRANCH_ONLY' CHECK (audience_scope IN ('BRANCH_ONLY','ORG_WIDE'))` (D-050). **`min_margin_floor_pct` and the contact caps are NOT rulebook columns** — they are platform floors, not owner preferences. `offer_catalog`'s column set is [09 §9](09-data-contracts.md) |
| **S3** | `ai_03_capabilities.sql` | `salon_capabilities`, `item_attributes`, `branch_ai_state` |
| **S4** | `ai_04_context.sql` | `customer_lifecycle`, `customer_features`, `salon_briefing` |
| **S5** | `ai_05_runs_proposals.sql` | `runs`, `run_steps`, `proposals`, `proposal_plays`, `proposal_targets` + **the partial unique index** ([03 §7](03-state-management.md#7-concurrency)) |
| **S6** | `ai_06_ledger_tokens.sql` | `contact_ledger`, `offer_tokens`, `ranking_features`, `outcome_ledger` |
| **S7** | `ai_07_festivals.sql` | the four tables from [04-festival §2](opportunities/04-festival.md). `ai.festivals` adds **`sensitivity_class TEXT NOT NULL CHECK IN ('SECULAR','CULTURAL_BROAD','REGIONAL_ONLY','IDENTITY_BOUND')`**, `region_scope TEXT[] NOT NULL DEFAULT '{ALL}'`, `festival_group_code TEXT`, `service_categories TEXT[]`, `lead_days SMALLINT`, `is_range BOOLEAN`. `ai.festival_calendar` adds **`source_url TEXT NOT NULL`** + `source_note TEXT` + `end_date DATE`. `festivals` and `festival_calendar` are **global — no `org_id`, no owner policy** — D-053 |
| **S8** | `ai_08_functions.sql` | the five `SECURITY DEFINER` writers ([02 §5](02-identity-and-data-access.md)) + `resolve_offer_token` |
| **S9** | `ai_09_seed_offer_catalog.sql` | 24 primitives, **full column set and all 24 rows in [09 §9](09-data-contracts.md)** — both capability axes plus `brand_risk`, `erodes_price_perception`, `tier_viability`, `owned_by_workflow`, `disabled_reason` (D-054). Global table: no `org_id`, no owner policy. Disabled rows still inserted, each with a `disabled_reason` — incl. the three wallet-dependent codes (D-055) |
| **S10** | `ai_10_seed_festivals.sql` | **GENERATED — never hand-edited.** Run `node scripts/build_festival_seed.mjs`. Already built and verified: 21 identities, 37 instances, runway 2028-03-27. Refuses to emit on a blank `source_url`, an unknown `festival_code`, a past date, <18 months runway, or a structural problem (duplicate `(code,date)`, impossible date, `end_date` vs `is_range` mismatch, unknown `sensitivity_class`, a category outside `catalog_items.category`, an unmapped region code). All nine refusals were exercised against a throwaway tree; each writes nothing and exits non-zero. **S7's table definitions must match the generated INSERT column lists** — a mismatch surfaces as the seed failing to apply, which is the intended place to find out. Also emits `ai.state_code(TEXT)`; see G4 finding 3 |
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

### G4 — Festival calendar data · **CLEARED 2026-08-08**

**Dates retrieved and cited**, not guessed. **Built and verified:**

```
festivals.csv        21 identities
calendar             37 instances from 3 file(s)
runway               2028-03-27 (floor 2028-02-08) OK
no upcoming instance MUHURAT_SEASON
wrote ./salon-erp-base/docs/migrations/ai/ai_10_seed_festivals.sql (272 lines)
```

Source `drikpanchang.com` per-month Indian calendar pages, one `source_url` per row, with
**Diwali cross-verified against a second independent source** (Wikipedia infobox) — both give
2026-11-08 and 2027-10-29. The table with `sensitivity_class` per festival is in
[04-festival §2](opportunities/04-festival.md#seeded-dates--retrieved-2026-08-08-cited).

**The calendar runs to 2028-03 because 18 months from 2026-08 is 2028-02** — 2026+2027 alone
would leave the runway 6 weeks short and the script refuses to emit. That refusal is the
point: it fired during the build and forced the 2028 file, which is exactly the failure it
exists to catch happening to someone in a hurry in 2028.

**Four dates across three codes are deliberately NOT seeded** rather than inferred. The two
kinds of absence differ: Dhanteras (both years) and Navratri start have **no identity row at
all**, so a calendar row for them is refused outright; `ANANT_CHATURDASHI` has an identity but
no 2027 instance. Their pages 404 or omit the year.
Dhanteras is conventionally two days before Lakshmi Puja, which *would* give 2026-11-06, but
that is reasoning, not a citation, so it stays out. The build script rejects any row without a
`source_url`, so a guess cannot enter later either.

**A known limit of the runway check, stated so S4 does not assume more than it gives:** it
compares the *global* maximum date against the floor, and the orphan advisory fires only for a
code with zero instances anywhere. So `ANANT_CHATURDASHI`'s missing 2027 is currently silent —
it surfaces only once the 2026 row falls into the past, at which point the past-date refusal
forces the prune and the code becomes a reported orphan. Per-code runway coverage is the next
refusal to add; it is not needed for S4.

**Fixed during verification: the builder derived "today" from `toISOString()` (UTC).** For the
first 5h30m of every IST day that reads as yesterday, which would let an already-past date pass
the refusal and pull the runway floor a day early. It was live at the time — UTC said
2026-08-07 while IST said 2026-08-08. Now `toLocaleDateString('en-CA', {timeZone:
'Asia/Kolkata'})`, matching the plan's rule that every date window is branch-local.

**Wedding muhurat season is on none of these calendars** and needs a panchang source.
`MUHURAT_SEASON` therefore exists as an identity with zero instances, which the builder
reports on every run (`no upcoming instance MUHURAT_SEASON`) rather than letting its absence
read as "no festivals coming".

**Two findings that change the build:**

1. **The 2026 Diwali cluster is tighter than [04-festival §10](opportunities/04-festival.md)
   assumed.** Narak Chaturdashi, Lakshmi Puja and Diwali **all fall on 2026-11-08 — one
   date** — with Govardhan Puja 11-10 and Bhai Dooj 11-11. Five named festivals in four days.
   `festival_group_code` clustering is therefore the difference between one message and
   five, during the busiest week of the salon year. **Build it first, and use these exact
   dates as the test fixture** — it is real data.
2. **Owner decision: Diwali and Holi are `IDENTITY_BOUND`**, not `CULTURAL_BROAD` (D-053).
   Greeting copy for them requires prior-year booking evidence; everyone else gets capacity
   framing. Year 1 greets nobody for those two.
3. **`salon_profiles.state` is free text, so Gate A as written would never match.**
   `ProfileTab.tsx:226` is a plain 100-char input with the placeholder `"Maharashtra"`, saved
   as `state.trim() || null` — there is no dropdown and no constraint. So the column holds
   `"Maharashtra"`, `"maharashtra"`, `"MH"` or NULL, and comparing it directly against a
   `region_scope` of `ARRAY['MH']` matches **nothing**. This is the kind of bug that ships:
   `REGIONAL_ONLY` festivals would simply never fire, silently, and look like a data problem.
   **Fix: `ai.state_code(TEXT)`**, emitted by the seed builder — lowercases, strips
   non-letters (so `"M.H. "` and `"MAHARASHTRA"` both resolve), maps 34 states/UTs plus
   common aliases (`Orissa`→`OD`, `Pondicherry`→`PY`, `Uttaranchal`→`UK`). **Unrecognised or
   NULL returns NULL, which fails the region test** — a salon that never filled in its
   address gets capacity copy, never a regional greeting. Fail closed.

Remaining owner input is **verification** of the 37 rows against a panchang — not authoring.
S10 is unblocked and generated.

---

## 5. Track E — Engine

| ID | Task | Doc |
|---|---|---|
| **E0** | `opportunities/runtime/{ports,stages,deps}.py` — the six `Protocol` ports, the four adapter sets, the stage driver. **Before E1** | [11 §1–§2](11-engine-runtime.md) |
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

### Outcome · **REVISE** · reported 2026-08-25

**P0–P8 are built** (`scripts/offer_lab/`); **P9–P14 are not**, which that directory's own README
states. The verdict is committed at `scripts/offer_lab/out/phase0_verdict.md` — note the
filename, which is *not* the `out/verdict.md` the earlier execution guide told S14 to require.

| Test | Result |
|---|---|
| P7 cold-start ladder | ✅ passes cleanly — the mechanical safety rails work |
| P1 read-only / sanitisation proof | ✅ passes (moot: no real data) |
| **P6 bake-off** | 🔴 **0/6 archetypes cleared.** B3 does not beat B2 |
| **P8 contamination** | 🔴 `UNSAFE_AT_CURRENT_SCALE` — −19.7% gap bias, 6.0× selected ratio |
| `regularity_index` adaptivity | 🔴 backwards (26 vs 17 at equal population) |
| SEASONAL_BRIDAL abstention | 🔴 selects 21 at V5 instead of abstaining |

**Consequence:** track R is replanned — see [§8](#8-track-r--regular-due--replanned-2026-08-25-gate-returned-revise)
and **D-058**. P9–P14 are **not scheduled**, because the verdict they would refine has already
recommended shipping B2; re-open them when R6′'s re-test gate opens.

**Gap-bias calibration and donation rate remain NOT MEASURABLE** — synthetic only, and recovering
your own generator's parameters is circular. B2 requires no such calibration, which is a further
argument for it.

Two things this plan adds:

1. **P runs in parallel with F, S, E, and A.** It writes no migration, touches no production
   data, and lives in `scripts/offer_lab/`. Nothing in tracks F/S/E/A waits on it.
2. ~~**P1 is a hard gate on data handling**~~ — **moot; see below.**

### The real-data arm is cancelled · **decided 2026-08-08**

Measured against the live database: **8 orgs, 10 branches, 23 customers, 71 COMPLETED
invoices, first invoice 2026-06-25.** Six weeks of history. Per branch:

```
Main Branch    16 customers   58 invoices   2026-06-25 → 2026-08-07
Kothrud         4 customers   12 invoices   2026-07-11 → 2026-08-05
Baner           1 customer     1 invoice    2026-08-04
```

The real-data arm needs **≥6 months and ≥40 repeat customers per branch**. No branch is within
an order of magnitude, and every branch is `STAGE_0_MANUAL_ONLY` under §5.1's own maturity
rules — the engine would refuse to run on all of them.

**So P11 is struck** (`backtest.py` on real branches, 3 truncation points) and **P1's STOP GATE
is moot** — there is no dump to sanitise. Everything else in `SELECTION_VALIDATION.md` stands:
P9 (longitudinal 26-period), P10 (closed-loop 52-period), P12 (sensitivity sweep), P13 (blind
panel) and P14 (verdict) are synthetic or analytical and run unchanged.

P13's blind panel becomes **more** important, not less: with no real calibration, an owner's
judgment on 30 selected vs 30 rejected customers is the strongest external check available.

**What this costs, stated plainly rather than glossed:** gap-bias calibration and donation rate
— the two metrics that need *real* return behaviour — are **not measurable yet**. Synthetic
archetypes validate non-degeneracy, stability and sensitivity only; recovering your own
generator's parameters is circular and proves nothing about real customers. Two consequences:

1. **Track R ships on weaker evidence than designed.** The live holdback (D15) becomes the only
   real evidence rather than a confirmation of an offline result. It is already in from send
   one, so the mechanism exists — it now carries more weight.
2. **Do not report a donation rate or an uplift from synthetic data.** Fabricated precision
   destroys owner trust faster than admitting you don't know yet (§4 L13).

Revisit when any single branch reaches ~6 months and ~40 repeat customers. Until then this is
evidence *for* the Stage 0 design: a 23-customer platform does not need an offer engine, it
needs the recall call list, which is cheaper, converts better, and accumulates the data that
unlocks Stage 1.

---

## 8. Track R — Regular due · **REPLANNED 2026-08-25, gate returned `REVISE`**

**Phase 0 has reported, and it did not say `PASS`.** `scripts/offer_lab/out/phase0_verdict.md`
recommends **REVISE**: the full L0–L5 pipeline cleared the bake-off bar in **0 of 6 archetypes**,
and the verdict's own recommendation (c) is *"do not promote `pipeline.py` into
`app/opportunities/finders/regular_due/` (track R1)"*. See **D-058**.

| ID | Task | Doc |
|---|---|---|
| ~~**R1**~~ | ~~Promote `pipeline.py` → `{shrinkage,uplift,incrementality,ranker}.py`~~ | ❌ **CANCELLED.** Do not promote. "A move, not a rewrite" is the wrong instruction for the loser of its own validation |
| **R1′** | `finders/regular_due/` implementing **B2** — `days_since > 1.3 × the customer's own median gap` — plus the three gates below | [05-regular-due §10](opportunities/05-regular-due.md#10-relationship-to-phase-0) |
| **R2** | `finders/regular_due/__init__.py` — the Finder implementation + registration | [05-regular-due §2](opportunities/05-regular-due.md) |
| **R3** | `ai.ranking_features` population — **features cannot be reconstructed later** | [05-regular-due §4](opportunities/05-regular-due.md) |
| **R4** | The archetype fixtures → `tests/fixtures/archetypes/`; the V0–V2 refusal assertions become permanent regression tests, **extended with the two new abstention cases** | [05-regular-due §9](opportunities/05-regular-due.md) |
| ~~**R5**~~ | ~~Hysteresis if stability < 0.30~~ | ❌ **CANCELLED.** No case for complexity in the ranking path of a one-liner |
| **R6′** | Write the **re-test gate** into `05-regular-due.md §10`: the thresholds at which B3 is attempted again | [05-regular-due §10](opportunities/05-regular-due.md#10-relationship-to-phase-0) |

### R1′ — the three gates, and why B2 alone is not enough

B2 is the baseline the twelve-layer pipeline failed to beat. But B2 by itself reproduces two of
the four measured failures, so it ships with the gates Phase 0 identified as **missing** (as
distinct from the machinery it identified as *not helping*):

| Gate | Reason code | The measurement that demands it |
|---|---|---|
| Dispersion suppression | `INTERVAL_TOO_UNCERTAIN` | `regularity_index` adaptivity ran **backwards** — UNISEX_CHAOTIC selected 26 against BARBER_TIGHT's 17 at equal population, when the requirement is *fewer*. The index is computed for reporting only today (D-011); this gate is what makes it load-bearing |
| Acyclic-clientele abstention | `NO_NATURAL_CADENCE` | SEASONAL_BRIDAL selected **21** at V5 instead of abstaining. A gap model applied to clientele with no cadence at all is confident nonsense |
| **No platform prior borrowing, at all** | `INSUFFICIENT_OWN_HISTORY` | Cross-archetype contamination measured **−19.7% gap bias** and a **6.0× selected ratio** — `UNSAFE_AT_CURRENT_SCALE`. The customer's own history only; refuse below a minimum gap count |

### R3 is now the justification for the whole track

`ai.ranking_features` must be populated from the first run even though the model shipping is a
one-liner, because **features cannot be reconstructed later as they were at send time.** A month
not logged is a month of training data that does not exist, and that log is the only route back
to B3. "Build the table, not the model" was always the instruction; it is now the entire argument
for shipping B2 rather than waiting.

### Why this is a schedule win

S14 was the plan's hardest session — `xhigh`, gated on an unvalidated statistical model. It
becomes a ~200-line finder like the other four, ships in the same wave as dispatch instead of
blocking it, and its owner-facing claim shrinks to something checkable: *"Priya usually comes
every 4 weeks and it's been 6."* True, and not a prediction.

**The four fact-triggered finders were never gated on Phase 0** (D-038) and are untouched by any
of this.

---

## 8b. Track U — Owner UI

**This track was missing from the plan until 2026-08-08.** Doc [09 §3](09-data-contracts.md)
specifies eleven card kinds and [09 §10](09-data-contracts.md) specifies the rulebook field by
field, but no task built either, so M2 would have shipped as working endpoints and
`ai.proposals` rows **the owner had no screen to see.** A proposal nobody can look at cannot be
approved, which is the one thing the entire engine waits on.

### What already exists — less to build than it appears

`salon-erp-base/src/components/chat/` is real and working: `MessageRenderer.tsx` switches on
`part.type` over `text | card | audio | image`, and `CardMessage.tsx` renders
`{title, rows, actions}`. Every existing tool already returns that shape — `financial.py:63`
emits `ui_card: {title, rows}`.

**So the generic card path is built.** Doc 09's eleven "kinds" are mostly this one renderer
with different rows. Only three need genuinely new components, because they carry interaction
rather than presentation:

| Kind | Build? |
|---|---|
| `financial_summary`, `service_table`, `staff_breakdown`, `stylist_metrics`, `commission_table`, `customer_list`, `catalog_table` | **no** — already flow through `CardMessage` |
| `derivation` | **yes** — steps, assumptions, exclusions; owner disagreement surfaces in `groups[].excluded` |
| `comparison` | **yes** — two periods with deltas |
| `opportunity_list` | **yes** — per-row include/exclude toggles, the funnel, `needs_your_call` |
| `proposal_detail` | **yes** — plays, message previews, approve/reject |

| ID | Task | Session | Doc |
|---|---|---|---|
| **U1** | Extend `chat/types.ts` + `MessageRenderer` with the closed `kind` enum and a **graceful unknown-kind fallback** | **A6 / S6** | [09 §3](09-data-contracts.md) |
| **U2** | `cards/DerivationCard.tsx` + `ComparisonCard.tsx` | **A6 / S6** | [09 §3](09-data-contracts.md) |
| **U3** | `cards/OpportunityListCard.tsx` — funnel, per-row include/exclude, `needs_your_call` section, `used_assumed_cogs` warning | S8 | [09 §3](09-data-contracts.md) |
| **U4** | `pages/ai/OfferProposalPage.tsx` (route `/ai/offers`, **OWNER only**) — plays, previews, approve/reject with the fixed reason enum | S8 | [09 §7](09-data-contracts.md) |
| **U5** | `settings/OfferRulesScreen.tsx` — Tier 1 six fields + Tier 2 "Advanced" | S11 | [09 §10](09-data-contracts.md) |
| **U6** | `components/CapabilityInbox.tsx` — 2–3 cards, each with evidence + what it unlocks | S11 | [09 §10 Tier 3](09-data-contracts.md) |
| **U7** | `stage_blockers` strip on the proposal page → deep-link to `ServicesScreen` | S11 | [09 §10 Tier 4](09-data-contracts.md) |
| **U8** | Billing-screen **"Apply to this bill"** control | S13 (with E20) | [08 §11](08-opportunity-finder.md) |

**U1 and U2 are A6, not new work — and S6 is already running.** A6 in §6 reads
"`derivation` + `comparison` card renderers", which is exactly U1 + U2. Listing them twice
would have had S8 rebuild what S6 shipped, or worse, both sessions editing `MessageRenderer.tsx`
in parallel. **A6 owns them; S8 builds on top.** So S8's real scope is U3 + U4 only, and its
first act is to read what S6 left in `chat/`.

**U8 stays with E20, not with the UI sessions.** It is the walk-in attribution path, and
without it attribution only covers customers who book online — a minority of Indian salon
customers, and a biased sample that would skew every feedback edge toward the online segment.

Constraints for every U task, from `salon-erp-base/CLAUDE.md`: **vanilla CSS or CSS Modules, no
utility classes.** All `ai`-schema data comes from the orchestrator, **never PostgREST** — `ai`
is not an exposed schema, so there is no route to it by design.

**U1's fallback is load-bearing.** The PWA is a cached service-worker app, so old clients
receive new card kinds for some time after a deploy. An untested fallback is a white screen for
users mid-rollout.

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

| Milestone | Contains | Session | Owner-visible value |
|---|---|---|---|
| **M0** | G1–G3, F1–F3, F9 | S1, S2 ✅ | nothing yet — the floor everything stands on |
| **M2** | S1–S9, S11–S12, E1–E6, E16–E18, **U3–U4** | S4, S5, S8 | **birthday + callback proposals, approve/reject, on a screen.** The first real feature |
| **M4** | A1–A6 (**= U1, U2**) | S6 | the salary question, comparisons, derivations |
| **M1** | F4, F5, F6, F7, F8 | S9 | lapsed list correct; chat streams |
| **M3** | E7–E10, S10 | S10 | churned + festival |
| — | **U5–U7** | S11 | rulebook fillable; capability inbox |
| **M5** | E11–E15, E19–E22, **U8** | S12, S13 | LLM assignment, dispatch, attribution |
| **M6** | R1–R5 | S14 | regular due — after Phase 0 |
| — | D1–D4 | S15 | runs itself weekly, one branch |

**M2 requires U3–U4**, and inherits U1–U2 from M4's A6. Without them the proposal exists only as
a database row. That was the gap track U closes — see §8b.

M2 is the milestone that matters. It is a complete vertical slice — finder → eligibility →
draft → card → approve → dispatch — with **no unvalidated model anywhere in it.** Everything
after M2 adds a finder or a specialist to a structure that has already been proven end to
end.

---

## 11. Open questions

### KNOWN DEFECT — `ai_11`'s lifecycle recompute has no minimum-gap floor (found 2026-08-11)

`ai_11_cron.sql:182` classifies `AT_RISK` on `days_since / gap_days >= 2.0` with **no floor on
`gap_days`**. A customer with two visits one day apart gets `current_gap_days = 1.00` and
`interval_basis = 'SINGLE_GAP'`, so they read as `AT_RISK` **two days later** at a ratio of 12×.

**This is already producing wrong rows in production.** The recompute was run once by hand
(`computed_at` 2026-08-11 11:40 UTC): 51 rows, of which **7 are `AT_RISK` and all 7 are
spurious** — every one has `gap_days` of 1.00 or 3.00 off 2–4 visits. That is 14% of the table
wrong, and it is exactly the thin-data degeneracy Phase 0's `THIN` archetype exists to catch.

**Harmless today, load-bearing later.** Nothing reads `ai.customer_lifecycle` yet. But E5
eligibility filters on lifecycle state and E8 (churned) gates on it, so both would silently
mis-target. The plan already specifies the right guard in two other places — `service_floor_days`
per cadence class (L3) and the ≥30-observation support floor (L2) — neither of which reaches the
`CUSTOMER_MEDIAN` level with `gap_count = 1`.

**Fix shape:** a new `ai_12` (migrations are append-only — do NOT edit `ai_11`) that wraps
`gap_days` in a floor before the ratio test, and treats a single sub-floor gap as `NO_HISTORY`
rather than as a cadence. **Do not enable `pg_cron` before this lands** — the nightly job would
rewrite these rows wrong every night instead of once.

> **SCHEDULED 2026-08-25 as wave W0.4** ([EXECUTION_GUIDE §3](EXECUTION_GUIDE.md#3-wave-w0--the-four-blockers)).
> It is now **blocking**, not merely known: S5's E5 filters on `ai.customer_lifecycle` and S10's
> E8 gates on it, so 14% wrong rows become mis-targeted messages. Verified 2026-08-25 that
> nothing schedules the recompute — no `cron.` call appears in any tracked function body — so the
> bad rows were written once rather than nightly. That is the only reason this is still cheap.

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
1. ~~**Festival dates + MAJOR/MINOR ratings**~~ — **CLEARED 2026-08-08** (G4). 21 identities,
   37 cited instances, runway 2028-03-27, Diwali double-sourced, S10 generated. Four dates
   deliberately unseeded; **wedding muhurat season still needs a panchang source** —
   non-blocking (its absence is reported on every build and by the staleness guard), but it is
   the highest-revenue window in a salon's year, so it is worth sourcing before the next
   festival season.
2. ~~**Does Meta accept `/` in a dynamic URL suffix?**~~ — **ANSWERED 2026-08-08: yes, and the
   question is closed.** All five templates are **approved** with
   `https://booking.hivance.app/o/{{1}}`, and the same mechanism is already live in production
   for `/r/` (receipts) and `/m/` (manage booking). E20 is unblocked. Do not re-open this.
3. **Commission model per branch.** If `GROSS_PERCENTAGE`, cash and percentage discounts are
   forbidden outright and the live menu shrinks further. Blocks E12's real behaviour, not its
   code.
4. **`max_discount_pct = 20` and `min_margin_floor_pct = 55` are placeholders.** Confirm
   before the first real send.
6. **`catalog_items.cost_price` has no write path.** Verified: the column exists in the
   schema and has **zero references anywhere in `salon-erp-base/src`**. So every margin
   check runs on `assumed_service_margin_pct` and sets `used_assumed_cogs = TRUE`. Not
   blocking — the design handles it honestly (E12 records the flag, the proposal shows a
   warning) — but it is the largest live gap between the design and the code, and the
   `stage_blockers` path in [09 §10](09-data-contracts.md) is how it gets closed without
   building a COGS form.
5. ~~**Five new WhatsApp templates**~~ — **CLEARED 2026-08-08. All five are APPROVED by Meta**,
   each carrying `https://booking.hivance.app/o/{{1}}`. Cards are in
   `WHATSAPP_MESSAGE_DESIGN.md:912-1090`. Nothing on the critical path remains here.

7. **Cloud Scheduler API is not enabled** on `salonos-500214` — the *only* GCP gap. Everything
   else is provisioned and live: Cloud Run (`gemini-orchestrator-mipi5j6y6q-el.a.run.app`),
   three Cloud Build triggers on push to `main`, Vertex, Secret Manager, Artifact Registry, 16
   secrets. One command at D3: `gcloud services enable cloudscheduler.googleapis.com`.

8. **`AI_DATABASE_URL` is not yet in Secret Manager.** Must be a *distinct* connection string
   for the `ai_gateway` role. `DATABASE_URL` exists but is consumed by ADK's
   `DatabaseSessionService` — reusing it would run the gateway as that role and defeat G2's
   entire purpose.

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
