# Execution guide — how to run the build with Sonnet sessions

**Audience:** Shantanu, deciding what to launch next. And each Sonnet session, which is
handed one block from §4 verbatim.

This file owns **sequencing and session boundaries**. It owns no design decisions — those
live in [DECISIONS.md](DECISIONS.md) and docs 00–10. If this file and a design doc
disagree, **the design doc wins** and this file is stale.

---

## 1. What is being built, in one page

**Today:** a chat copilot. 2,252 lines. Eight read-only tools. It answers when spoken to
and never acts on its own.

**Target:** the same copilot, plus a background engine that proposes work — and one
specialist that does real derivations.

```
                        ┌─────────────────────────────────────┐
   owner types  ───────▶│  MASTER AGENT   (routing only)      │
                        │  never touches Postgres             │
                        └───┬──────────────┬──────────────┬───┘
        ┌───────────────────┘              │              └────────────────┐
        ▼                                  ▼                              ▼
  FAST PATH (7 FunctionTools)      sub_agent: ANALYST         sub_agent: OPPORTUNITY
  one lookup, one hop              derived / what-if /        FINDER   [OWNER ONLY]
  revenue · services · staff       comparison                 5 finders → 1 proposal
  stylists · commissions           typed query layer +
  customers · catalog              deterministic compute
        │                                  │                              │
        └──────────────────┬───────────────┴──────────────┬───────────────┘
                           ▼                              ▼
                   services/  (rules · compute · semantic · narration)
                           ▼
                   data/     (typed queries, one concept per module)
                           ▼
                   db/gateway.py   ── THE ONLY connection owner ──▶  Postgres
                                       claims injection, RLS intact
```

Three things make this shape non-negotiable:

1. **The master never computes and never queries.** It routes, narrates, renders. Every
   number reaching an owner was computed in SQL or Python. This is invariant I1 and the
   most important rule in the build.
2. **The engine is a pure library.** `opportunities/` imports no FastAPI and no ADK, so the
   identical code runs from a chat turn, from cron, and from a test (I9).
3. **Nothing sends without approval.** The engine's terminal state is a proposal row. The
   owner is the only thing that turns a proposal into a message.

### Is this "just the regular offer"?

No. Regular-due is **one of five** finders and is deliberately built **last** — it is the
hardest (statistical gap modelling) and the least urgent.

The reason to build the shared machinery first: five independent weekly jobs would each
target the same ~250 customers. Someone gets a birthday offer Monday, "we miss you"
Tuesday, a Diwali offer Wednesday. That cannot be fixed by making each job well-behaved —
the problem is *between* them. So: **five finders propose, one arbiter decides.** Build
contact limits, arbitration, holdback and attribution once; each finder is then ~200 lines.

### Scale of the work

| | Roughly |
|---|---|
| Genuinely new code | ~85% — the `ai` schema, the engine, the gateway, the analyst, the owner UI |
| Touching existing code | ~15% — 4 items: prompt-cache fix, `main.py` split, repoint one tool, billing button |

The orchestrator has **no direct Postgres access today** (it speaks PostgREST over HTTP).
The `ai` schema is deliberately unreachable that way. So `db/gateway.py` is new
infrastructure, not a refactor.

---

## 2. Track and task IDs — what they mean

They are **row labels in the tables of [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)**.
No external meaning, no convention. `F3` = "Foundation table, row 3."

| Letter | Track | Plain English | Where |
|---|---|---|---|
| **G** | Gates | prove a technique before building on it | plan §2 |
| **F** | Foundation | plumbing: DB gateway, tests, logging, prompt fix | plan §3 |
| **S** | Schema | the 12 `ai_NN_*.sql` migrations | plan §4 |
| **E** | Engine | the offer engine, E1–E22 | plan §5 |
| **A** | Analyst | the derivations specialist, A1–A6 | plan §6 |
| **P** | Phase 0 | offline proof the selection picks the right people | `SELECTION_VALIDATION.md` |
| **R** | Regular-due | the hardest finder, built last | plan §8 |
| **D** | Deploy | Cloud Run / Scheduler config | plan §9 |

---

## 3. Gate status — all three cleared

| Gate | Result | What it settled |
|---|---|---|
| **G1** claims injection | **PASS** 12/12 | A direct Postgres connection can present a user's identity so RLS still applies. Verified against **two real orgs**: org B's rows were invisible under org A's claims. |
| **G2** role grants | **PASS** 8/8 | Managed Supabase permits the `ai_gateway` role and the role switch. Also proved the role **fails closed** — 0 rows without claims. |
| **G3** `temp:` state | **PASS** with a mechanism change | Specialists must attach via `sub_agents` + `mode='single_turn'`. `AgentTool` silently strips identity. |

Run of record: PostgreSQL **17.6**, project `xtvobisolpgiinvqpcrv`, 20/20 checks.

**Two findings that must reach the code**, both measured rather than assumed:

- **G1 →** claims MUST nest `org_id`/`branch_id`/`role` under **`app_metadata`**. Top-level
  keys round-trip through `current_setting` and still yield `NULL` from every RLS helper —
  a silent, total failure that looks like "this salon has no customers."
- **G2 → D-052:** the grant must be `WITH SET TRUE, INHERIT FALSE`. `SET TRUE` because PG16
  splits membership into ADMIN/SET/INHERIT and `CREATE ROLE` gives its creator ADMIN only.
  `INHERIT FALSE` because it is what makes the gateway fail closed.

> **A gate failure is a claim about the platform. Verify the claim before acting on it.**
> G2's first run failed and looked like a Supabase restriction — it was a missing clause in
> the spike. Acting on it would have reshaped F1 for nothing.

---

## 4. The session plan

Each block below is **one fresh Sonnet session**. Copy the prompt verbatim.

**Why fresh sessions rather than one long one:** context spent re-deriving design is context
not spent on code, and a long session drifts as early reasoning scrolls out. The eleven
architecture docs *are* the handoff — that is what they were written for.

**The full run is 14 sessions.** S1–S3 are done; S4, S6, S7 are in flight. The table below is
the whole plan — read the wave column, not the numbers, when deciding what to launch.

| # | Session | Effort | Depends on | Wave | Delivers |
|---|---|---|---|---|---|
| ~~S1~~ | Foundation: gateway + tests | xhigh | — | ✅ done | `db/gateway.py`, guardrail tests |
| ~~S2~~ | Prompt cache + logging | high | — | ✅ done | F3, F9 |
| ~~S3~~ | WhatsApp template cards | high | — | ✅ done | 5 cards — **approved by Meta** |
| **S4** | The `ai` schema | **xhigh** | S1 | **A** (now) | S1–S9, S11, S12 migrations |
| **S6** | Analyst | **high** | S1 | **A** (now) | A1–A6 → **M4**. A6 **is** U1+U2 — the card renderers |
| **S7** | Phase 0 harness | **high** | — | **A** (now) | P0–P8 verdict, synthetic only |
| S5 | Engine core | **xhigh** | S4 | B | E1–E6, E16–E18 → **M2** |
| S8 | Proposal UI | **high** | S5, **S6** | C | U3, U4 — the owner can *see* a proposal |
| S9 | Foundation remainder | high | S4 | C | F4, F5, F6, F7, F8 |
| S10 | Churned + festival finders | **xhigh** | S5 | D | E7–E10 → **M3** |
| S11 | Rulebook + capability UI | high | S4 | D | `OfferRulesScreen`, `CapabilityInbox` |
| S12 | LLM assignment + validation | **xhigh** | S5, S11 | E | E11–E15 |
| S13 | Dispatch + attribution | **xhigh** | S12 | F | E19–E22 → **M5** |
| S14 | Regular-due | **xhigh** | S7, S12 | F | R1–R5 → **M6** |
| S15 | Deploy + Scheduler | high | S13 | G | D1–D4 |

Numbering keeps S4–S7 as already issued; S8+ are new. **There is no session for real-data
Phase 0** — see the note below.

**Effort:** xhigh/high only. Nothing here is mechanical enough for medium. The two places not
to economise are S4 (a wrong column in an append-only migration is permanent) and S13 (it is
the first session that can send a real message to a real customer).

### Phase 0's real-data half is cancelled, not deferred

Measured 2026-08-08 against the live database: **23 customers, 71 COMPLETED invoices, 6 weeks
of history** across 10 branches. The best branch has 16 customers and 58 invoices. Phase 0's
real-data arm needs ≥40 repeat customers and ≥6 months **per branch** — roughly 20× short, and
every branch is Stage 0 (`STAGE_0_MANUAL_ONLY`) by the engine's own maturity rules.

So there is nothing to sanitise and no dump to produce. **S7's synthetic archetypes are the
whole of Phase 0.** Precisely one task is struck — **P11**, `backtest.py` against real branches
— along with P1's data-handling STOP GATE. P9, P10, P12, P13 and P14 are synthetic or
analytical and run unchanged. This removes a session and a risk, and it is evidence *for* the
Stage 0 gate rather than against it: the engine correctly refuses to run on this much data.

**P13's blind panel matters more now.** With no real calibration to lean on, an owner marking
30 selected against 30 rejected customers is the strongest external check available.

What that costs, stated plainly: **donation rate and calibration cannot be measured yet.**
Synthetic data validates non-degeneracy and robustness only — recovering your own generator's
parameters proves nothing about real customers. So S14 (regular-due) ships on synthetic
evidence plus the live holdback, and the holdback becomes the *only* real evidence. That is
already the design (D15, holdback from send one), but it now carries more weight than planned.
Revisit when any single branch reaches ~6 months and ~40 repeat customers.

---

### Session S1 — Foundation: the gateway and the guardrails · **xhigh**

The most security-sensitive session in the build. Everything else reads through this code.

```
Read, in this order, completely:
  docs/architecture/00-principles.md
  docs/architecture/02-identity-and-data-access.md
  docs/architecture/10-file-layout.md
  docs/architecture/DECISIONS.md  (D-052 especially)
  docs/architecture/IMPLEMENTATION_PLAN.md  §2 (gates) and §3 (track F)

You are implementing track F rows F1 and F2. Follow §0 of
plans/workflow/regular_offer_planning/plan.md: no independent architectural
decisions; every threshold is fixed; if something is unspecified, STOP and ask
rather than choosing a default; never guess a contract you can read.

All three gates have PASSED. The spike that proved it is
gemini-orchestrator/tests/spikes/g1_g2_claims_injection.py — read it before
writing the gateway. It is the executable specification of how claims
injection must work. Two findings from it are load-bearing:

1. Claims MUST nest org_id / branch_id / role under "app_metadata". The RLS
   helpers read auth.jwt() -> 'app_metadata', NOT
   current_setting('request.jwt.claims'). Top-level keys round-trip and still
   yield NULL from every helper — a silent, total RLS failure presenting as
   "no rows".
2. Per D-052, the role grant needs WITH SET TRUE, INHERIT FALSE. That belongs
   in the S1 migration, not in this session, but the gateway must not assume
   ambient privileges — it holds authority only inside an explicit switch.

F1 — app/db/{gateway.py, context.py, errors.py}:
  - The ONLY module in the codebase that owns a Postgres connection.
  - SET LOCAL only, never bare SET. A bare SET leaks identity to the next
    request on a pooled connection.
  - Claims via set_config('request.jwt.claims', $1, true) — PARAMETERISED.
    Never string-interpolated: the claims contain a user-controlled subject.
  - The role name is a fixed literal in source. NEVER interpolated from a claim.
  - statement_cache_size=0 (Supabase transaction-mode pooler).
  - Pinned search_path.
  - Three access modes per doc 02: A user-bound, B service, C anonymous token.
  - Mode B derives tenant from server-side enumeration ONLY, never from request
    input.

F2 — tests/test_architecture.py + tests/test_gateway_isolation.py, per doc 10 §6:
  - The pool-reuse leak test: two sequential requests as different tenants on
    the SAME pooled connection; assert the second cannot see the first's rows.
  - assert_no_regex("app/db/", r"\bSET\s+(?!LOCAL\b)").
  - The AgentTool( ban — assert it appears nowhere under agents/ or tools/.
    Load-bearing because the G3 failure is SILENT: identity reads as None and
    surfaces later as a PermissionError in a different file.
  - The layering assertions, walking the AST for imports.
  - assert SUPABASE_SERVICE_KEY / service_role appear nowhere in app/.

Credentials are in .env at the repo root: CONNECTION_STRING, ORG1, ORG2.
That file is gitignored — never echo a secret into a file, a commit, or output.
Map it to AI_DATABASE_URL as the plan specifies.

One commit per task ID, ID in the message. Do not batch F1 and F2.
Report honestly: if a test fails, paste the output.
```

---

### Session S2 — Prompt cache + structured logging · **high**

Independent of everything. **This one saves money on traffic you already serve.**

```
Read: docs/architecture/05-master-agent.md §3, 04-failure-and-observability.md,
10-file-layout.md, IMPLEMENTATION_PLAN.md §3.

Implement track F rows F3 and F9. Follow §0 rules (no independent
architectural decisions; STOP rather than default).

F3 — the prompt-cache bug. app/agent.py:129-163 (_dynamic_instruction) returns
f"{SYSTEM_PROMPT}\n\n...{remembered}\n". Per-user memory is concatenated INTO
the system instruction, so the cached prefix varies per user AND per turn.
Gemini's implicit caching keys on a stable prefix and cached input bills at
roughly 1/10, so the ~90% discount BUILD_EXPLANATION.md §5 claims is not being
earned today.

  - Create app/agents/master/prompts.py; move SYSTEM_PROMPT there as a
    module-level constant. It is already a constant at agent.py:56-126 — this
    is a move, not a rewrite. Do not reword the prompt.
  - Block 1 STABLE (the constant) → Block 2 SEMI (per-user memory, clearly
    delimited, AFTER block 1) → Block 3 VOLATILE (the turn).
  - Never put a timestamp, request_id, session_id or period_key above Block 3.
  - Test: build the instruction for two users with DIFFERENT memory and assert
    the Block 1 prefix is BYTE-IDENTICAL. Also assert no f-string produces
    SYSTEM_PROMPT (doc 10 §6 test_system_prompt_is_constant).
  - Log cached_content_token_count so the fix is observable.

F9 — the eight structured events from doc 04: route_decision, tool_call,
llm_call, finder_complete, validation_reject, proposal_created, owner_decision,
no_action.
  Two cannot be retrofitted later and are the reason this ships before the
  engine: route_decision (misrouting is invisible — the owner just gets a worse
  answer, so without it misroute rate is unmeasurable) and validation_reject
  (which filter killed which candidate — the only way to debug a funnel whose
  correct output is usually "nothing").

Do NOT touch app/tools/* or the bridge. One commit per task ID.
```

---

### Session S3 — the five WhatsApp template cards · **high**

Pure authoring, no code. Unblocks a queue that runs on Meta's clock, not ours.

```
Read WHATSAPP_MESSAGE_DESIGN.md §14 IN FULL, especially T9
(hivance_salon_offer_v1) at line ~852, and utils/messageFormat.js in
services/whatsapp-bridge.

Write five NEW template submission cards into §14, in T9's EXACT format
(Template Name / Category / Language / Header Type / Body / Footer / Buttons /
Sample Variable Values). They must be directly pasteable into the YCloud
console by a human with no interpretation.

  hivance_birthday_treat_v1     header "Happy birthday!"
  hivance_we_miss_you_v1        header "We miss you"
  hivance_personal_checkin_v1   header "A note for you"
  hivance_festive_slots_v1      header "Festive bookings open"
  hivance_quiet_hours_v1        header "Quiet-hours offer"

Intended variables are in plans/workflow/regular_offer_planning/plan.md §5.8.
Hard constraints, all verifiable in the files above:
  - Category MARKETING, language en_IN, footer carries the opt-out, plus a
    "Stop" quick-reply button.
  - No variable at the absolute start or end of the body (Meta rejects it).
  - Positional {{n}} only. A variable may NEVER be empty.
  - sanitizeTemplateVariables() truncates at 100 chars — design within it.
  - Templates have NO conditionals: any variation must be PRE-COMPOSED into a
    variable (the billLine() trick). festive_slots {{4}} is either the offer
    line or "Book early to get your preferred time." — that is how one
    template covers before/during/after a festival.
  - Button URL: bake in https://booking.hivance.app/o/{{1}} — free at
    submission, expensive to retrofit across five approved templates.
  - Complete sample values for every variable, or Meta review stalls.

One template per emotional register, NOT per offer type — offer detail lives in
a variable. That is why five covers twenty-four offer primitives.

personal_checkin is signed by a stylist: at final-call stage a message reading
like marketing is what loses the customer.

ALSO REPORT, do not guess: whether Meta accepts "/" inside a dynamic URL
suffix. T1 uses "m/" as a base path, which suggests the slash must live in the
approved base URL rather than the passed suffix. State what the evidence in
these files shows and what remains to be confirmed in the console.

Do not submit anything. Write the cards; the owner submits.
```

---

### Session S4 — the `ai` schema · **xhigh**

The highest-stakes session. **Migrations are append-only** — a wrong column is permanent.

```
Read: 02-identity-and-data-access.md, 09-data-contracts.md §9 and §10 IN FULL
(the offer catalog and the rulebook — every column of S2 is specified there),
03-state-management.md §7, opportunities/04-festival.md §2.5 (the three
sensitivity gates, which S7 implements), DECISIONS.md IN FULL — especially
D-053, D-054, D-055 — IMPLEMENTATION_PLAN.md §4, and
salon-erp-base/docs/migrations/002d_rls_hardening.sql (the house style you match).

Implement track S rows S1–S9, S11, S12 in salon-erp-base/docs/migrations/ai/.

S10 IS NO LONGER SKIPPED AND IS NO LONGER HAND-WRITTEN. G4 cleared 2026-08-08:
37 cited festival instances across 2026–2028 now live in docs/data/*.csv, and
ai_10_seed_festivals.sql is a GENERATED FILE. Do not write it by hand and do not
edit it. Run:

    node scripts/build_festival_seed.mjs

Then read the generated SQL and make S7's tables match its INSERT column lists
exactly — ai.festivals(festival_code, display_name, festival_group_code,
region_scope, sensitivity_class, default_importance_mens/_womens/_unisex,
service_categories, lead_days, is_range) and
ai.festival_calendar(festival_code, festival_date, end_date, source_url,
source_note) with PRIMARY KEY (festival_code, festival_date) and source_url
NOT NULL. If they disagree the seed will not apply — that is the intended place
to find out. Four dates across three codes (Dhanteras ×2, Navratri start 2026,
Anant Chaturdashi 2027) are DELIBERATELY unseeded because no citable source was
reachable; do not add them, the build script rejects an uncited row. Dhanteras
and Navratri start have no identity row in festivals.csv either — that is also
deliberate, so do not add one hoping to fill the date in later.

The generated file also creates ai.state_code(TEXT). Do not move it into S7 —
it belongs with the data whose region codes it resolves. Reason:
salon_profiles.state is FREE TEXT (ProfileTab.tsx:226, a 100-char box with the
placeholder "Maharashtra"), so region_scope of ARRAY['MH'] would otherwise match
no real row. Unrecognised or NULL state returns NULL and fails the region test.

Follow §0 rules absolutely. Every table, column, enum and threshold is already
specified across these docs — including sensitivity_class, brand_posture and
tier_viability, which are in 09 §9/§10 and 04-festival §2.5. Do NOT stop and ask
for those three. If something genuinely is missing, STOP AND ASK — do not choose
a default. Migrations are append-only: a wrong column here is permanent.

Non-negotiables:
  - Every file idempotent: IF NOT EXISTS, CREATE OR REPLACE, DROP POLICY IF
    EXISTS before CREATE POLICY. Apply twice to a fresh DB; the second run must
    be a no-op.
  - Each file opens with a "why" comment block in 002d's house style.
  - RLS ENABLED on every ai table — NOT automatic for SQL-created tables.
  - NEVER GRANT ... ON ALL TABLES. Enumerate every grant. A blanket grant
    silently includes every table added later, which is exactly when nobody is
    looking.
  - S1 MUST include: GRANT ai_gateway TO <connecting_role> WITH SET TRUE,
    INHERIT FALSE  (D-052, verified on PG 17.6). SET TRUE makes the switch
    legal; INHERIT FALSE is what makes the gateway fail closed. Omitting
    either produces a runtime failure that reads like a platform limitation.
  - ai is NOT added to Supabase Exposed schemas. S12 asserts that.
  - Every SECURITY DEFINER function pins search_path = public, pg_temp, is
    REVOKEd from PUBLIC, then granted narrowly.
  - S2 includes salon_rulebook.audience_scope TEXT NOT NULL DEFAULT
    'BRANCH_ONLY' CHECK (audience_scope IN ('BRANCH_ONLY','ORG_WIDE')) —
    D-050, doc 09 §8.
  - ai.claim_runs increments attempts at CLAIM time, not failure time: a
    SIGKILLed Cloud Run instance never runs failure code, so failure-time
    increments let a crash-looping run retry forever.
  - The claim transaction commits immediately. Never hold it open across LLM
    latency.
  - S11 is PURE SQL only — pg_net is NOT installed, so Postgres cannot make
    HTTP calls and pg_cron must never trigger the pipeline.

Verify each migration against the live database before reporting it applied.
Credentials: CONNECTION_STRING in .env (gitignored — never echo a secret).

One commit per migration. Report the actual psql/asyncpg output.
```

---

### Session S5 — engine core, milestone M2 · **xhigh**

The first thing an owner actually sees.

```
Read: 08-opportunity-finder.md, opportunities/README.md,
opportunities/01-birthday.md, opportunities/02-final-callback.md,
09-data-contracts.md, 00-principles.md, IMPLEMENTATION_PLAN.md §5.

Implement E1–E6 and E16–E18 — milestone M2. Do NOT implement E7–E15 or
E19–E22. Follow §0 rules.

M2 is a complete vertical slice: finder → eligibility → draft → card → approve
→ reject, with NO LLM anywhere in the selection path. Birthday and final
callback are chosen because they cannot be wrong about their trigger.

Non-negotiables:
  - opportunities/ is a PURE LIBRARY. It imports no fastapi, no google.adk, no
    app.api, no app.tools. Invariant I9: the identical code must run from a
    chat turn, from cron, and from a test. test_architecture.py asserts this.
  - No finder imports another finder. Adding a finder must not change existing
    ones.
  - Every stage writes an ai.run_steps row. Every NO_ACTION carries a
    machine-readable reason code from doc 09 §6. A SILENT NO-OP IS A BUG —
    most weeks the correct output is "nothing", and it must be distinguishable
    from a crash.
  - E16 writes ai.proposals ONLY. Never public.active_campaigns — D-047:
    get_public_offers makes such a row customer-visible immediately, so
    drafting there would leak an unapproved offer to customers.
  - E17: OWNER gate in the tool body, explicit role == 'OWNER'. Do NOT rely on
    RLS: RLS returning zero rows is not the same as a clear 403, and the
    difference is what the owner sees. The finder attaches via
    sub_agents=[...] with mode='single_turn' — NEVER AgentTool (G3/D-051).
  - Every tool returns the doc 09 §1 envelope on BOTH success and failure. A
    tool never raises (I7).
  - E5 eligibility: the audience_scope filter runs FIRST (D-050) — it removes
    roughly half the candidates before anything expensive. Order is a cost
    decision. app/data/audience.py is already written and tested; use it.
  - Suppressions are never silent drops: every exclusion carries a reason code
    so the funnel can tell the owner why 12 people vanished.

Unit-test every eligibility filter and every preflight gate branch
independently, including holdback determinism (same customer_id + period_key →
same assignment).

One commit per task ID.
```

---

### Session S6 — the analyst · **high**

Independent of S and E. Interleave freely.

```
Read: 07-analyst-agent.md, 09-data-contracts.md, 05-master-agent.md,
10-file-layout.md, IMPLEMENTATION_PLAN.md §6.

Implement A1–A6 IN ORDER. A2 BEFORE A3 — build the arithmetic, then let a model
plan against it. The reverse produces a planner emitting rule kinds nothing
implements. Follow §0 rules.

Non-negotiables:
  - The model NEVER does arithmetic (invariant I1, and §0 rule 3 — the most
    important rule in the build). It chooses among validated options and writes
    prose. It may never emit a number that reaches an owner unvalidated.
  - A1: a TYPED query spec compiled to parameterised SQL. Per-entity filter
    allowlist. The COMPLETED invoice filter is applied BY THE COMPILER, not by
    the caller and not by the model — every revenue and visit query depends on
    it, so it cannot be something a caller can forget.
  - A2: a CLOSED operation set. Decimal only, never float — this is money.
    Every result returns {value, inputs, formula} so the derivation card can
    show its work.
  - A4: the narration linter REJECTS any digit not present in the payload. This
    is the hallucinated-number guard. On failure, fall back to a deterministic
    renderer rather than shipping unverified prose.
  - A5: attach via sub_agents=[...] with mode='single_turn' — NEVER AgentTool
    (G3/D-051; the failure is silent). analyst_tool.py holds the gate and the
    envelope, not a wrapper.
  - services/ must be unit-testable with NO LLM and NO HTTP. If it isn't, it's
    in the wrong layer — that single test catches most misplacement.
  - A6 is FRONTEND work in salon-erp-base, and it is tasks U1+U2 of track U
    (IMPLEMENTATION_PLAN.md §8b) — you own them, no other session builds them.
    Do NOT create a new card system. src/components/chat/MessageRenderer.tsx
    already switches on part.type over text|card|audio|image, and
    CardMessage.tsx already renders {title, rows, actions}; every existing tool
    emits that shape. Extend that path with the closed `kind` enum from doc 09
    §3 plus DerivationCard.tsx and ComparisonCard.tsx. The other nine kinds keep
    flowing through CardMessage unchanged.
  - A6: an unknown card kind must render a graceful fallback, never crash. The
    PWA is a cached service-worker app, so old clients receive new kinds for
    some time after deploy. Test the fallback — untested, it is a white screen
    for every user mid-rollout.
  - salon-erp-base/CLAUDE.md governs the frontend: VANILLA CSS or CSS Modules,
    NO utility classes. Read it before writing a component.
  - This session's commits AUTO-DEPLOY to hub.hivance.app on push to main. A5
    wires the analyst into master routing, which changes what a live user sees,
    so gate it behind AI_ANALYST_ENABLED defaulting to FALSE. The card renderer
    changes are additive and safe; the routing change is not.

app/data/ and app/db/ come from session S1 — read them, don't duplicate them.
One commit per task ID.
```

---

### Session S7 — Phase 0 harness · **high**

The kill-risk check. Docker 28.3.2 is installed, so the synthetic half needs nothing.

```
Read plans/workflow/regular_offer_planning/SELECTION_VALIDATION.md IN FULL. It
is the authoritative spec and OWNS tasks P0–P14. Also read
IMPLEMENTATION_PLAN.md §7 and opportunities/05-regular-due.md.

Implement P0 through P14 in scripts/offer_lab/ — deliberately OUTSIDE
gemini-orchestrator and salon-erp-base so nothing can accidentally ship.
P0-P8 in SELECTION_VALIDATION.md, not IMPLEMENTATION_PLAN's shorter P1-P8
list; where the two number differently, SELECTION_VALIDATION wins.

PHASE 0 IS SYNTHETIC-ONLY. Decided 2026-08-08 against the live database: 23
customers, 71 COMPLETED invoices, 6 weeks of history, best branch 16 customers.
The real-data arm needs >=6 months and >=40 repeat customers PER BRANCH, so it
is roughly 20x short and every branch is STAGE_0_MANUAL_ONLY. Therefore:

  - Do NOT ask for a production dump. There is nothing to sanitise.
  - SKIP P1 (scratch env for real data) and P11 (backtest on real branches).
  - Do NOT write load_real.py.
  - P2, P3, P9, P10, P12, P13, P14 all run unchanged on synthetic archetypes.

Docker 28.3.2 is installed, so the local Postgres for synthetic cohorts needs
nothing from the owner.

State this limit prominently in the P14 verdict: gap-bias CALIBRATION and
DONATION RATE are NOT MEASURABLE from synthetic data. Recovering your own
generator's parameters is circular. Report them as "not provable offline",
never as a pass. Fabricated precision destroys owner trust faster than
admitting you do not know yet.

Purpose: decide whether the customer selection picks the right people BEFORE a
schema, an LLM, templates or a UI depend on it.

Two framing rules that must survive into the report:
  - Real data validates calibration and donation rate. Synthetic data
    validates non-degeneracy and robustness ONLY — recovering your own
    generator's parameters is circular and proves nothing.
  - Report PER BRANCH and PER ARCHETYPE, never pooled. Pooling hides exactly
    the heterogeneity failure being tested for.

Gap bias (±10%) is the load-bearing criterion. If it fails, every lifecycle
state, every annual_gain and every NET is computed off a wrong clock, and
nothing downstream is worth building. Say so plainly if it fails.

Reuse the L2–L5 formulas verbatim so promoting this into app/opportunities/
later is a MOVE, not a rewrite (track R1).

Write the P14 verdict to scripts/offer_lab/out/verdict.md and COMMIT it.
scripts/offer_lab/.gitignore excludes out/* except that one file, deliberately:
every other artefact is regenerable noise, but the verdict is the go/no-go that
gates session S14, and S14 is instructed to read it before writing a line.

No LLM, no ADK, no network. STOP at P6, P7, P8, P13 and P14 and report.
P1's STOP GATE is moot — there is no real data to handle.
```

---

### Session S8 — the proposal screen · **high**

Wave C. Needs S5 (a real proposal to render) **and** S6 (the card renderers it extends).

```
Read: 09-data-contracts.md §3 and §7, IMPLEMENTATION_PLAN.md §8b,
08-opportunity-finder.md §9, salon-erp-base/CLAUDE.md.

Implement U3 and U4 ONLY. U1 and U2 were built by session S6 as task A6 — READ
THEM FIRST and build on them. Do not rebuild the card system, do not refactor
MessageRenderer.tsx beyond adding your two kinds.

U3: cards/OpportunityListCard.tsx
U4: pages/ai/OfferProposalPage.tsx at route /ai/offers

Non-negotiables:
  - OWNER only. Guard the route, and expect the API to 403 as well. Two layers,
    because a hidden route is not access control.
  - All ai-schema data comes from the orchestrator. NEVER PostgREST — `ai` is
    not an exposed schema, so no URL reaches it. If you find yourself importing
    the supabase client for proposal data, you are in the wrong layer.
  - VANILLA CSS or CSS Modules. No utility classes. CLAUDE.md is normative.
  - The funnel is the feature. When 40 candidates become 12 targets, the owner
    must see where the other 28 went, by reason code. A screen that shows only
    the survivors is the screen that loses their trust the first time it is
    wrong.
  - Wherever used_assumed_cogs is TRUE, show a visible warning. That flag means
    the margin was computed from an assumption, not from a cost price, and the
    owner is the only one who can tell whether the assumption holds.
  - The "needs your call" habituation section is NEVER auto-included in a send.
    It is a call list. Render it as one.
  - Reject uses the FIXED reason enum from doc 09. Not a free-text box — the
    enum is what drives the rulebook feedback edge, and free text drives
    nothing.
  - An unknown card kind renders the S6 fallback. Do not throw.

This session auto-deploys to hub.hivance.app. Put the route behind the same
OWNER check the API uses, and keep it out of the nav until D4.

One commit per task ID.
```

---

### Session S9 — foundation remainder, milestone M1 · **high**

Wave C. **The one session that restructures `main.py`** — nothing else may run against it.

```
Read: 06-fast-path-tools.md, 10-file-layout.md §7, 09-data-contracts.md §4 and
§8, 04-failure-and-observability.md, IMPLEMENTATION_PLAN.md §4.

Implement F4, F5, F6, F7, F8 — milestone M1. Follow §0 rules.

Non-negotiables:
  - F4: derive recency from invoices, NOT from customers.last_visit_date. That
    column is a cache written only by upsert_walkin_customer; it is display-only
    and filtering on it silently omits customers. Parity-test the median-gap
    logic against get_recall_context — the AI and the recall UI must not show
    two different numbers for one customer in front of the owner.
    app/data/audience.py is ALREADY WRITTEN (D-050). It needs unit tests for its
    four filter_to_branch branches, not a rewrite.
  - F5: add the OWNER/MANAGER check to get_customer_insights, and label the
    branch in the card. Do NOT apply D-050's audience filter here — audience
    scope governs who gets MESSAGED, not what an owner may SEE. An owner is
    entitled to their whole org on a read.
  - F6: adopt the @tool envelope in NEW tools only. Do not retrofit the working
    ones — churn without benefit.
  - F7 is MECHANICAL. Split main.py into api/routes_*.py + deps.py. Assert every
    existing endpoint's path, method and response are unchanged. This task is
    why no other session may run beside you: everything adds routes to this
    file.
  - F8: `progress` frames are emitted by the working layer, never by the model.
    A model narrating its own progress is a model that can lie about it.

One commit per task ID. Report after F7 before starting F8.
```

---

### Session S10 — churned + festival finders, milestone M3 · **xhigh**

Wave D. The festival seed is already generated and verified — apply it, don't author it.

```
Read: opportunities/03-churned.md, opportunities/04-festival.md IN FULL,
opportunities/README.md §4, 08-opportunity-finder.md, IMPLEMENTATION_PLAN.md §5
and §7 (G4).

Implement E7, E8, E9, E10 and migration S10 — milestone M3. Follow §0 rules.

Non-negotiables:
  - ai_10_seed_festivals.sql is a GENERATED ARTEFACT. Never hand-edit it. It
    comes from `node scripts/build_festival_seed.mjs` over docs/data/*.csv, and
    it already exists: 21 identities, 37 cited instances, runway 2028-03-27.
    Your job is to apply it and make ai_07_festivals.sql's table definitions
    match its INSERT column lists. A mismatch surfaces as the seed failing to
    apply, which is the correct place to find out.
  - THE THREE GATES ARE ORDERED AND INDEPENDENT. Gate A is scope
    (region_scope x ai.state_code(state)), Gate B is the sensitivity register,
    Gate C is behavioural evidence. Gate A runs FIRST and drops a festival
    outright — a Bengaluru branch never evaluates KARWA_CHAUTH at all. Scope and
    sensitivity are SEPARATE AXES: a festival can be IDENTITY_BOUND and
    nationwide, or SECULAR and state-scoped.
  - THERE IS NO RELIGION COLUMN. Anywhere. sensitivity_class is about how a
    message could land, not about who celebrates what. If you find yourself
    wanting to store a religion, re-read D-053.
  - copy_variant resolves to 'GREETING' or 'CAPACITY' IN SQL, not by the model.
  - E9 is a PURE function, tested standalone. The overlap rule (offer_window vs
    festival_window vs earlybird_window) is arithmetic on dates and must be
    unit-tested at every boundary, including the empty intersection.
  - The staleness guard lives INSIDE the gate, not only in the cron alarm. A
    stale calendar FAILS OPEN: with no future festival rows every gate passes
    and the engine discounts straight through Diwali. Set
    FESTIVAL_CALENDAR_STALE in context_flags when max festival date <
    CURRENT_DATE + 60, and surface it on the proposal.
  - The festival gate FLAGS, it never halts. The owner decides per instance.
  - MUHURAT_SEASON exists with zero instances by design (no panchang source
    yet). It must degrade to "no festival" cleanly, not to an error.
  - No finder imports another finder.

You may NOT run alongside S9 — it is splitting main.py.
One commit per task ID.
```

---

### Session S11 — rulebook + capability inbox · **high**

Wave D. This is what actually fills the values S12 reads.

```
Read: 09-data-contracts.md §10 IN FULL, IMPLEMENTATION_PLAN.md §8b,
salon-erp-base/CLAUDE.md.

Implement U5, U6, U7.

Non-negotiables:
  - Doc 09 §10's four tiers are a UX decision, not a suggestion. Tier 1 is six
    fields on one screen. Everything else is behind "Advanced". A 20-field
    settings form does not get filled, and an unfilled rulebook means
    RULEBOOK_INCOMPLETE and an engine that never runs.
  - min_margin_floor_pct and the contact caps are NOT owner-editable and NOT on
    this screen. They are platform floors. If an owner could lower the contact
    cap, one salon could degrade WhatsApp delivery for every other tenant on the
    shared number.
  - U6 is an INBOX, not a form: two or three cards at a time, each showing its
    EVIDENCE and what it UNLOCKS. "We see no product sales in 90 days — do you
    sell retail?" plus "unlocks gift-with-purchase, which protects margin better
    than discounts." Evidence makes a wrong guess obviously wrong; the unlock
    line is why anyone answers at all.
  - OWNER_CONFIRMED beats OBSERVED beats INFERRED. A later contradiction FLAGS,
    it never overwrites an owner's answer.
  - U7's stage_blockers strip deep-links to ServicesScreen. That link is how the
    cost-price column gets filled without anyone opening a spreadsheet.
  - VANILLA CSS. OWNER only.

If S8 is still open and also touching App.tsx, let S8 add both routes and only
fill your screens. One commit per task ID.
```

---

### Session S12 — LLM assignment and validation · **xhigh**

Wave E. The first session where a model's output can cost money.

```
Read: 08-opportunity-finder.md §6, §7 and §8, 00-principles.md,
09-data-contracts.md §9, IMPLEMENTATION_PLAN.md §5.

Implement E11, E12, E13, E14, E15. Follow §0 rules.

BLOCKING INPUT — do not invent these. Ask the owner and STOP until answered:
max_discount_pct, min_margin_floor_pct, and the per-branch commission model.
If commission is GROSS_PERCENTAGE, cash and percentage discounts are FORBIDDEN
outright: the stylist's cut is computed on the gross bill, so it does not shrink
when the price does and the salon eats the entire discount.

Non-negotiables:
  - THE MENU IS PRE-FILTERED IN SQL BEFORE THE CALL. The model chooses from a
    validated list; it never names an offer. Both capability axes apply —
    requires_salon_capabilities AND requires_customer_traits.
  - THE MARGIN FLOOR IS A HARD VETO, NEVER A WEIGHT. If it sits inside the score
    a high-uplift customer can carry a margin-destroying discount to a positive
    total. Below the floor, the candidate is dead.
  - NO LLM RETRY LOOP. E12 walks the ranked candidates top-down and the first
    one passing EVERY filter wins. None pass, that customer is dropped with a
    reason. All dropped is NO_ACTION / NO_VALID_PLAY, and that is a SUCCESS.
  - The model must be told explicitly that proposing nothing is acceptable. Left
    unsaid, it will always invent something.
  - E15's linter REJECTS any digit not present in the validated play facts. On
    failure, fall back to a deterministic f-string. This is the
    hallucinated-number guard and it is the last thing between a model and a
    customer's phone.
  - A play that cannot be expressed in an APPROVED template is invalid. NEVER
    generate a template. The five approved cards are the whole vocabulary.
  - E13 runs AFTER ranking, not inside it: mechanism variety, depth
    non-escalation, day jitter, holdback. Holdback must be deterministic —
    hash(customer_id || period_key), same input same assignment, forever.
  - Prompt block order IS the cost model. Block 1 stable (a module-level
    constant, never an f-string), block 2 semi-stable, block 3 volatile. No
    timestamp, run_id or period_key above block 3. app/agent.py:129-163 has
    exactly this bug today — do not copy it, do not fix it, out of scope.
  - AI_OPPORTUNITIES_ENABLED stays FALSE.

One commit per task ID. Report before E15.
```

---

### Session S13 — dispatch and attribution, milestone M5 · **xhigh**

Wave F. **The first session that can send a real message to a real customer.** Slowest, most careful.

```
Read: 08-opportunity-finder.md §10 and §11, 09-data-contracts.md §7,
WHATSAPP_MESSAGE_DESIGN.md, IMPLEMENTATION_PLAN.md §5 and §8b.

Implement E19, E20, E21, E22 and U8 — milestone M5. Follow §0 rules.

Non-negotiables:
  - THE BRIDGE REJECTS SERVICE_KEY WITH 403. Dispatch happens inside the
    owner's approve request, using THEIR JWT. A background worker cannot send.
    This is not a limitation to work around; it is the control.
  - branchId comes from req.user.branchId. NEVER from a body. A client-supplied
    branchId would let one salon message another salon's customers.
  - Re-run the FULL E12 validation on approval. The owner may lower a discount,
    never raise one above the cap. Re-check the margin floor. Re-check the
    wallet — it may have been spent since the proposal was drafted; offer a
    reduced list, 402 if zero.
  - Status-guarded UPDATE ... WHERE status='AWAITING_APPROVAL'. The second
    concurrent approver is a no-op returning 409, not a second send.
  - The wallet is debited BEFORE the bridge returns 200. Every later failure
    owes a refund. Write per-target send_status; DISPATCH_FAILED only when zero
    sent.
  - E20's /o/{token} mirrors resolve_receipt_token exactly: SECURITY DEFINER,
    GRANT EXECUTE TO anon, generator REVOKEd from PUBLIC. Customers are not
    Supabase users — THE TOKEN IS THE AUTHORISATION. first_opened_at is set
    once; a second GET does not overwrite it.
  - U8 — the billing screen's "Apply to this bill" — IS NOT OPTIONAL. Most
    Indian salon customers will not book online. Booking-only attribution
    discards the majority case and biases every feedback edge toward the
    online-booking subset. "Not using it" is a real signal and must be
    recordable.
  - Every send writes ai.contact_ledger. Manual sends too (was_manual=TRUE) —
    if they don't, the ledger lies and every background decision built on it is
    wrong.
  - E22 takes NO tenant in the body. The scan endpoint enumerates branches
    server-side under OIDC. Chunk it: Cloud Scheduler's attemptDeadline maxes
    at 30 minutes.
  - AI_OPPORTUNITIES_ENABLED stays FALSE. Nothing sends until D4.

One commit per task ID. STOP and report after E19 before touching dispatch.
```

---

### Session S14 — regular-due, milestone M6 · **xhigh**

Wave F. Gated on S7's verdict — read it before writing anything.

```
Read: opportunities/05-regular-due.md IN FULL,
plans/workflow/regular_offer_planning/SELECTION_VALIDATION.md, and the Phase 0
verdict at scripts/offer_lab/out/verdict.md (written by session S7). If that
file does not exist, STOP — this session is gated on it and there is nothing to
promote without it.

Implement R1–R5 — milestone M6. Follow §0 rules.

R1 IS A MOVE, NOT A REWRITE. scripts/offer_lab/pipeline.py becomes
finders/regular_due/{shrinkage,uplift,incrementality,ranker}.py. If you find
yourself redesigning a formula, stop: the formula was what Phase 0 validated,
and changing it discards the only evidence there is.

Non-negotiables:
  - PHASE 0 WAS SYNTHETIC-ONLY. Gap-bias calibration and donation rate are NOT
    MEASURED. They are not passes, they are unknowns. Say so wherever this
    finder reports confidence, and do not present a synthetic number as
    evidence about real customers.
  - R5 (hysteresis) ships ONLY IF Phase 0 stability came in below 0.30. If it
    did not, do not build it.
  - R3 populates ai.ranking_features from the first run. Features CANNOT be
    reconstructed later as they were at send time — a month not logged is a
    month of training data that does not exist. Build the table, not the model.
  - R4 turns the V0-V2 refusal assertions into permanent regression tests. A
    zero-customer branch must REFUSE, forever, and a test is what keeps that
    true.
  - Every branch is STAGE_0_MANUAL_ONLY today. This finder will correctly
    produce NO_ACTION on all ten. That is the gate working, not a bug — do not
    weaken the maturity thresholds to make it emit something.

One commit per task ID.
```

---

### Session S15 — deploy and schedule · **high**

Wave G. Last. Nothing here is written until a human has run the pipeline by hand.

```
Read: IMPLEMENTATION_PLAN.md §9, 01-system-topology.md,
02-identity-and-data-access.md.

Implement D1–D4.

OWNER ACTIONS REQUIRED FIRST — report these and STOP:
  1. gcloud services enable cloudscheduler.googleapis.com --project salonos-500214
     It is the only GCP API not yet enabled.
  2. AI_DATABASE_URL in Secret Manager. It MUST be a SEPARATE connection string
     for the ai_gateway role. Reusing DATABASE_URL runs the gateway as the
     session service's role and defeats the entire isolation design.

Non-negotiables:
  - Add config to cloudbuild.yaml AND deploy.sh. The two already drift
    (deploy.sh:31 omits GEMINI_IMAGE_MODEL) — note it, do not fix it here.
  - D2 asserts SUPABASE_SERVICE_KEY appears NOWHERE in the orchestrator env or
    source. Its ABSENCE is the control. Make it a CI grep, not a review item —
    a review catches it once, a grep catches it forever.
  - D3: PROVIDE the gcloud commands in the README. DO NOT RUN THEM. Schedule
    ai-opportunity-scan at `0 2 * * 1` UTC = Monday 07:30 IST. IST has no DST,
    so this is stable forever. OIDC + roles/run.invoker, never an API key.
  - D4 is a GATE. One branch, flag on for that branch only, end to end, with a
    human watching. Report before any wider enablement. Never schedule a
    pipeline a human has not run manually once.

One commit per task ID.
```

---

## 5. Cost control

What actually moves the bill, in order:

1. **Fresh session per track.** The single biggest lever. A session that has re-read the
   same design three times is paying for context, not code.
2. **The docs are the handoff.** Every prompt above starts with a read list. That is
   cheaper than re-deriving, and more accurate.
3. **Ship S2 early.** F3 is a *negative* cost item — it reduces spend on live chat traffic
   permanently. Do it before the expensive sessions, not after.
4. **Skip what is gated, and generate what is data.** S4 no longer skips S10 — G4 cleared,
   and `ai_10_seed_festivals.sql` is now built by `scripts/build_festival_seed.mjs` from
   cited CSVs. A guessed Diwali date is a wrong campaign for every customer of every salon
   simultaneously, so the build script *refuses to emit* an uncited row rather than trusting
   a session not to invent one. Four dates stay deliberately unseeded for that reason.
5. **Opus only for judgment.** Interpreting a failed gate, the Phase 0 verdict
   (proceed / revise / narrow the market), and reviewing migrations before they apply.
   Those are decisions. Typing SQL is not.

**Where NOT to economise:** S1 and S4. A leaked identity in the gateway and a wrong column
in an append-only migration are the two mistakes with no cheap correction.

---

## 6. Drift control — why these sessions can't wander

Five mechanisms, in decreasing order of how much work they do:

| Mechanism | What it stops |
|---|---|
| **`tests/test_architecture.py`** (S1, before the second feature) | Layering violations, `AgentTool(`, bare `SET`, service-role key, unregistered tools. Walks the AST — review misses these reliably. |
| **§0 rule 1: no independent architectural decisions** | The default failure mode of a capable model on a large plan: filling a gap plausibly instead of asking. |
| **STOP GATEs** | Proceeding past a decision that is the owner's (margin thresholds, the commission model, the Meta URL question). Festival dates *used* to be here; they are now enforced by a build script instead, which is strictly better — a gate relies on a session choosing to stop, whereas `build_festival_seed.mjs` cannot emit an uncited date at all. **Prefer a mechanical refusal to a documented gate wherever the check can be automated.** |
| **[DECISIONS.md](DECISIONS.md) + its reversal index** | Re-litigating a settled decision in session 6 because the reasoning was in session 2's context. |
| **One commit per task ID** | An unreviewable batch, and an unbisectable history. |

**What to watch for in a Sonnet session:** it will occasionally reach for a plausible
default instead of stopping. The §0 rules exist for exactly that, but check its work at
gates. If it invents a threshold, that is a session bug, not a plan bug — correct it and
continue.

---

## 7. Still needed from the owner

**Nothing blocks waves A–D.** Everything below is needed at wave E or later.

| # | Item | Blocks | Status |
|---|---|---|---|
| 1 | ~~Festival dates~~ | — | **CLEARED 2026-08-08.** 37 cited instances, S10 generated |
| 2 | ~~Submit the 5 templates~~ | — | **APPROVED by Meta 2026-08-08**, incl. `booking.hivance.app/o/{{1}}` |
| 3 | ~~Does Meta accept `/` in a dynamic suffix?~~ | — | **ANSWERED — yes.** `/r/` and `/m/` are live in production on the same mechanism, and the `/o/` templates are approved. Question closed; do not re-open it |
| 4 | ~~Sanitised production dump~~ | — | **NOT REQUIRED.** 23 customers / 71 invoices / 6 weeks — nothing to sanitise. Phase 0 is synthetic-only (§4) |
| 5 | `max_discount_pct` (20), `min_margin_floor_pct` (55) | **S12** | **OPEN — owner decision.** Pricing policy, not a technical parameter |
| 6 | **Commission model per branch** | **S12** | **OPEN — owner decision.** If stylists are paid on the GROSS bill, cash and % discounts are forbidden outright: the stylist's cut doesn't shrink but revenue does, so the salon eats the whole discount |
| 7 | `gcloud services enable cloudscheduler.googleapis.com` | **S15** | **OPEN — one command.** The only GCP gap; everything else is provisioned |
| 8 | `AI_DATABASE_URL` secret in Secret Manager | **S15** (F1 locally sooner) | **OPEN.** Must be a *separate* connection string for the `ai_gateway` role — reusing `DATABASE_URL` runs the gateway as the session service's role and defeats G2 entirely |
| 9 | Panchang source for wedding muhurat season | nothing | **OPEN, non-blocking.** Deliberately parked. `MUHURAT_SEASON` exists with zero instances; the builder reports it every run and the staleness guard flags it. One owner-authored date range per year closes it whenever you want |

**GCP is provisioned** (verified 2026-08-08): project `salonos-500214`, Cloud Run live at
`gemini-orchestrator-mipi5j6y6q-el.a.run.app`, three Cloud Build triggers on push to `main`,
Vertex + Secret Manager + Artifact Registry enabled, 16 secrets present. **No new service is
needed** — items 7 and 8 are the whole gap, and only at S15.

---

## 8. Run order — seven waves

**The rule: finish a wave before opening the next.** Within a wave, launch everything at once.
Waves exist because of file collisions and review load, not because the work is serial.

```
WAVE A  (running now)   S4 schema  ‖  S6 analyst  ‖  S7 phase 0
                        └── S4 is the only blocker for wave B
WAVE B                  S5 engine core                          ──▶ M2
WAVE C                  S8 proposal UI  ‖  S9 foundation remainder
                        └── S8 also needs S6's card renderers (A6 = U1+U2)
WAVE D                  S10 churned+festival  ‖  S11 rulebook+capability UI   ──▶ M3
WAVE E                  S12 LLM assignment + validation
WAVE F                  S13 dispatch+attribution  ‖  S14 regular-due          ──▶ M5, M6
WAVE G                  S15 deploy + Scheduler
```

### Why each wave boundary exists

| Boundary | Reason it cannot be collapsed |
|---|---|
| A → B | S5 needs S4's tables to exist. Nothing else in A blocks it. |
| B → C | S8 renders the proposal S5 produces; without a real proposal shape it is guesswork. S8 also builds on S6's `MessageRenderer` changes (A6), so it cannot run in wave A alongside it — two sessions editing that one file is a guaranteed conflict. |
| C → D | S9 splits `main.py`; S10/S11 add routes to it. Doing both at once guarantees a conflict. |
| D → E | S12 reads `salon_rulebook` values that S11's screen is what actually fills. |
| E → F | S13 dispatches what S12 validated. Sending an unvalidated offer is the one irreversible mistake in the build. |
| F → G | Never schedule a pipeline before a human has run it once by hand (D4). |

### Safe to run in parallel, and why

| Pair | Why it is safe |
|---|---|
| S4 ‖ S6 ‖ S7 | Three disjoint trees: `migrations/ai/`, `app/services/`+`app/agents/analyst/`, `scripts/offer_lab/` |
| S8 ‖ S9 | S8 is `salon-erp-base/src/`, S9 is `gemini-orchestrator/app/` |
| S10 ‖ S11 | S10 is Python finders, S11 is React screens |
| S13 ‖ S14 | S13 is dispatch/attribution, S14 is `finders/regular_due/` |

### Never in parallel

- **S9 with S10, S12 or S13** — S9 splits `main.py` into `api/routes_*.py`; the others add
  routes. Merge conflict in the file every request passes through.
- **Any two sessions writing `app/opportunities/`** — S5, S10, S12, S14 all do. Serialise them.
- **S11 with S8** if both touch `App.tsx` routing. If you must overlap, have S8 add both routes
  and S11 only fill its screen.
- **S6 with S8** — both edit `chat/MessageRenderer.tsx`. S6 owns it (A6 = U1+U2); S8 extends
  what S6 leaves. This is why S8 sits in wave C and not wave A.

### The auto-deploy consideration

Three Cloud Build triggers fire on push to `main` (`deploy-gemini-orchestrator`,
`deploy-salon-erp-base`, `deploy-auth-bridge`). Sessions therefore reach production as they
commit. Two consequences:

1. **S1–S4 and S7 are inert on deploy.** Nothing imports the gateway, and SQL migrations are
   applied by hand. Live behaviour cannot change.
2. **S6 is the first session that changes what a live user sees**, because A5 wires the analyst
   into master routing. **Gate it:** `AI_ANALYST_ENABLED`, default `false`. Same for S5's
   `AI_OPPORTUNITIES_ENABLED` (D1 already specifies it) and S12/S13.

Everything customer-facing stays behind a default-off flag until D4 turns it on for one branch.
