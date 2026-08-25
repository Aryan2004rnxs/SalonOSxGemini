# Execution guide — how to run the build with Sonnet sessions

**Audience:** Shantanu, deciding what to launch next. And each Sonnet session, which is
handed one block from §5 verbatim.

This file owns **sequencing and session boundaries**. It owns no design decisions — those
live in [DECISIONS.md](DECISIONS.md) and docs 00–11. If this file and a design doc
disagree, **the design doc wins** and this file is stale.

**Revised 2026-08-25** against the live database and the Phase 0 verdict. Three things changed
the plan rather than merely progressing it, and they are the reason for the revision:

1. **Phase 0 returned `REVISE`, not `PASS`.** The statistical core lost to a one-line heuristic
   0/6. Session S14 as previously written is cancelled — see [§4](#4-the-regular-due-replan).
2. **Wave A is finished** (S1–S6 complete, S7 partial), so the critical path is now S5 and has
   been since 2026-08-11. Nothing has been built toward it in fourteen days.
3. **Four blockers accumulated in code and schema that the plan did not know about.** They are
   now wave W0 and they gate everything — see [§3](#3-wave-w0--the-four-blockers).

---

## 1. What is being built, in one page

**Today:** a chat copilot with a working analyst specialist. Eight fast-path tools, a typed
query layer, deterministic compute, a narration linter, and card renderers. It answers when
spoken to and never acts on its own.

**Target:** the same copilot, plus a background engine that proposes work.

```
                        ┌─────────────────────────────────────┐
   owner types  ───────▶│  MASTER AGENT   (routing only)      │
                        │  never touches Postgres             │
                        └───┬──────────────┬──────────────┬───┘
        ┌───────────────────┘              │              └────────────────┐
        ▼                                  ▼                              ▼
  FAST PATH (FunctionTools)        sub_agent: ANALYST         sub_agent: OPPORTUNITY
  one lookup, one hop         ✅   derived / what-if /   ✅    FINDER   [OWNER ONLY]
  revenue · services · staff       comparison                 5 finders → 1 proposal
  stylists · commissions           typed query layer +
  customers · catalog              deterministic compute
        │                                  │                              │
        └──────────────────┬───────────────┴──────────────┬───────────────┘
                           ▼                              ▼
              authz/ (capabilities) · meter/ · services/ (rules · compute · narration)
                           ▼
                   data/     (typed queries, one concept per module)
                           ▼
                   db/gateway.py   ── THE ONLY connection owner ──▶  Postgres
                                       claims injection, RLS intact
```

Four things make this shape non-negotiable:

1. **The master never computes and never queries.** It routes, narrates, renders. Every
   number reaching an owner was computed in SQL or Python. Invariant I1, the most important
   rule in the build.
2. **The engine is a pure library** with its dependencies injected (I9, and
   [doc 11 §1](11-engine-runtime.md#1-ports)). The identical code runs from a chat turn, from
   cron, and from a test — and that equality is now *assertable*, which it was not before.
3. **Nothing sends without approval.** The engine's terminal state is a proposal row. The
   owner is the only thing that turns a proposal into a message.
4. **The engine is OWNER-only; the copilot is OWNER + MANAGER.** Two different gates, declared
   once in `app/authz/capabilities.py` and enforced in three layers
   ([doc 11 §3](11-engine-runtime.md#3-capabilities)).

### Is this "just the regular offer"?

No — and this is now more true than when it was first written. Regular-due is **one of five**
finders, is deliberately built **last**, and Phase 0 has since demoted it from a statistical
model to a one-line heuristic ([§4](#4-the-regular-due-replan)). The four fact-triggered
finders are unaffected by that result and carry the product.

The reason to build the shared machinery first is unchanged: five independent weekly jobs would
each target the same ~250 customers. Someone gets a birthday offer Monday, "we miss you"
Tuesday, a Diwali offer Wednesday. That cannot be fixed by making each job well-behaved — the
problem is *between* them. So: **five finders propose, one arbiter decides.** Build contact
limits, arbitration, holdback and attribution once; each finder is then ~200 lines.

---

## 2. Status — measured, not remembered

Verified 2026-08-25 against the live database (`python scripts/snapshot_db.py`) and the test
suite (`388 passed, 3 failed, 41 skipped`).

### Gates

| Gate | Result | What it settled |
|---|---|---|
| **G1** claims injection | **PASS** 12/12 | A direct Postgres connection can present a user's identity so RLS still applies. Verified against two real orgs. |
| **G2** role grants | **PASS** 8/8 | Managed Supabase permits `ai_gateway` and the role switch, and the role **fails closed** — 0 rows without claims. |
| **G3** `temp:` state | **PASS** with a mechanism change | Specialists attach via `sub_agents` + `mode='single_turn'`. `AgentTool` silently strips identity. |
| **G4** festival calendar | **CLEARED** | 37 cited instances, 2026–2028, `ai_10` generated by script. |
| **P** Phase 0 selection | ⚠️ **REVISE** | The bake-off failed. Four finders unaffected; `regular_due` reshaped. [§4](#4-the-regular-due-replan) |

Two G1/G2 findings that must reach any new code, both measured rather than assumed:

- **G1 →** claims MUST nest `org_id`/`branch_id`/`role` under **`app_metadata`**. Top-level keys
  round-trip through `current_setting` and still yield `NULL` from every RLS helper — a silent,
  total failure that looks like "this salon has no customers."
- **G2 → D-052:** the grant must be `WITH SET TRUE, INHERIT FALSE`. `SET TRUE` because PG16
  splits membership into ADMIN/SET/INHERIT and `CREATE ROLE` gives its creator ADMIN only.
  `INHERIT FALSE` is what makes the gateway fail closed.

> **A gate failure is a claim about the platform. Verify the claim before acting on it.**
> G2's first run failed and looked like a Supabase restriction — it was a missing clause in
> the spike. Acting on it would have reshaped F1 for nothing.

### Sessions

| # | Session | State | Evidence |
|---|---|---|---|
| S1 | Foundation: gateway + tests | ✅ **done** | `app/db/{context,errors,gateway}.py`; `tests/test_architecture.py`, `test_gateway_isolation.py` |
| S2 | Prompt cache + logging | ✅ **done** | `app/agents/master/prompts.py`; F9's structured events |
| S3 | WhatsApp template cards | ✅ **done** | 5 cards **approved by Meta**, incl. `booking.hivance.app/o/{{1}}` |
| S4 | The `ai` schema | ✅ **done and applied** | `ai_01`–`ai_11`; 19 `ai` tables live, RLS on, 24-row catalog + 37 festival instances seeded |
| S6 | Analyst | ✅ **done incl. A6** | `app/agents/analyst/`, `app/services/{compute,narration,semantic}/`, `DerivationCard.tsx`, `ComparisonCard.tsx` |
| S7 | Phase 0 harness | ⚠️ **partial — P0–P8 only** | `scripts/offer_lab/`; verdict at `out/phase0_verdict.md`. **P9–P14 not built**, stated in its own README |
| S5, S8–S15 | everything else | ❌ **not started** | `app/opportunities/` does not exist; zero hits for `find_opportunities` |

**So: S1–S6 are genuinely done — including A6, which is easy to miss because it shipped inside
the analyst session rather than a UI one.** S7 is the exception, and the exception matters:
the un-built tasks include **P13, the blind owner panel**, which the previous revision called
"the strongest external check available" precisely because real-data Phase 0 was cancelled.

`ai_01` and `ai_09` show as `UNDETECTABLE` in `09-drift.md` because one creates a role and the
other only INSERTs — neither leaves an introspectable object. That is the drift detector being
honest about its limits, not a sign they were skipped: the `ai_gateway` role switch is what
every other `ai` migration's grants depend on, and `ai.offer_catalog` is documented live as
"24 rows".

### The three failing tests

| Test | Verdict | Cause |
|---|---|---|
| `test_architecture.py::test_no_service_role_key` | 🔴 **real regression** | `app/attendance_router.py:239` imports `get_service_role_client()`. Breaks D-008, and D2 (S15) makes this a CI gate |
| `test_gateway_isolation.py::test_cross_tenant_read_is_empty` | 🟠 **fixture bug** | `_claims_for(user_id="test-user")` — not a UUID. The live helper chain now casts `sub` |
| `test_gateway_isolation.py::test_pool_reuse_does_not_leak_across_tenants` | 🟠 **fixture bug, serious** | Same cause. **The most important security test in the build currently does not run** |

---

## 3. Wave W0 — the four blockers

None of these were in the plan. All four are cheap. Two of them are the kind of thing that,
left alone, is discovered at S15 by a customer.

### W0.1 — Commit the regenerated snapshot · **done, needs committing**

`scripts/snapshot_db.py --check` reported drift on 2026-08-25: **snapshot 74 tables, live 85.
869 columns, live 992.** Regenerating found an entire **inventory module** in production —
11 tables (`inventory_products`, `inventory_stock`, `inventory_service_recipes`,
`inventory_purchase_orders`, …), 5 functions, 1 trigger — **with no migration file for any of
it.** The drift verdict counts did not move, which is how you know: no tracked file claims
those objects.

Per root `CLAUDE.md`, the snapshot is the only admissible evidence about database state, so
this had to be fixed before any of the reasoning below could be trusted. It also means:

> **Add a `047_inventory_module.sql` that documents what is already live**, or accept that
> `db-snapshot/` is the only description of a third of the schema. Retro-documenting applied
> DDL is unpleasant; having no file at all is worse, because `09-drift.md` cannot tell you
> whether a *future* inventory change applied.

### W0.2 — Restore the `service_role` guardrail · **needs your decision**

```python
# app/attendance_router.py:233-243
cron_key = os.environ.get("CRON_TRIGGER_KEY", "").strip()
header_key = request.headers.get("x-cron-key", "").strip()
if cron_key and header_key != cron_key:          # ← if CRON_TRIGGER_KEY is unset, no check runs
    raise HTTPException(status_code=401, ...)
from .supa import get_service_role_client
service_client = get_service_role_client()
res = service_client.rpc("process_auto_absent_attendance", {}).execute()
```

Two problems, and the second is worse than the failing test:

1. It puts a service-role key — which **removes RLS, the only real tenant boundary in this
   system** — into a process that also runs model-influenced code paths. That is D-008, and
   `test_no_service_role_key` exists to make its absence permanent.
2. `if cron_key and ...` means **an unset `CRON_TRIGGER_KEY` disables the check entirely**,
   leaving an unauthenticated endpoint that runs a service-role RPC across every tenant.

**Recommended:** move this endpoint to the Mode B gateway path that S1 already built —
`DbGateway` service mode with `ai_worker`, tenant from server-side enumeration — and require
the OIDC verification S15 specifies for `/internal/ai/scan`. It is the same problem with the
same solution, one wave early, and it deletes the service-role client rather than allowlisting
it.

**Not recommended:** adding `attendance_router.py` to the test's ignore list. That converts a
guardrail into a comment, and D2 turns this exact assertion into a CI gate at S15 — so the
allowlist would have to be argued for twice.

### W0.3 — Un-dark the pool-reuse leak test · **two lines**

`tests/test_gateway_isolation.py:104` passes `user_id="test-user"` as the JWT `sub`. Live
Postgres now rejects it (`invalid input syntax for type uuid`) because the policies these
tests traverse call `auth.uid()` — the receptionist seat added several that do. The tests fail
before reaching a single assertion, which means **the pool-reuse leak test has been reporting
nothing, not passing.** Use a real UUID.

That test is the one that proves two sequential requests as different tenants on the same
pooled connection cannot see each other's rows. Everything the engine reads depends on it.

### W0.4 — `ai_12`: the lifecycle minimum-gap floor · **known defect, now on the critical path**

`ai_11_cron.sql:182` classifies `AT_RISK` on `days_since / gap_days >= 2.0` with **no floor on
`gap_days`**. A customer with two visits one day apart gets `current_gap_days = 1.00` and reads
as `AT_RISK` two days later at a ratio of 12×. The one hand-run recompute produced **51 rows of
which 7 are `AT_RISK` and all 7 are spurious** — 14% wrong.

Harmless while nothing reads the table. But **E5 eligibility filters on lifecycle state and E8
(churned) gates on it**, so both would silently mis-target. Migrations are append-only: write a
new `ai_12`, do not edit `ai_11`.

> **Do not enable `pg_cron` before `ai_12` lands.** Nothing currently schedules the recompute
> (no `cron.` call appears in any tracked function body), so the bad rows were written once
> rather than nightly. Enabling the job first would rewrite them wrong every night.

### W0.5 — The inventory module's cross-tenant write · **flag, then decide**

`public.adjust_inventory_stock(...)` is `SECURITY DEFINER`, `search_path` pinned — and granted
`EXECUTE` to **`anon` and `PUBLIC`**. Its own comment says `-- 1. Security Check`, and that
check verifies only that the *product exists*:

```sql
SELECT organization_id, ... INTO v_org_id, ... FROM public.inventory_products WHERE id = p_product_id;
IF v_org_id IS NULL THEN RAISE EXCEPTION 'Inventory product not found'; END IF;
-- then writes inventory_stock for the caller-supplied p_branch_id
```

There is no membership check and no check that `p_branch_id` belongs to `v_org_id`. Anyone
holding the public anon key can mutate any branch's stock, pair org A's product with org B's
branch, and trigger owner notifications while doing it.

**Why this is the engine's problem and not just inventory's:** `inventory_products.cost_price`
is the best COGS source in the schema ([§6](#6-still-needed-from-the-owner)), and the margin
floor is the engine's single hardest veto. A veto computed from anon-writable data is not a
veto. Fix the authorization before the engine reads it.

*Also noted, not blocking:* `public.inventory_po_items` has RLS enabled with no policy, so
everything is denied — fail-closed and fine.

---

## 4. The regular-due replan

`scripts/offer_lab/out/phase0_verdict.md`, seed 42, 42-dataset synthetic matrix:

> **B3 (the full L0–L5 pipeline) does NOT clear the §5 pass bar against B2** (`days_since >
> 1.3 × personal median gap`) in any of the 6 archetypes. … **Overall recommendation: REVISE.**
> … (b) **do not promote `pipeline.py` into `app/opportunities/finders/regular_due/` (track R1)**
> until L3/L4 are revised and re-tested, or a conscious decision is made to ship B2's heuristic
> instead.

Four findings, all reproduced deterministically:

| Finding | Number | Consequence |
|---|---|---|
| Bake-off | **0/6 archetypes cleared** | The statistical core does not earn its complexity |
| Cross-archetype prior contamination | gap bias **−19.7%**, selected ratio **6.0×** | Platform-level borrowing is `UNSAFE_AT_CURRENT_SCALE` |
| `regularity_index` adaptivity | UNISEX_CHAOTIC selected **26** vs BARBER_TIGHT **17** at equal population | Backwards. The `INTERVAL_TOO_UNCERTAIN` gate was never built |
| SEASONAL_BRIDAL abstention | selects **21** at V5 instead of abstaining | The gap model is being applied to clientele with no cadence at all |

### What this changes

**Track R1 is cancelled as written.** "A move, not a rewrite" is the wrong instruction when the
thing being moved failed its validation. Replaced:

| ID | Was | Now |
|---|---|---|
| **R1** | Promote `pipeline.py` → 4 statistical modules | ❌ **Cancelled.** Do not promote |
| **R1′** | — | ✅ **Ship B2**: `days_since > 1.3 × personal median gap`, plus the three gates below |
| **R2** | Finder + registration | unchanged |
| **R3** | Populate `ai.ranking_features` | unchanged, and **now the whole point** — see below |
| **R4** | V0–V2 refusal regression tests | unchanged, and extended with the two new abstention cases |
| **R5** | Hysteresis if stability < 0.30 | ❌ **Cancelled.** Complexity in the ranking path of a one-liner, with no evidence |
| **R6′** | — | ✅ **New: the re-test gate.** The conditions under which B3 is attempted again |

**R1′ ships B2 with the three safety gates Phase 0 says are missing** — the heuristic alone
reproduces the bridal and dispersion failures:

1. `INTERVAL_TOO_UNCERTAIN` — suppress when the customer's own gap dispersion is high. This is
   the gate whose absence made `regularity_index` adaptivity fail; the index is currently
   computed for reporting only (D-011).
2. `NO_NATURAL_CADENCE` — an explicit acyclic-clientele detector. Bridal and occasion-only
   salons must abstain rather than select 21 people off a gap model that does not apply.
3. **No platform-level prior borrowing at all.** The customer's own history only, and refuse
   below a minimum gap count. Contamination is unsafe at current platform scale; when it is
   revisited, restrict to same-`salon_type` segments.

**R3 gets more important, not less.** `ai.ranking_features` must be populated from run one even
though the model shipping is a one-liner — **features cannot be reconstructed later as they were
at send time.** A month not logged is a month of training data that does not exist, and that log
is the only route back to B3. "Build the table, not the model" was always the instruction; now
it is the entire justification for the task.

### Why this is good news

The hardest, riskiest session leaves the critical path. S14 was `xhigh` effort gated on an
unvalidated statistical model; it becomes a ~200-line finder like the other four, and it ships
in the same wave as dispatch instead of blocking it. The four fact-triggered finders were never
gated on Phase 0 (D-038) and are unaffected.

The honest framing for the owner-facing copy: the engine says *"Priya usually comes every 4
weeks and it's been 6"* — which is true, checkable, and exactly what B2 computes. It does not
claim to predict who will return.

---

## 5. The session plan

Each block below is **one fresh Sonnet session**. Copy the prompt verbatim.

> ⚠️ **The prompts below are in numeric order, not launch order.** `S9` runs *before* `S5`.
> Launch from the **Wave** column in the table above, or from [§7](#7-run-order--six-waves).

**Why fresh sessions rather than one long one:** context spent re-deriving design is context
not spent on code, and a long session drifts as early reasoning scrolls out. The twelve
architecture docs *are* the handoff — that is what they were written for.

| # | Session | Effort | Depends on | Wave | Delivers |
|---|---|---|---|---|---|
| ~~S1–S4, S6~~ | Foundation, schema, templates, analyst | — | — | ✅ done | see [§2](#sessions) |
| ~~S7~~ | Phase 0 harness (P0–P8) | — | — | ⚠️ partial | verdict: **REVISE** |
| **W0-A** | **Migrations + snapshot** | **high** | — | **W0 (now)** | W0.1 (`047`), W0.4 (`ai_12`), W0.5 (report) |
| **W0-B** | **The `service_role` regression** | **high** | — | **W0 (now)** | W0.2 |
| **S9** | **Foundation remainder + capabilities** | **high** | W0 | **W1** | **F10**, F4–F8 → **M1** |
| **S-INV** | Inventory authorization | high | W0-A's report | W1 | `048_inventory_authz` |
| **S5** | **Engine core + runtime** | **xhigh** | S9 | **W2** | **E0**, E1–E6, E16–E18 → **M2** |
| S10 | Churned + festival finders | xhigh | S5 | W3 | E7–E10 → **M3** |
| S8 | Proposal UI | high | S5 | W3 | U3, U4 |
| S12 | LLM assignment + metering | xhigh | S5 | W4 | **F11**, `ai_13`, E11–E15 |
| S11 | Rulebook + capability inbox | high | S9 | W4 | U5, U6, U7 |
| S13 | Dispatch + attribution | xhigh | S12 | W5 | E19–E22, U8 → **M5** |
| S14′ | Regular-due as B2 | **high** *(was xhigh)* | S12 | W5 | R1′, R2, R3, R4, R6′ → **M6** |
| S15 | Deploy + Scheduler | high | S13 | W6 | D1–D4 |

**S9 moved ahead of S5** (revised 2026-08-25). Two dependencies point that way and the old order
had both backwards: S5's E3/E4 finders need the recency and median-gap modules that **F4** builds,
and S5's **E18** adds a route to the `main.py` that **F7** is splitting. Running S5 first means
hand-rolled queries that F4 then duplicates, plus a guaranteed conflict in the file every request
passes through. **F10 moves with it** — S9's F5 is the capability registry's first consumer.

**Effort:** high/xhigh only. Nothing here is mechanical enough for medium. The two places not
to economise are **S5** (it establishes the runtime every later session builds inside) and
**S13** (the first session that can send a real message to a real customer).

**There is no session for real-data Phase 0**, and P9–P14 are not scheduled. See
[§4](#4-the-regular-due-replan) and the note below.

### Phase 0's real-data half stays cancelled; P9–P14 stay unbuilt

Measured 2026-08-08: **23 customers, 71 COMPLETED invoices, 6 weeks of history** across 10
branches; best branch 16 customers. The real-data arm needs ≥40 repeat customers and ≥6 months
**per branch** — roughly 20× short, and every branch is `STAGE_0_MANUAL_ONLY` by the engine's
own maturity rules. Nothing to sanitise, no dump to produce.

P9–P14 (longitudinal 26-period run, closed-loop calibration, sensitivity sweep, human panel)
were not built by S7 and are **not scheduled now**, because the verdict they would refine has
already recommended shipping B2. Re-open them only when R6′'s re-test gate opens.

**What that costs, stated plainly:** gap-bias calibration and donation rate are **not
measurable**. Synthetic data validates non-degeneracy and robustness only — recovering your own
generator's parameters proves nothing about real customers. B2 needs no such calibration, which
is a further argument for it. The live holdback becomes the only real evidence, which is
already the design (D15, holdback from send one) but now carries more weight than planned.

---

### Session W0-A — migrations and the snapshot · **high**

Owns `docs/migrations/` and `db-snapshot/`. Runs beside W0-B, which touches neither.

```
Read, in this order:
  db-snapshot/AI_PROTOCOL.md  IN FULL
  docs/architecture/EXECUTION_GUIDE.md §3  (the blockers, with evidence)
  docs/architecture/IMPLEMENTATION_PLAN.md §11  (the ai_11 KNOWN DEFECT)
  docs/architecture/DECISIONS.md D-062 and D-063

You own W0.1, W0.4 and W0.5. Do NOT touch gemini-orchestrator/app/ — session
W0-B is in there right now. Follow §0 of
plans/workflow/regular_offer_planning/plan.md: no independent architectural
decisions; if something is unspecified, STOP and ask rather than choosing a
default.

W0.1 — db-snapshot/ has ALREADY been regenerated and committed; it shows 85
tables / 992 columns against the previously committed 74 / 869. Eleven
inventory_* tables, 5 functions and 1 trigger exist in production with NO
migration file for any of them. Write
salon-erp-base/docs/migrations/047_inventory_module.sql documenting what is
ALREADY LIVE — idempotent, IF NOT EXISTS / CREATE OR REPLACE / DROP POLICY IF
EXISTS throughout, so applying it to production is a NO-OP and applying it to a
fresh database reproduces the schema.
  Derive every column, type, default, constraint, index, FK, grant and policy
  from db-snapshot/01-tables.md, 02-policies.md, 06-grants.md and
  03b-function-bodies.sql. NOT from imagination and NOT from the frontend.
  Note in the file's header comment that inventory_* uses `organization_id`
  where the rest of the schema uses `org_id`, and that inventory_po_items has
  RLS enabled with no policy (fail-closed, deliberate — do not "fix" it).
  Verify with `python scripts/snapshot_db.py --check` that 047 introduces ZERO
  drift. If it reports any, your file disagrees with production and production
  is right.

W0.4 — Write salon-erp-base/docs/migrations/ai/ai_12_lifecycle_gap_floor.sql.
ai_11_cron.sql:182 classifies AT_RISK on days_since / gap_days >= 2.0 with NO
floor on gap_days, so two visits one day apart give current_gap_days = 1.00 and
read as AT_RISK two days later at a ratio of 12x. 7 of 51 live rows are
spurious for exactly this reason — 14% of the table.
  Floor gap_days before the ratio test and treat a single sub-floor gap as
  NO_HISTORY rather than as a cadence. MIGRATIONS ARE APPEND-ONLY — do not edit
  ai_11; CREATE OR REPLACE the function in a new file. The plan specifies the
  right guard shape in two other places: service_floor_days per cadence class
  (L3) and the >=30-observation support floor (L2). Read
  opportunities/05-regular-due.md before choosing the floor and STOP AND ASK if
  it is not derivable from those two.
  After applying, re-run the recompute by hand and report how many of the 7
  spurious AT_RISK rows cleared. That number is the proof.
  DO NOT ENABLE pg_cron. Nothing schedules the recompute today (verified: no
  `cron.` call in any tracked function body), which is why the bad rows were
  written once instead of nightly.

W0.5 — REPORT ONLY. Write no SQL for this item. public.adjust_inventory_stock
is SECURITY DEFINER with EXECUTE granted to anon AND PUBLIC, and its
self-labelled "-- 1. Security Check" verifies only that the product exists —
no membership check, and no check that the caller-supplied p_branch_id belongs
to the product's organization_id. Quote the body from
db-snapshot/03b-function-bodies.sql, state precisely what an anon caller can do,
and check deduct_inventory_on_invoice_completion and
reverse_inventory_deduction for the same shape. Propose the fix as a migration
WITHOUT writing it — session S-INV writes it next wave, and it needs your
findings to be right rather than fast.

Commit each migration together with its snapshot diff — that diff is the proof
of what changed. One commit per W0 item, ID in the message.
```

---

### Session W0-B — the `service_role` regression · **high**

Owns `gemini-orchestrator/app/`. Runs beside W0-A, which touches no Python.

```
Read: docs/architecture/00-principles.md §4 (multi-tenant discipline),
02-identity-and-data-access.md §3 (Mode B), app/db/gateway.py IN FULL,
docs/architecture/EXECUTION_GUIDE.md §3 W0.2.

You own W0.2 only. Do NOT touch salon-erp-base/docs/migrations/ or
db-snapshot/ — session W0-A is in there right now. Follow §0 rules.

The failing test is
tests/test_architecture.py::test_no_service_role_key, and it is a REAL
regression, not a stale assertion:

  app/attendance_router.py:233-243
    cron_key = os.environ.get("CRON_TRIGGER_KEY", "").strip()
    header_key = request.headers.get("x-cron-key", "").strip()
    if cron_key and header_key != cron_key:
        raise HTTPException(status_code=401, ...)
    from .supa import get_service_role_client
    service_client = get_service_role_client()
    res = service_client.rpc("process_auto_absent_attendance", {}).execute()

TWO defects, and the second is worse than the failing test:
  1. A service-role key removes RLS — the only real tenant boundary in this
     system — inside a process that also runs model-influenced code paths
     (D-008). test_no_service_role_key exists to make its absence permanent,
     and S15's D2 turns it into a CI gate.
  2. `if cron_key and ...` means an UNSET CRON_TRIGGER_KEY skips the check
     ENTIRELY, leaving an unauthenticated endpoint that runs a service-role RPC
     across every tenant.

Fix both:
  - Move the endpoint onto the Mode B DbGateway path app/db/gateway.py already
    implements: switch to ai_worker, derive tenant from server-side enumeration,
    NEVER from request input (I4). Delete the get_service_role_client() call
    rather than allowlisting it.
  - Require the cron key UNCONDITIONALLY. Absent env var must fail CLOSED (503
    or 401), never open. Add a test for exactly that case — it is the branch
    that is wrong today.
  - Do NOT add attendance_router.py to the test's ignore list. That converts a
    guardrail into a comment.
  - If process_auto_absent_attendance needs privileges the ai_worker role does
    not hold, STOP AND REPORT rather than reaching for the service key again.
    Note that public.process_auto_absent_attendance is currently SECURITY
    DEFINER with an UNPINNED search_path (db-snapshot/11-security.md) — say so
    in your report; pinning it is a migration and therefore not yours.

Run the full suite before and after and paste both summaries. Current baseline
is 390 passed / 1 failed; the target is 391 passed / 0 failed. One commit.
```

---

### Session S-INV — inventory authorization · **high**

Wave W1, beside S9. One SQL file. Needs W0-A's W0.5 report as its input.

```
Read: W0-A's W0.5 report, db-snapshot/03b-function-bodies.sql (the three
inventory functions), db-snapshot/11-security.md, 02-policies.md,
salon-erp-base/docs/migrations/002d_rls_hardening.sql (the house style you
match), docs/architecture/DECISIONS.md D-062 and D-063.

Write salon-erp-base/docs/migrations/048_inventory_authz.sql. Follow §0 rules.
Do NOT touch gemini-orchestrator/ — session S9 is in there.

public.adjust_inventory_stock is SECURITY DEFINER with EXECUTE granted to anon
and PUBLIC, and authorizes nothing: it reads organization_id FROM THE PRODUCT
and then writes stock for whatever p_branch_id the CALLER supplied. So an anon
caller can mutate any branch's stock and pair org A's product with org B's
branch. Same shape suspected in deduct_inventory_on_invoice_completion and
reverse_inventory_deduction — W0-A's report says which.

Non-negotiables:
  - REVOKE EXECUTE FROM PUBLIC, then GRANT narrowly and explicitly. Never
    GRANT ... ON ALL. A blanket grant silently includes every function added
    later, which is exactly when nobody is looking.
  - Add the authorization the name already claims: the caller must be an active
    member of the product's organization_id, and p_branch_id must belong to
    that org. Use the existing helpers — current_org_id(), current_role_name(),
    memberships — do NOT invent a new one. Check db-snapshot/10-reuse.md first;
    there are 172 hand-written functions and one of them probably already
    answers "is this branch in my org".
  - CREATE OR REPLACE with an UNCHANGED signature so existing grants and
    callers survive. A changed signature creates a second overload and leaves
    the vulnerable one in place — the worst possible outcome here.
  - Decide deliberately whether these need to remain callable by anon AT ALL.
    Stock deduction on invoice completion is a staff action behind a session;
    if nothing anonymous legitimately calls it, anon should hold no EXECUTE.
    State your reasoning; STOP AND ASK if a caller is unclear.
  - Pin search_path on anything you touch that lacks it.
  - Idempotent: apply twice to a fresh database, second run a no-op.

This does not change inventory_products.cost_price semantics. D-063 (zero cost
is MISSING, never a 100% margin) is the engine's problem and belongs to S12 —
do not implement it here.

Verify against production and paste the actual psql/asyncpg output. Commit the
migration with its snapshot diff.
```

---

### Session S5 — engine core + runtime, milestone M2 · **xhigh**

The first thing an owner actually sees, and the session that establishes the shape every later
engine session works inside. Do not economise here.

```
Read: docs/architecture/11-engine-runtime.md IN FULL,
08-opportunity-finder.md, opportunities/README.md,
opportunities/01-birthday.md, opportunities/02-final-callback.md,
09-data-contracts.md, 00-principles.md, IMPLEMENTATION_PLAN.md §5.

Implement E0, E1-E6 and E16-E18 — milestone M2. Do NOT implement E7-E15
or E19-E22. Follow §0 rules.

TWO THINGS ALREADY EXIST FROM SESSION S9 — read them, do not rebuild them:
  - app/authz/capabilities.py (F10). E17's OWNER gate is a CALL to
    require(Capability.RUN_OPPORTUNITIES, auth), not a new check.
  - app/data/{recency,gaps,audience}.py (F4). Your Repo adapter composes these.
    E3 and E4 must NOT write their own recency or median-gap SQL — the AI and
    the recall UI showing two different numbers for one customer, in front of
    the owner, is the specific failure F4's parity test exists to prevent.
  - main.py is ALREADY SPLIT into api/routes_*.py (F7). Add
    api/routes_opportunities.py alongside them; do not restructure.

M2 is a complete vertical slice: finder -> eligibility -> draft -> card ->
approve -> reject, with NO LLM anywhere in the selection path. Birthday and
final callback are chosen because they cannot be wrong about their trigger.

E0 — opportunities/runtime/{ports,stages,deps}.py, per doc 11 §1 and §2.
  - ports.py holds Protocols ONLY: Repo, Llm, Meter, Clock, Progress, Events.
    No implementations. Adapters live outside app/opportunities/ entirely.
  - The stage driver is written ONCE and is the only code that knows about
    timing, ai.run_steps, progress emission, or NO_ACTION short-circuiting. A
    stage body must contain none of those four things.
  - PIPELINE is a module-level tuple. Stage.reasons declares every reason code
    that stage may terminate with, and the driver ASSERTS membership — a stage
    returning an undeclared reason is a test failure, not a mystery string in a
    funnel the owner is reading.
  - Llm has structured() and NO complete_text(). Deliberate: an unstructured
    text boundary is where hallucinated numbers enter.
  - Ship the `fake` adapter set in this session, not later. Without it the
    other tests need a live database and path equivalence is unassertable.

F10 — app/authz/capabilities.py, per doc 11 §3.
  - Capability enum + CAPABILITY_ROLES mapping + require().
  - RUN_OPPORTUNITIES, VIEW_PROPOSAL, APPROVE_PROPOSAL, DISPATCH_CAMPAIGN and
    EDIT_RULEBOOK are OWNER ONLY. ASK_ANALYST and READ_CUSTOMERS are
    OWNER + MANAGER. A MANAGER may use the copilot and may NOT run the engine:
    it spends the salon's message wallet and reaches its customers.
  - POSITIVE enumeration — `role not in allowed`, never `role in denied`.
    Read 041_role_enumeration_hardening.sql first: listing three of four enum
    values turned `ALTER TYPE ... ADD VALUE` into a privilege escalation in the
    branch authorization boundary itself. RECEPTIONIST must be denied with no
    code change, and so must a sixth role.
  - An unregistered capability RAISES. Do not default open.
  - Do NOT touch main.py's _AI_ALLOWED_ROLES. That is the separate surface gate
    (doc 11 §3 gate 1) and it stays exactly as it is.
  - Write the test that asserts MANAGER is absent from every money-facing
    capability. That test IS the control.

Non-negotiables for the engine:
  - opportunities/ is a PURE LIBRARY. Per doc 11 §1 the import allowlist is now
    typing, dataclasses, decimal, datetime, enum, uuid, hashlib and its own
    package — TIGHTER than the old "no fastapi, no google.adk". Tighten
    test_architecture.py to match.
  - No engine module may construct a collaborator. Add
    assert_no_regex("app/opportunities/", r"DbGateway\(|GenerativeModel\(|
    date\.today\(|datetime\.now\(") — the clock half is what keeps holdback
    determinism honest.
  - No finder imports another finder. Adding a finder must not change existing
    ones.
  - Every NO_ACTION carries a machine-readable reason code from doc 09 §6. A
    SILENT NO-OP IS A BUG — most weeks the correct output is "nothing", and it
    must be distinguishable from a crash.
  - E16 writes ai.proposals ONLY. Never public.active_campaigns — D-047:
    get_public_offers makes such a row customer-visible immediately, so
    drafting there would leak an unapproved offer to customers.
  - E17: the OWNER gate is require(Capability.RUN_OPPORTUNITIES, auth) in the
    TOOL BODY. The model decides whether to call the tool, so a prompt gate is
    advisory only. Do NOT rely on RLS alone: zero rows is not a clear 403, and
    the difference is what the owner sees (D-049). The finder attaches via
    sub_agents=[...] with mode='single_turn' — NEVER AgentTool (G3/D-051).
  - Every tool returns the doc 09 §1 envelope on BOTH success and failure. A
    tool never raises (I7).
  - E5 eligibility: the audience_scope filter runs FIRST (D-050) — it removes
    roughly half the candidates before anything expensive. Order is a cost
    decision. app/data/audience.py is already written and tested; use it.
  - E5 also filters on lifecycle state. ai_12 (wave W0) must have landed —
    7 of 51 live ai.customer_lifecycle rows are spurious without it. If W0.4
    is not merged, STOP.
  - AI_OPPORTUNITIES_ENABLED defaults to FALSE and this session creates it.
    No such flag exists anywhere in the repo today; the analyst shipped without
    its AI_ANALYST_ENABLED gate, so there is no working example to copy. Three
    Cloud Build triggers deploy on push to main.

Unit-test every eligibility filter and every preflight gate branch
independently, including holdback determinism (same customer_id + period_key ->
same assignment). Per doc 11 §2 the reason-code fixtures should be PARAMETRISED
over PIPELINE, so adding a gate without a fixture fails CI.

One commit per task ID.
```

---

### Session S8 — the proposal screen · **high**

Wave W2. Needs S5 for a real proposal to render. S6 already built the card renderers.

```
Read: 09-data-contracts.md §3 and §7, IMPLEMENTATION_PLAN.md §8b,
08-opportunity-finder.md §9, doc 11 §3, salon-erp-base/CLAUDE.md.

Implement U3 and U4 ONLY. U1 and U2 were built by session S6 as task A6 — the
files are salon-erp-base/src/components/chat/messages/{MessageRenderer,
CardMessage,DerivationCard,ComparisonCard,MessagePartBoundary}.tsx. READ THEM
FIRST and build on them. Do not rebuild the card system, do not refactor
MessageRenderer.tsx beyond adding your two kinds.

U3: cards/OpportunityListCard.tsx
U4: pages/ai/OfferProposalPage.tsx at route /ai/offers

Non-negotiables:
  - OWNER only, and MANAGER explicitly NOT — the API enforces
    Capability.VIEW_PROPOSAL and APPROVE_PROPOSAL, both OWNER-only (doc 11 §3).
    Guard the route too, so a manager does not see a nav item that 403s. The
    route guard is courtesy; the API refusal is the control.
  - All ai-schema data comes from the orchestrator. NEVER PostgREST — `ai` is
    not an exposed schema, so no URL reaches it. If you find yourself importing
    the supabase client for proposal data, you are in the wrong layer.
  - VANILLA CSS or CSS Modules. No utility classes. CLAUDE.md is normative.
  - The funnel is the feature. When 40 candidates become 12 targets, the owner
    must see where the other 28 went, by reason code. A screen that shows only
    the survivors is the screen that loses their trust the first time it is
    wrong.
  - Wherever used_assumed_cogs is TRUE, show a visible warning. That flag means
    the margin was computed from an assumption, not a cost price, and the owner
    is the only one who can tell whether the assumption holds.
  - The "needs your call" habituation section is NEVER auto-included in a send.
    It is a call list. Render it as one.
  - Reject uses the FIXED reason enum from doc 09. Not a free-text box — the
    enum drives the rulebook feedback edge, and free text drives nothing.
  - An unknown card kind renders the S6 fallback (MessagePartBoundary). Do not
    throw. The PWA is a cached service-worker app, so old clients receive new
    kinds for some time after deploy.

This session auto-deploys to hub.hivance.app. Keep the route out of the nav
until D4. One commit per task ID.
```

---

### Session S9 — foundation remainder, milestone M1 · **high**

Wave W2. **The one session that restructures `main.py`** — nothing else may run against it.
That file has grown since the plan was written: 624 lines, with `attendance_router`, `live`
(voice), `rebook` and `ratelimit` now hanging off it.

```
Read: 06-fast-path-tools.md, 10-file-layout.md §7, 09-data-contracts.md §4 and
§8, 04-failure-and-observability.md, IMPLEMENTATION_PLAN.md §4.

Implement F10 FIRST, then F4, F5, F6, F7, F8 — milestone M1. Follow §0 rules.

F10 — app/authz/capabilities.py, per doc 11 §3. It comes first because F5 is its
first consumer, and because session S5 calls it rather than writing its own gate.
  - Capability enum + CAPABILITY_ROLES mapping + require().
  - RUN_OPPORTUNITIES, VIEW_PROPOSAL, APPROVE_PROPOSAL, DISPATCH_CAMPAIGN and
    EDIT_RULEBOOK are OWNER ONLY. ASK_ANALYST and READ_CUSTOMERS are
    OWNER + MANAGER. A MANAGER may use the copilot and may NOT run the engine:
    it spends the salon's message wallet and reaches its customers.
  - POSITIVE enumeration — `role not in allowed`, never `role in denied`. Read
    041_role_enumeration_hardening.sql first: listing three of four enum values
    turned `ALTER TYPE ... ADD VALUE` into a privilege escalation in the branch
    authorization boundary itself. RECEPTIONIST must be denied with no code
    change, and so must a sixth role.
  - An unregistered capability RAISES. Do not default open.
  - Do NOT touch main.py's _AI_ALLOWED_ROLES. That is the separate surface gate
    (doc 11 §3 gate 1) and it stays exactly as it is.
  - Write the test asserting MANAGER is absent from every money-facing
    capability. That test IS the control.

Non-negotiables:
  - F4: derive recency from invoices, NOT from customers.last_visit_date. That
    column is a cache written only by upsert_walkin_customer; it is display-only
    and filtering on it silently omits customers. Parity-test the median-gap
    logic against get_recall_context — the AI and the recall UI must not show
    two different numbers for one customer in front of the owner.
    app/data/audience.py is ALREADY WRITTEN (D-050) and app/data/ contains
    nothing else. It needs unit tests for its four filter_to_branch branches,
    not a rewrite.
  - F5: gate get_customer_insights with require(Capability.READ_CUSTOMERS)
    (OWNER + MANAGER) and label the branch in the card. Do NOT apply D-050's
    audience filter here — audience scope governs who gets MESSAGED, not what an
    owner may SEE. An owner is entitled to their whole org on a read.
  - F6: adopt the @tool envelope in NEW tools only. Do not retrofit the working
    ones — churn without benefit.
  - F7 is MECHANICAL. Split main.py into api/routes_*.py + deps.py. Assert every
    existing endpoint's path, method and response are unchanged, and keep
    _AI_ALLOWED_ROLES and _claim_or_429 applied to exactly the endpoints they
    are applied to today. This task is why no other session may run beside you.
  - F8: `progress` frames are emitted by the working layer, never by the model.
    A model narrating its own progress is a model that can lie about it. The
    engine's Progress port (doc 11 §1) is the producer for engine runs.

One commit per task ID. Report after F7 before starting F8.
```

---

### Session S10 — churned + festival finders, milestone M3 · **xhigh**

Wave W3. The festival seed is already generated, verified and applied — apply, don't author.

```
Read: opportunities/03-churned.md, opportunities/04-festival.md IN FULL,
opportunities/README.md §4, 08-opportunity-finder.md, doc 11 §2,
IMPLEMENTATION_PLAN.md §5 and §7 (G4).

Implement E7, E8, E9 and E10 — milestone M3. Follow §0 rules.

ai_07 and ai_10 ARE ALREADY APPLIED to production (09-drift.md:
CONFIRMED_PRESENT). Do not re-author them, do not hand-edit
ai_10_seed_festivals.sql — it is generated by `node
scripts/build_festival_seed.mjs` over docs/data/*.csv. 21 identities, 37 cited
instances, runway 2028-03-27. Verify against db-snapshot rather than assuming.

Non-negotiables:
  - New stages and finders register into PIPELINE / the finder registry per
    doc 11 §2. Adding a finder touches three files; adding a stage touches two.
    If you find yourself editing the driver, stop — you are doing it wrong.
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
  - E7's lifecycle work must read the ai_12 floor (wave W0), not ai_11's
    unfloored ratio. E8 (churned) gates on lifecycle state, so a spurious
    AT_RISK becomes a spurious win-back message.
  - No finder imports another finder.

You may NOT run alongside S9 — it is splitting main.py.
One commit per task ID.
```

---

### Session S11 — rulebook + capability inbox · **high**

Wave W3. This is what fills the values S12 reads. It has no code dependency on S5, so it can
start as soon as W0 clears.

```
Read: 09-data-contracts.md §10 IN FULL, IMPLEMENTATION_PLAN.md §8b, doc 11 §3,
salon-erp-base/CLAUDE.md.

Implement U5, U6, U7.

ai.salon_rulebook IS ALREADY LIVE with max_discount_pct smallint NOT NULL
DEFAULT 20 CHECK (0..40). Read its columns from db-snapshot/01-tables.md and
build the form against what exists — do not propose new columns without
STOPping to ask, because migrations are append-only.

Non-negotiables:
  - Doc 09 §10's four tiers are a UX decision, not a suggestion. Tier 1 is six
    fields on one screen. Everything else is behind "Advanced". A 20-field
    settings form does not get filled, and an unfilled rulebook means
    RULEBOOK_INCOMPLETE and an engine that never runs.
  - min_margin_floor_pct and the contact caps are NOT owner-editable and NOT on
    this screen. They are platform floors — the snapshot's own note on
    ai.salon_rulebook says they are deliberately absent for this reason. If an
    owner could lower the contact cap, one salon could degrade WhatsApp delivery
    for every other tenant on the shared number.
  - OWNER only, via require(Capability.EDIT_RULEBOOK). A MANAGER may not set
    discount policy.
  - U6 is an INBOX, not a form: two or three cards at a time, each showing its
    EVIDENCE and what it UNLOCKS. "We see no product sales in 90 days — do you
    sell retail?" plus "unlocks gift-with-purchase, which protects margin
    better than discounts." Evidence makes a wrong guess obviously wrong; the
    unlock line is why anyone answers at all.
  - HAS_RETAIL may now be genuinely resolvable — an inventory module went live
    with inventory_products.is_retail, inventory_stock.stock_type='retail' and
    inventory_settings.is_inventory_enabled. Resolve it per BRANCH off
    inventory_stock (branch-scoped), NOT off inventory_products (org-scoped).
    Report what you find; do NOT enable retail offer codes in this session —
    that is a menu change and it belongs to S12.
  - OWNER_CONFIRMED beats OBSERVED beats INFERRED. A later contradiction FLAGS,
    it never overwrites an owner's answer.
  - U7's stage_blockers strip deep-links to ServicesScreen. That link is how the
    cost-price column gets filled without anyone opening a spreadsheet.
  - VANILLA CSS.

If S8 is still open and also touching App.tsx, let S8 add both routes and only
fill your screens. One commit per task ID.
```

---

### Session S12 — LLM assignment, validation and metering · **xhigh**

Wave W4. The first session where a model's output can cost money — so it is also the session
that puts a meter on it.

```
Read: 08-opportunity-finder.md §6, §7 and §8, doc 11 §1 and §4,
00-principles.md, 09-data-contracts.md §9, IMPLEMENTATION_PLAN.md §5.

Implement F11, migration ai_13, and E11-E15. Follow §0 rules.

BLOCKING INPUT — do not invent these. Read EXECUTION_GUIDE §6 first; some have
been answered since the plan was written and one has CHANGED SHAPE:
  - max_discount_pct: ANSWERED. Live in ai.salon_rulebook, DEFAULT 20,
    CHECK (0..40). Read it, do not ask.
  - min_margin_floor_pct: OPEN, and it has no home in code. The snapshot says
    it lives in services/rules/, and app/services/ contains only compute,
    narration and semantic. You must create services/rules/. STOP and ask for
    the value.
  - Commission model: THE CONTRACT IN DOC 08 §7 DOES NOT MATCH THE SCHEMA.
    `commission_model` does not exist in any table. What shipped is
    public.staff_salary_rules.rules JSONB — per STAFF MEMBER, effective-dated,
    insert-only history — consumed by
    app/services/compute/commission_calc.py. So COMMISSION_FRICTION cannot be
    one branch-level boolean: a bill can carry lines from several stylists on
    different structures. STOP AND ASK how to resolve it before implementing.
  - salon_settings.discount_policy ('SALON_ABSORBS' | 'PRO_RATA') and
    base_proration are LIVE and doc 08 §7 predates them. They bear directly on
    the margin computation. STOP and ask which is authoritative.

F11 + ai_13 — metering, per doc 11 §4.
  You CANNOT reuse public.claim_ai_usage. Evidence, from the snapshot:
    - it takes limits as parameters but derives user and org FROM THE SESSION,
      and the scheduled path has no user by design (I4 — tenant comes from
      enumeration, never request input);
    - release_ai_usage is restricted to "the calling user, the current org, a
      matching kind, and the last 10 minutes", and an engine run can exceed 10
      minutes, so a refund would silently fail;
    - public.ai_usage_ledger has RLS enabled and NO policy, so the engine
      cannot INSERT directly and must go through a SECDEF writer.
  Re-verify all three with `python scripts/snapshot_db.py --check` and by
  quoting 03-functions.md before writing ai_13. Then:
    - Meter port + UserMeter (interactive, owner's quota) and ServiceMeter
      (scheduled, org-level engine budget, user_id NULL). SEPARATE CEILINGS —
      one pool means a weekly scan eats the chat allowance, and chat is what
      the owner notices.
    - RESERVE-then-COMMIT, with the reservation taken immediately before the
      first kind=="llm" stage, derived from Stage.kind and not hardcoded. Most
      runs correctly NO_ACTION at preflight and must bill NOTHING.
    - Refusal ends the run NO_ACTION / BUDGET_EXHAUSTED — a first-class
      outcome with a reason code, never a partial send.
    - Record prompt_id, prompt_version, token counts and est_cost_paise on
      every llm run_steps row. prompt_version is a COLUMN, not a comment: it
      is how a copy regression gets bisected.

Non-negotiables:
  - THE MENU IS PRE-FILTERED IN SQL BEFORE THE CALL. The model chooses from a
    validated list; it never names an offer. Both capability axes apply —
    requires_salon_capabilities AND requires_customer_traits.
  - THE MARGIN FLOOR IS A HARD VETO, NEVER A WEIGHT. Inside a score, a
    high-uplift customer can carry a margin-destroying discount to a positive
    total. Below the floor the candidate is dead.
  - COGS has two possible sources now and they disagree in reliability:
    catalog_items.cost_price (nullable) and the inventory module
    (inventory_service_recipes.quantity_consumed x inventory_products.
    cost_price, which is NOT NULL DEFAULT 0). A cost_price of 0 computes a 100%
    margin and makes the margin veto a silent no-op — the worst possible
    failure of the most important veto. Treat 0 as MISSING, set
    used_assumed_cogs, and STOP and ask which source is authoritative.
  - NO LLM RETRY LOOP on content. E12 walks the ranked candidates top-down and
    the first one passing EVERY filter wins. None pass, that customer is
    dropped with a reason. All dropped is NO_ACTION / NO_VALID_PLAY, and that
    is a SUCCESS. One re-parse on a schema-validation failure is allowed and is
    a different thing; a malformed batch fails 8 customers, never the run.
  - The model must be told explicitly that proposing nothing is acceptable.
    Left unsaid, it will always invent something.
  - E15's linter REJECTS any digit not present in the validated play facts. On
    failure, fall back to a deterministic f-string. This is the
    hallucinated-number guard and it is the last thing between a model and a
    customer's phone. app/services/narration/linter.py already exists from A4 —
    read it and reuse it rather than writing a second one.
  - A play that cannot be expressed in an APPROVED template is invalid. NEVER
    generate a template. The five approved cards are the whole vocabulary.
  - E13 runs AFTER ranking, not inside it: mechanism variety, depth
    non-escalation, day jitter, holdback. Holdback must be deterministic —
    hash(customer_id || period_key), same input same assignment, forever. Use
    the Clock port, never date.today().
  - Prompt block order IS the cost model. Block 1 stable (a module-level
    constant, never an f-string), block 2 semi-stable, block 3 volatile. No
    timestamp, run_id or period_key above block 3.
  - Ship the `recording` adapter's captured fixtures for this session's prompts
    (doc 11 §1). Every later test replays them at zero token cost, and it is
    the only way E15's copy gets a regression test.
  - AI_OPPORTUNITIES_ENABLED stays FALSE.

One commit per task ID. Report before E15.
```

---

### Session S13 — dispatch and attribution, milestone M5 · **xhigh**

Wave W5. **The first session that can send a real message to a real customer.** Slowest, most
careful.

```
Read: 08-opportunity-finder.md §10 and §11, 09-data-contracts.md §7, doc 11 §3,
WHATSAPP_MESSAGE_DESIGN.md, IMPLEMENTATION_PLAN.md §5 and §8b.

Implement E19, E20, E21, E22 and U8 — milestone M5. Follow §0 rules.

Non-negotiables:
  - THE BRIDGE REJECTS SERVICE_KEY WITH 403 (whatsappController.js:449-451).
    Dispatch happens inside the owner's approve request, using THEIR JWT. A
    background worker cannot send. This is not a limitation to work around; it
    is the control.
  - require(Capability.APPROVE_PROPOSAL) and require(
    Capability.DISPATCH_CAMPAIGN) — both OWNER-only. A MANAGER may not approve
    and may not dispatch, and the refusal must be NOT_PERMITTED with a sentence,
    never an empty result (D-048).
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
  - ai.resolve_offer_token ALREADY EXISTS and is already granted to anon
    (11-security.md). Read it before writing E20's route — it is Mode C, the
    token IS the authorisation, and first_opened_at is set once. Do not write a
    second resolver.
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
    at 30 minutes. Use the ServiceMeter, not the UserMeter (doc 11 §4).
  - AI_OPPORTUNITIES_ENABLED stays FALSE. Nothing sends until D4.

One commit per task ID. STOP and report after E19 before touching dispatch.
```

---

### Session S14′ — regular-due as B2, milestone M6 · **high**

Wave W5. Read the Phase 0 verdict before writing anything. It does **not** say what the
previous version of this session assumed.

```
Read: scripts/offer_lab/out/phase0_verdict.md IN FULL — note the FILENAME, it is
phase0_verdict.md and not verdict.md. Then opportunities/05-regular-due.md,
plans/workflow/regular_offer_planning/SELECTION_VALIDATION.md, and
EXECUTION_GUIDE §4.

THE VERDICT IS "REVISE", NOT "PASS". Its own recommendation (c) is: do NOT
promote pipeline.py into app/opportunities/finders/regular_due/. Track R1 as
originally written — "a move, not a rewrite" — IS CANCELLED. If you find
yourself copying shrinkage.py or uplift.py, stop: you are implementing the
thing that failed its validation 0/6.

Implement R1', R2, R3, R4 and R6' — milestone M6.

R1' — SHIP B2: days_since > 1.3 x the customer's OWN median gap. That is the
baseline the twelve-layer pipeline failed to beat in any of six archetypes.
Plus the three gates the verdict identifies as missing, WITHOUT WHICH B2
reproduces the same failures:
  1. INTERVAL_TOO_UNCERTAIN — suppress when the customer's own gap dispersion
     is high. Its absence is why regularity_index adaptivity FAILED:
     UNISEX_CHAOTIC selected 26 against BARBER_TIGHT's 17 at equal population,
     the opposite of the required direction. regularity_index is computed for
     reporting only today (D-011); this gate is what makes it load-bearing.
  2. NO_NATURAL_CADENCE — an explicit acyclic-clientele detector. SEASONAL_
     BRIDAL selected 21 at V5 instead of abstaining. A gap model applied to
     clientele with no cadence at all is confident nonsense.
  3. NO platform-level prior borrowing. AT ALL. Contamination was measured at
     -19.7% gap bias and a 6.0x selected ratio: UNSAFE_AT_CURRENT_SCALE. The
     customer's own history only; refuse below a minimum gap count.

R3 — populate ai.ranking_features from the first run, even though the model
shipping is a one-liner. FEATURES CANNOT BE RECONSTRUCTED LATER as they were at
send time. A month not logged is a month of training data that does not exist,
and that log is the ONLY route back to B3. This task is now the whole
justification for shipping B2 rather than nothing.

R4 — the V0-V2 refusal assertions become permanent regression tests, extended
with the two new abstention cases: an acyclic clientele must abstain, and a
high-dispersion customer must be suppressed. A zero-customer branch must
REFUSE, forever, and a test is what keeps that true.

R6' — write the RE-TEST GATE into opportunities/05-regular-due.md §10: the
conditions under which B3 is attempted again. At minimum: >=6 months and >=40
repeat customers on a single branch, and enough salons per salon_type that
same-segment borrowing is not contamination. State it as a threshold, not an
aspiration.

R5 (hysteresis) IS CANCELLED. It was conditional on stability < 0.30 and there
is no evidence for adding complexity to the ranking path of a one-liner.

Non-negotiables:
  - PHASE 0 WAS SYNTHETIC-ONLY. Gap-bias calibration and donation rate are NOT
    MEASURED — they are unknowns, not passes. Say so wherever this finder
    reports confidence. B2 needs no such calibration, which is a further
    argument for it.
  - Every branch is STAGE_0_MANUAL_ONLY today. This finder will correctly
    produce NO_ACTION on all ten. That is the gate working, not a bug — do not
    weaken the maturity thresholds to make it emit something.
  - The owner-facing copy must claim only what B2 computes: "Priya usually comes
    every 4 weeks and it's been 6." True, checkable, and not a prediction.
  - Register into PIPELINE and the finder registry per doc 11 §2. No finder
    imports another finder.

One commit per task ID.
```

---

### Session S15 — deploy and schedule · **high**

Wave W6. Last. Nothing here is written until a human has run the pipeline by hand.

```
Read: IMPLEMENTATION_PLAN.md §9, 01-system-topology.md,
02-identity-and-data-access.md, doc 11 §4.

Implement D1-D4.

OWNER ACTIONS REQUIRED FIRST — report these and STOP:
  1. gcloud services enable cloudscheduler.googleapis.com --project salonos-500214
     Re-verify: this was the only GCP API not enabled as of 2026-08-08.
  2. AI_DATABASE_URL in Secret Manager. It MUST be a SEPARATE connection string
     for the ai_gateway role. Reusing DATABASE_URL runs the gateway as the
     session service's role and defeats the entire isolation design (G2).

Non-negotiables:
  - Add config to cloudbuild.yaml AND deploy.sh. The two already drift
    (deploy.sh:31 omits GEMINI_IMAGE_MODEL) — note it, do not fix it here.
  - D2 asserts SUPABASE_SERVICE_KEY appears NOWHERE in the orchestrator env or
    source. Its ABSENCE is the control. Make it a CI grep, not a review item —
    a review catches it once, a grep catches it forever. Note that
    test_no_service_role_key was RED on 2026-08-25 because of
    attendance_router.py:239; wave W0 fixed it, and this task is what stops it
    regressing a third time.
  - D2 also asserts the doc 11 §5 properties in CI: the import allowlist, the
    MANAGER-holds-no-money-capability test, and dry_run writing zero rows.
  - Both feature flags default FALSE and are asserted so: AI_OPPORTUNITIES_
    ENABLED, and AI_ANALYST_ENABLED — which does not exist today. The analyst
    shipped wired into master routing with no flag at all (agent.py:260), so
    add it here and confirm the default.
  - D3: PROVIDE the gcloud commands in the README. DO NOT RUN THEM. Schedule
    ai-opportunity-scan at `0 2 * * 1` UTC = Monday 07:30 IST. IST has no DST,
    so this is stable forever. OIDC + roles/run.invoker, never an API key.
  - pg_cron: confirm ai_12 is applied before scheduling the lifecycle
    recompute. Nothing schedules it today; ai_11's unfloored ratio would
    otherwise rewrite spurious AT_RISK rows nightly instead of once.
  - D4 is a GATE. One branch, flag on for that branch only, end to end, with a
    human watching. Report before any wider enablement. Never schedule a
    pipeline a human has not run manually once.

One commit per task ID.
```

---

## 6. Still needed from the owner

Re-measured 2026-08-25. **Nothing blocks W0 or S5.** Items 3–6 are needed at S12.

| # | Item | Blocks | Status |
|---|---|---|---|
| 1 | ~~Festival dates~~ | — | **CLEARED.** 37 cited instances; `ai_07` + `ai_10` applied |
| 2 | ~~Submit the 5 templates~~ | — | **APPROVED by Meta**, incl. `booking.hivance.app/o/{{1}}`. `/` in a dynamic suffix is confirmed working — question closed |
| 3 | `max_discount_pct` | — | ✅ **SETTLED IN SCHEMA.** `ai.salon_rulebook.max_discount_pct smallint NOT NULL DEFAULT 20 CHECK (0..40)`. Do not re-ask |
| 4 | `min_margin_floor_pct` | **S12** | 🔴 **OPEN, and worse than open.** It is deliberately not a column — the snapshot says it belongs in `services/rules/`, and **`app/services/rules/` does not exist.** The engine's hardest veto has no value and no module |
| 5 | **Commission model** | **S12** | 🔴 **OPEN — and the contract changed.** `commission_model` exists nowhere. Commission shipped as `staff_salary_rules.rules` JSONB, **per staff member**, effective-dated. Doc 08 §7's branch-level `= 'GROSS_PERCENTAGE'` test cannot be implemented as written; a single bill can carry lines from stylists on different structures |
| 6 | **Which COGS source is authoritative** | **S12** | 🔴 **NEW.** Two now exist: `catalog_items.cost_price` (nullable) and `inventory_service_recipes × inventory_products.cost_price` (**`NOT NULL DEFAULT 0`**). A zero cost computes 100% margin and turns the margin veto into a silent no-op |
| 7 | **Discount absorption policy** | **S12** | 🟠 **NEW, probably already answered.** `salon_settings.discount_policy ∈ {SALON_ABSORBS, PRO_RATA}` plus `base_proration` are live from migration 032, and doc 08 §7 predates them. Confirm which the margin computation must respect |
| 8 | `gcloud services enable cloudscheduler.googleapis.com` | S15 | **OPEN — one command**, as of the 2026-08-08 check. Re-verify at S15 |
| 9 | `AI_DATABASE_URL` secret | S15 (F1 locally sooner) | **OPEN.** Must be a *separate* connection string for `ai_gateway`; reusing `DATABASE_URL` defeats G2 |
| 10 | **Inventory authorization** | S12 reads its COGS | 🔴 **NEW.** `adjust_inventory_stock` is SECDEF and `anon`-executable with no membership check ([W0.5](#w05--the-inventory-modules-cross-tenant-write--flag-then-decide)) |
| 11 | Panchang source for muhurat season | nothing | **OPEN, non-blocking.** `MUHURAT_SEASON` exists with zero instances; the builder reports it every run |

**GCP is provisioned** (verified 2026-08-08): project `salonos-500214`, Cloud Run live, three
Cloud Build triggers on push to `main`, Vertex + Secret Manager + Artifact Registry enabled, 16
secrets present. **No new service is needed** — items 8 and 9 are the whole gap.

### The four in red, in one paragraph

They are all the same shape: **the margin veto has no inputs it can trust.** No floor value, no
module to hold it, two disagreeing cost sources, one of which defaults to zero, and a write path
to that source that anon can reach. Doc 08 §7 calls margin "a veto, never a weight" and means
it — so S12 cannot be started honestly until items 4, 5, 6 and 10 are decided. **They are the
real critical path, and none of them is a coding problem.** Answering them takes an afternoon;
discovering them at S13 costs a real discount to a real customer.

---

## 7. Run order — six waves

**The rule: finish a wave before opening the next.** Within a wave, launch everything at once.
Waves exist because of file collisions and review load, not because the work is serial.

**Twelve sessions, six waves, never more than two at once.** Two is not timidity — it is the
collision limit (four sessions write `app/opportunities/` and must serialise) and the review
limit (one person reviewing three `xhigh` diffs reviews none of them properly).

```
WAVE W0  (do now)   W0-A migrations + snapshot   ‖  W0-B service_role fix
WAVE W1             S9  foundation + F10 + main.py split  ‖  S-INV inventory authz   ──▶ M1
WAVE W2             S5  engine core + runtime  ── alone, the keystone                ──▶ M2
WAVE W3             S10 churned + festival      ‖  S8  proposal UI                   ──▶ M3
WAVE W4             S12 LLM assignment + metering ‖ S11 rulebook + capability inbox
WAVE W5             S13 dispatch + attribution   ‖  S14′ regular-due as B2        ──▶ M5, M6
WAVE W6             S15 deploy + Scheduler
```

Each wave pairs **one Python session with one non-colliding session** — a migration, a React
screen, or a different package. That is the pattern; it is not a coincidence.

### Why each wave boundary exists

| Boundary | Reason it cannot be collapsed |
|---|---|
| W0 → W1 | A session starting on a red suite cannot tell its own regressions from inherited ones. And `ai_12` must precede anything that reads `ai.customer_lifecycle` |
| W1 → W2 | **S5's E3/E4 need F4's recency and gap modules**, and **S5's E18 adds a route to the `main.py` F7 is splitting.** Both were backwards in the original plan |
| W2 → W3 | S10 writes `app/opportunities/` and S8 renders the proposal S5 produces. Without a real proposal shape, S8 is guesswork |
| W3 → W4 | S12 writes `app/opportunities/`, which S10 is still in |
| W4 → W5 | S13 dispatches what S12 validated. Sending an unvalidated offer is the one irreversible mistake in the build |
| W5 → W6 | Never schedule a pipeline before a human has run it once by hand (D4) |

### Safe to run in parallel, and why

| Pair | Why it is safe |
|---|---|
| W0-A ‖ W0-B | W0-A is `docs/migrations/` + `db-snapshot/`; W0-B is `gemini-orchestrator/app/` |
| S9 ‖ S-INV | S9 is Python; S-INV is one SQL file. **Order the snapshot commits** — S-INV commits its own diff after S9 lands |
| S10 ‖ S8 | S10 is Python finders, S8 is `salon-erp-base/src/` |
| S12 ‖ S11 | S12 is Python, S11 is React. S12 reads `salon_rulebook` **defaults**, which already exist live, so it does not wait on S11's screen |
| S13 ‖ S14′ | Different subpackages: `approval/attribution` vs `finders/regular_due/` |

### Never in parallel

- **Anything with W0-A or S-INV** other than their listed partner — they commit snapshot diffs,
  and two sessions regenerating `db-snapshot/` produce a conflict in a generated file.
- **Anything with S9** — it splits `main.py` into `api/routes_*.py`.
- **Any two sessions writing `app/opportunities/`** — S5, S10, S12, S14′ all do.
- **S8 with S11** — both touch `App.tsx` routing. They are deliberately in different waves.

### Never in parallel

- **Anything with W0** — it edits the test suite every other session is judged against.
- **S9 with S10, S12 or S13** — S9 splits `main.py` into `api/routes_*.py`; the others add
  routes. Merge conflict in the file every request passes through.
- **Any two sessions writing `app/opportunities/`** — S5, S10, S12, S14′ all do. Serialise them.
- **S11 with S8** if both touch `App.tsx` routing. If you must overlap, have S8 add both routes
  and S11 only fill its screen.

### The auto-deploy consideration

Three Cloud Build triggers fire on push to `main` (`deploy-gemini-orchestrator`,
`deploy-salon-erp-base`, `deploy-auth-bridge`). Sessions reach production as they commit.

**The flag discipline this relies on does not exist yet.** Neither `AI_OPPORTUNITIES_ENABLED`
nor `AI_ANALYST_ENABLED` appears anywhere in the repo — the analyst shipped wired into master
routing unflagged (`agent.py:260`), contrary to the instruction it was given. So S5 **creates**
the pattern rather than copying it, and S15's D2 asserts both defaults in CI. Until then, treat
every engine commit as live and keep the routes out of the nav.

---

## 8. Cost control

What actually moves the bill, in order:

1. **Fresh session per track.** The single biggest lever. A session that has re-read the same
   design three times is paying for context, not code.
2. **The docs are the handoff.** Every prompt above starts with a read list. That is cheaper
   than re-deriving, and more accurate.
3. **The `recording` adapter** ([doc 11 §1](11-engine-runtime.md#four-adapter-sets-one-core)).
   Capture each prompt's real exchange once; every later test replays it for free. Without it,
   testing S12's copy means paying for tokens on every CI run — which in practice means it does
   not get tested.
4. **Reserve-then-commit metering.** Most engine runs correctly do nothing. Billing a quota unit
   for a `STAGE_0_MANUAL_ONLY` no-op both wastes money and makes the usage ledger useless for
   the question it exists to answer.
5. **Generate what is data.** `ai_10_seed_festivals.sql` is built by
   `scripts/build_festival_seed.mjs` from cited CSVs, and the script *refuses to emit* an
   uncited row. A guessed Diwali date is a wrong campaign for every customer of every salon
   simultaneously.
6. **Opus only for judgment.** Interpreting a failed gate, reading the Phase 0 verdict, deciding
   the four red items in §6, reviewing migrations before they apply. Those are decisions. Typing
   SQL is not.

**Where NOT to economise:** S5 and S13. S5 sets the runtime every later session works inside; a
wrong seam there is paid for five times. S13 is the first session that can send a real message
to a real customer.

---

## 9. Drift control — why these sessions can't wander

Six mechanisms, in decreasing order of how much work they do:

| Mechanism | What it stops |
|---|---|
| **`tests/test_architecture.py`** | Layering violations, `AgentTool(`, bare `SET`, service-role key, unregistered tools. Walks the AST — review misses these reliably. **It caught the attendance regression; nobody else did.** |
| **`db-snapshot/` + `--check`** | Reasoning about the database from memory or from migration files. It caught 11 undocumented tables and 123 columns. Newer than the plan, so most prompts above did not previously mention it |
| **§0 rule 1: no independent architectural decisions** | The default failure mode of a capable model on a large plan: filling a gap plausibly instead of asking |
| **Declared `Stage.reasons` + generated fixtures** ([doc 11 §2](11-engine-runtime.md#what-declaring-reasons-buys)) | A gate that silently drops people with no reason code — invisible in exactly the funnel the owner is reading |
| **`CAPABILITY_ROLES` as a table with a test** | A money-facing capability quietly acquiring MANAGER |
| **[DECISIONS.md](DECISIONS.md) + its reversal index** | Re-litigating a settled decision in session 6 because the reasoning was in session 2's context |
| **One commit per task ID** | An unreviewable batch, and an unbisectable history |

**Prefer a mechanical refusal to a documented gate wherever the check can be automated.**
Festival dates used to be a STOP GATE and are now enforced by a build script that cannot emit an
uncited date — strictly better, because a gate relies on a session choosing to stop.

**What to watch for in a Sonnet session:** it will occasionally reach for a plausible default
instead of stopping. The §0 rules exist for exactly that. If it invents a threshold, that is a
session bug, not a plan bug — correct it and continue. **And check its claims against the
snapshot, not against its summary:** three of the four blockers in §3 were invisible in every
document and visible in one `--check`.
