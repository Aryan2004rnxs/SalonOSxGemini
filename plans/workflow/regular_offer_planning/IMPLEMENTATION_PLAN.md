# Regular Offer Planning — Implementation Plan (Phase 1, OWNER-only)

**Status:** Ready to implement. Architecture decisions are LOCKED (see §0).
**Executing agent:** Claude Sonnet 5, under the rules in §0.1.
**Author of decisions:** the repo owner (Shantanu). Anything not decided here must be escalated, never guessed.

---

## §0 — Rules of engagement

### §0.1 Constraints on the executing agent (READ FIRST, RE-READ BEFORE EACH TASK)

1. **No independent architectural decisions.** Every table name, column name, enum value, endpoint path, threshold, and file path in this document is fixed. If something you need is not specified here, **STOP and ask**. Do not invent a reasonable default.
2. **No scope expansion.** Implement only what is in §7's task list. Do not add features, do not "while I'm here" refactor, do not touch the existing interactive copilot (`gemini-orchestrator/app/agent.py`, `app/tools/`), do not touch `services/whatsapp-bridge` except where §7.T12 explicitly says to.
3. **`STOP GATE` markers are blocking.** Where this document says `STOP GATE`, you must halt, report what you found, and wait for a human answer. Do not proceed past a STOP GATE on your own judgment.
4. **Never guess a contract you can read.** If you need the exact shape of an existing function, template, or endpoint, open the file and read it. If reading it leaves ambiguity, that is a STOP GATE.
5. **The model never does arithmetic.** Every rupee, percentage, count, and date in this system is computed in SQL or Python. An LLM may *choose among* validated options and *write prose*. It may never produce a number that reaches the owner or a customer unvalidated. This is non-negotiable and is the single most important rule in this document.
6. **No new secrets, no new external APIs.** No weather API, no competitor scraping, no third-party calendar service. Phase 1 uses only the existing Supabase Postgres, Vertex AI, and the existing WhatsApp bridge.
7. **One task per commit.** Each task in §7 is a separate commit with the task ID in the message. Do not batch.
8. **Migrations are append-only and never edited after being reported as applied.** If a migration needs a fix, write a new one.
9. **Report honestly.** If a test fails, say so with the output. If you skipped something, say so. If you could not verify a claim in this document against the code, say so.

### §0.2 What this feature is

A weekly (and owner-invokable) background pipeline that:
1. decides whether this branch should run a retention offer at all (deterministic gates),
2. filters the customer base to a qualified list (deterministic SQL),
3. asks an LLM to choose **1–3 offer "plays"** from a pre-filtered, salon-legal menu,
4. validates every play against hard margin/policy/template constraints in code,
5. assigns customers to plays deterministically,
6. presents one proposal to the **OWNER only** for approve / edit / reject,
7. on approval, creates real `public.active_campaigns` + `public.campaign_offers` rows and dispatches through the existing WhatsApp bridge.

**Out of scope for Phase 1:** festival offer workflow, churned/win-back workflow, weather inputs, competitor inputs, non-OWNER access, autonomous sending without approval, per-customer LLM scoring, retail/GWP offers, referral offers, loyalty offers, subscription offers.

---

## §1 — LOCKED architecture decisions (do not re-litigate)

| # | Decision | Rationale |
|---|---|---|
| D1 | All AI state lives in a new Postgres schema **`ai`**. Nothing new goes in `public`. | Isolation, and it lets us keep the schema off the public API entirely. |
| D2 | The `ai` schema is **NOT added to Supabase "Exposed schemas."** PostgREST cannot reach it. | Strongest possible boundary: a client-side query mistake cannot leak AI state, because there is no route to it. RLS is still enabled as defence-in-depth (D4). |
| D3 | All owner-facing reads/writes of `ai` data go through **new REST endpoints on `gemini-orchestrator`**, which verify the Supabase JWT and require `role = 'OWNER'`. | One door. Reuses the existing, already-correct JWT verification in `gemini-orchestrator/app/auth.py`. |
| D4 | RLS is **ENABLED** on every `ai` table, with a policy for `authenticated` keyed on org match + OWNER, and a permissive policy for the `ai_worker` role. | Costs nothing now; means that if `ai` is ever exposed by mistake, it fails closed. |
| D5 | The background worker connects to Postgres as a **dedicated role `ai_worker`** via `DATABASE_URL`, not with the Supabase service-role key. | The worker's tenant authority is the `ai.runs` row it claimed, never a client-supplied id. No new service-role blast radius. |
| D6 | **Two LLM calls per run**, not five agents. Call A = Strategist (choose plays). Call B = Copywriter (fill template variables). Everything else — context assembly, filtering, margin validation, template validation, customer assignment, projections, the UX hook line — is **deterministic code**. | See §2. A model that computes margins will eventually get one wrong, and a wrong margin is real money. Also: 2 calls/run is ~₹1–2 and scales to 1500 branches; 5 agents × per-customer scoring does not. |
| D7 | LLM calls use **`google.genai.Client(vertexai=True)` with `response_schema`** — direct structured output. **ADK is NOT used for this pipeline.** No `Runner`, no `SessionService`, no `MemoryService`. | Batch work wants reproducibility, not emergent recall. Precedent already in repo: `gemini-orchestrator/app/tools/imagegen.py:47-62`. ADK stays for the interactive copilot only. |
| D8 | Model: `gemini-2.5-flash` for both calls, via env `AI_OFFERS_MODEL` (default `gemini-2.5-flash`). | Matches existing orchestrator config. No escalation to Pro in Phase 1. |
| D9 | Job queue is a **claim/lease table in Postgres** (`ai.runs`), drained by Cloud Scheduler → orchestrator. **No Cloud Tasks, no Temporal/DBOS/Inngest in Phase 1.** | Mirrors the already-proven `public.claim_due_reminders` pattern the team understands. Cloud Tasks is a purely additive upgrade later (queue table stays). |
| D10 | The human-approval pause is a **DB state machine across two independent invocations**, never a suspended in-process workflow. | Cloud Run runs `min-instances=0` and CPU is throttled outside a request; there is no process to suspend. The `ai.proposals` row IS the suspended continuation. |
| D11 | pg_cron is used **only for pure-SQL maintenance** (lease reaping, log pruning). It never triggers the pipeline. | `pg_net` is not installed, so Postgres cannot make HTTP calls. Cloud Scheduler is the only viable trigger. |
| D12 | Identity: **org-scoped agent identity, branch-scoped runs.** Every `ai.runs` row has `branch_id NOT NULL`. | Blast radius of a bad proposal stays at one branch; every hot index leads with `branch_id`. |
| D13 | Every run's **rulebook is snapshotted onto the run row** as JSONB. | "Why did it propose that?" must be answerable months later even after the owner edits the rulebook. No separate history table needed. |
| D14 | The feedback loop **never appends free text to a prompt.** Owner rejections produce *proposed rulebook edits* that the owner must approve. | This is the memory-poisoning and unbounded-growth guard. See §6.4. |

---

## §2 — Why 2 LLM calls, not 5 agents (the pipeline shape)

`plans/agents.md` and `plans/workflow/regular_offer_planning/plan.md` specify five agents. Four of them are not agents:

| Proposed agent | What it actually is | Where it lives in this plan |
|---|---|---|
| Service & Context Agent | A materialization job. It has no decisions to make; it computes numbers from `public`. | §4 Stage 1, pure SQL → `ai.salon_briefing`, `ai.customer_features` |
| Offer Constraint Agent | A validator. Margin/commission/discount-cap checks are arithmetic with a fixed rule set. An LLM here is a liability. | §4 Stage 5, pure Python (`validator.py`) |
| Template Verification Agent | A linter against **one** Meta-approved template with fixed positional variables. There is nothing to reason about. | §4 Stage 6, pure Python (`template.py`) |
| UX Agent | A formatter. "7 Clients • ₹5,000 Potential" is a f-string over validated numbers. | §4 Stage 7, pure Python |
| Offer Planner Agent | **A genuine judgment call.** Which play fits this salon's situation, this week, given a menu of legal options. | **LLM Call A** |
| — | Writing the message a human will read. | **LLM Call B** |

**The scaling insight that makes this cheap:** do **not** generate per-customer offers with an LLM. Generate **1–3 plays** (offer type + parameters + target cohort), then assign customers to plays with SQL. The owner still sees a per-customer table; the model saw ~5 cohort summaries, not 1,200 customer records. This is the difference between ~6k input tokens per run and ~300k.

**The retry loop is bounded and mechanical.** If the validator rejects a play, Call A is re-invoked **at most once** with the machine-generated violation list appended. Second failure → the play is dropped. If all plays are dropped → the run ends as `NO_ACTION` with the reasons logged. There is no open-ended agent negotiation.

---

## §3 — Data reality: what exists, what does not

This is the most important section for avoiding wasted work. An audit of the live schema was performed. **Do not assume anything in `plans/offers.md` or `advanced_salon_factors.md` exists in the database.** Several documented inputs do not.

### §3.1 USABLE — exists and is trustworthy

| Input | Source | Note |
|---|---|---|
| Customer identity | `public.customers.phone_number` (NOT NULL), `.full_name` (nullable) | **No `email` column on customers.** Phone is stored bare-10-digit by `upsert_walkin_customer`, but legacy rows hold `+91…`. **Normalize both forms.** |
| Marketing consent | `public.customers.accepts_marketing BOOLEAN DEFAULT TRUE` | STOP handling is live in `services/whatsapp-bridge/controllers/whatsappController.js` (`OPT_OUT_PATTERN`). No `opted_out_at` timestamp exists. |
| Birthday | `public.customers.birth_month SMALLINT`, `.birth_day SMALLINT`, `.birth_year SMALLINT` | The old `dob DATE` was dropped. All nullable. |
| Visit history / gaps | `public.invoices` filtered `status = 'COMPLETED'`, grouped by `(created_at AT TIME ZONE tz)::date` | **Reference implementation already exists** — read `public.get_recall_context` in `salon-erp-base/docs/migrations/020_recall_context.sql:200-215` and reuse its exact logic (median of `LEAD()` gaps). |
| Visit count | `public.salon_visit_days(customer_id, org_id, timezone)` | Migration 021. **Reuse this function; do not re-derive** or search and recall will disagree. |
| Timezone | `public.org_timezone(p_org_id, p_branch_id)` | Migration 021. **Always use this helper**, never hardcode IST. |
| Capacity | `public.branch_booking_settings.max_concurrent_bookings` (DEFAULT 2, CHECK 1–50) | This is the ONLY capacity number. See §3.3. |
| Operating hours | `public.branch_operating_hours` (0=Sun, multiple rows/day = split shifts), `branch_hour_overrides`, `branch_closures` + `public.is_branch_closed_on()` | |
| Catalog | `public.catalog_items` — `type catalog_type ('SERVICE','PRODUCT')`, `default_price`, `duration_minutes`, `category` (CHECK: HAIR/COLOUR/SKIN/NAILS/GROOMING), `is_active`, `branch_id` | **`branch_id IS NULL` means org-wide.** Every query must be `(branch_id IS NULL OR branch_id = $1)`. |
| Money | `public.invoices` (`subtotal_amount`, `discount_amount`, `total_amount`, `status`), `public.invoice_line_items` (`catalog_item_id` nullable, `item_name` snapshot, `staff_user_id` nullable, `unit_price`, `line_discount_amount`, `commission_earned`) | `invoice_status` enum = `('COMPLETED','CANCELLED','REFUNDED','DRAFT')`. **Every revenue/visit query MUST exclude `DRAFT`, `CANCELLED`, `REFUNDED`.** |
| Offer attribution | `public.invoices.applied_campaign_offer_id` → `campaign_offers.id`, `public.appointments.intended_campaign_offer_id` | Real FKs. **These are the only trustworthy attribution links.** |
| Campaign primitives | `public.active_campaigns` (+ `target_customer_ids UUID[]`), `public.campaign_offers` (`discount_type` enum `('PERCENTAGE','FLAT')`, `discount_value`), `public.offer_services` | Portal read path already exists: `public.get_public_offers()` (migration 009). |
| Message wallet | `public.branches.message_wallet_balance INTEGER DEFAULT 300`; RPCs `public.decrement_message_wallet`, `public.refund_message_wallet` (service_role only) | No top-up path, no ledger. |
| Notifications | `public.app_notifications` — `user_id NOT NULL` (one row per user, **no broadcast row**), `category notification_category ('SYSTEM','APPROVAL_REQUEST','ALERT','MARKETING')`, `action_data JSONB`. **No INSERT policy** — creation is SECURITY DEFINER / service-role only. | |

### §3.2 MISSING — must be captured in the rulebook or dropped

| Required by the plan docs | Reality | Phase 1 resolution |
|---|---|---|
| Weather forecast | **Does not exist.** No integration, no column. | **DROPPED from Phase 1.** `ai.salon_briefing.weather_signal JSONB` is created NULL-able and left NULL. Do not add an API. |
| Festival calendar | **Does not exist.** Only `branch_closures.closure_type = 'HOLIDAY'` and free-text `branch_hour_overrides.reason`. | Seed a static `ai.festival_calendar` (§5.10) for 2026-08 → 2027-12. Owner marks importance per branch. |
| Anniversary date | **Does not exist.** No column anywhere. | **DROPPED.** Filter 3 uses birthday only. Note it in the UI copy. |
| Commission model (`FLAT_SALARY` / `GROSS_PERCENTAGE` / `TIERED`) | **Does not exist.** These strings appear only in `plans/*.md`. What exists: `memberships.base_salary`, `catalog_items.default_commission_percent` (never written by any UI, defaults 0.00), `invoice_line_items.commission_earned` (client-computed ₹ amount). | Captured in `ai.salon_rulebook.commission_model` + `.commission_rate_pct`. **Owner must set it.** Until set, the rulebook is incomplete and the run halts (§4 Stage 0). |
| Service COGS | Column `catalog_items.cost_price` **exists but has NO write path in any UI.** Effectively always NULL. | `ai.salon_rulebook.assumed_service_margin_pct` (default 60) is used for any service with NULL `cost_price`. The proposal UI must show which services used the assumption. |
| Per-staff roster / shifts | **Does not exist.** No `staff_schedule`, `roster`, `staff_availability`. Only retrospective `attendance_logs` punches. | Capacity is branch-level only (§3.3). No staff-aware offers in Phase 1. |
| Staff ↔ service qualification | **Does not exist.** | Not used. |
| Chair count as capacity | `branch_booking_settings.chair_count` exists but migration 002a explicitly documents it as **DISPLAY ONLY** — "Chairs are the wrong capacity unit: 6 chairs with 2 stylists on shift is a capacity of 2, not 6." | **MUST NOT be used for capacity.** Use `max_concurrent_bookings`. |
| Retail inventory / GWP | **No inventory table of any kind.** `catalog_type` has a `'PRODUCT'` value but nothing in the codebase ever inserts or reads it. | All retail/GWP/sample offer types are marked ineligible in `ai.offer_catalog` via `requires_capabilities`. |
| Pricing tier (BUDGET/MID/LUXURY) | **Does not exist.** `salon_type` is `('MENS','WOMENS','UNISEX')` — a segment flag, not a price band. `subscription_tier` is Hivance billing. | `ai.salon_rulebook.pricing_tier` — owner sets it; default derived from AOV with the derivation logged. |
| Salon age / date established | **Does not exist.** `organizations.created_at` is the Hivance signup date. | Proxy = `MIN(invoices.created_at)` for the branch, labelled `trading_history_days`. Do not call it salon age. |
| NPS / satisfaction / rating | **Does not exist per customer.** `salon_profiles.google_rating` is a cached branch-level Google aggregate. | All referral offer types ineligible (they trigger on NPS). |
| Referral tracking, loyalty points | **Do not exist.** | Ineligible in `ai.offer_catalog`. |
| Per-recipient campaign send state | `active_campaigns.target_customer_ids` is a `UUID[]` with no per-recipient status. `campaign_delivery_logs` has **no FK to `campaign_offers`** — only free-text `campaign_type` / `offer_details`. | `ai.proposal_targets` becomes the per-recipient state table. Write `campaign_delivery_logs` too, for backward compatibility with `CustomersPage.tsx`. |

### §3.3 The capacity model — read this before writing Stage 2

Occupancy is **not** derivable from chairs or staff. The real model, from `public.get_branch_availability` (current version is **migration 019**, not 003 — 003's 3-arg overload was DROPped):

- Slot grid step = `branch_booking_settings.slot_interval_minutes`
- Slot length = `p_duration_minutes ?? default_service_duration_minutes ?? 30`, **plus `buffer_minutes`**
- A slot is FULL when `count(*) >= max_concurrent_bookings`, counting appointments where `public.appointment_occupies_slot(status)` is true (`SCHEDULED`, `ARRIVED`, `COMPLETED`) and the time ranges overlap.

So: **capacity for a day = (number of slots derivable from operating hours) × `max_concurrent_bookings`**, and occupancy = occupied slot-units ÷ capacity. Compute this in SQL. Reuse `public.get_branch_availability` where you can rather than reimplementing the gating cascade.

### §3.4 Known landmines

1. **`public.customers.last_visit_date` is a cache, not truth.** It is written only by `public.upsert_walkin_customer` (migration 018) when `p_stamp_visit = TRUE`. It is silently wrong for any invoice not created through `NewWalkInPage`, and for all pre-018 history. **Derive recency from `invoices`. Use this column for display only, never for filtering.**
2. **`structre.md` is stale** (dated before all 22 migrations). It lacks `appointments` entirely and lists only 3 `invoice_status` values. **Do not treat an absence in `structre.md` as evidence.** The authoritative sources are `salonos_schema.sql` + `docs/migrations/*.sql`.
3. **Duplicate migration `021`.** Both `021_customer_search.sql` and `021_overdue_alert_autoclear.sql` exist. This is a pre-existing problem — see §7.T0.
4. **`appointments.services` is untyped JSONB.** The trigger defensively checks `jsonb_typeof(services) = 'array'` because non-array values exist in production. Never assume a key is present; tolerate the legacy key `duration_mins` alongside `duration_minutes`.
5. **`active_campaigns.branch_id` is nullable in practice** (the retro-fit `ALTER` added it nullable even though fresh-install DDL says NOT NULL). Migration 009 treats NULL as org-wide: `(ac.branch_id IS NULL OR ac.branch_id = $1)`. Do the same.
6. **The WhatsApp 250-recipient ceiling.** `WHATSAPP_MESSAGE_DESIGN.md` §11: on an unverified number the tier cap is 250 unique recipients per rolling 24h **shared across all tenants**. `ai.salon_rulebook.max_recipients_per_run` defaults to **40** and is hard-capped at 100 in code.

---

## §4 — The pipeline, stage by stage

One run = one `ai.runs` row = one branch = one `period_key`. Stages execute in order in a single Cloud Run request. Each stage writes an `ai.run_steps` row before and after. Any stage may terminate the run with `NO_ACTION` + a reason; that is a **success**, not a failure, and must be logged.

```
Stage 0  Preflight              SQL      rulebook complete? branch active? wallet > 0?
Stage 1  Materialize context    SQL      → ai.salon_briefing, ai.customer_features
Stage 2  Festival gate          SQL      T-17 collision → NO_ACTION
Stage 3  Occupancy gate         SQL      3-day predicted occupancy → HALT / RESTRICT / PROCEED
Stage 4  Customer filtering     SQL      6 filters + habituation → qualified cohorts
Stage 5  LLM Call A             Gemini   choose 1-3 plays from the legal menu
Stage 6  Validate + assign      Python   margin/policy/template checks; assign customers; project revenue
         └─ on failure: ONE retry of Stage 5 with violations, then drop the play
Stage 7  LLM Call B             Gemini   write template variables per surviving play
Stage 8  Persist proposal       SQL      ai.proposals + plays + targets; status AWAITING_APPROVAL
Stage 9  Notify owner           SQL      one app_notifications row per OWNER in the org
--- run ends; process exits ---
--- later, owner acts (separate request) ---
Stage A  Approve                SQL      create public.active_campaigns + campaign_offers + offer_services
Stage B  Dispatch               HTTP     existing whatsapp-bridge campaign endpoint
Stage C  Measure (deferred)     SQL      ai.outcome_ledger — table created now, job in Phase 2
```

### Stage 0 — Preflight (SQL)

Terminate `NO_ACTION` with the given reason code if:
- `ai.salon_rulebook` row missing or `is_complete = FALSE` → `RULEBOOK_INCOMPLETE`
- `branches.is_active = FALSE` or `organizations.is_active = FALSE` → `TENANT_INACTIVE`
- `branches.enable_whatsapp = FALSE` → `MESSAGING_DISABLED`
- `branches.message_wallet_balance < 10` → `WALLET_LOW`
- an `ai.proposals` row for this branch is already in `('AWAITING_APPROVAL','APPROVED','DISPATCHING')` → `PROPOSAL_PENDING`
- last `ai.proposals` row for this branch with `status = 'DISPATCHED'` has `dispatched_at > now() - (rulebook.min_days_between_campaigns || ' days')::interval` → `COOLDOWN_ACTIVE`

**Rulebook completeness** means these are non-NULL: `commission_model`, `pricing_tier`, `assumed_service_margin_pct`, `max_discount_pct`, `min_margin_floor_pct`. The owner sets these once in a settings screen (§7.T11).

### Stage 1 — Materialize context (SQL)

Refresh **for this branch only** (never globally):
- `ai.salon_briefing` — one row, upserted. See §5.3 for the exact columns.
- `ai.customer_features` — one row per customer in this branch. Delete-then-insert within the transaction, or upsert on `(branch_id, customer_id)`.

All derivations use `public.org_timezone(org_id, branch_id)`. All money/visit aggregates filter `invoices.status = 'COMPLETED'`.

### Stage 2 — Festival gate (SQL)

```
next_major := earliest ai.festival_calendar row where
                festival_date >= today_local
                AND effective_importance(branch_id, festival_code) = 'MAJOR'
IF next_major IS NOT NULL AND (next_major - today_local) <= rulebook.festival_blackout_days  -- default 17
  → NO_ACTION, reason FESTIVAL_BLACKOUT, log next_major and the day count
```

`effective_importance` = the branch's override in `ai.branch_festival_importance` if present, else `ai.festival_calendar.default_importance`.

Also check the **post-festival window**: if `today_local` is within `rulebook.post_festival_recovery_days` (default 7) **after** a MAJOR festival, do not halt — instead set `context_mode = 'POST_FESTIVAL_RECOVERY'`, which the Strategist prompt uses to bias toward repair/detox plays. Log it.

### Stage 3 — Occupancy gate (SQL — NOT an LLM call)

`plans/.../plan.md` calls this an "AI Occupancy Gate Decision." **It is deterministic SQL.** There is no judgment here, only arithmetic, and the plan document's own thresholds are the specification.

Compute predicted occupancy over the next 3 local days (§3.3). The plan document specifies `>= 80%` → HALT and `< 60%` → PROCEED, and **leaves 60–80% undefined.** That gap is closed here:

| Predicted 3-day occupancy | Action |
|---|---|
| `>= rulebook.occupancy_halt_pct` (default 80) | `NO_ACTION`, reason `OCCUPANCY_HIGH` |
| `>= rulebook.occupancy_restrict_pct` (default 60) and `< halt` | **PROCEED with `context_mode = 'MARGIN_PROTECT'`.** Only `mechanism_class` in `('ADDON_FREE','BUNDLE','THRESHOLD','UPGRADE')` is legal. All cash and percentage discounts are removed from the menu. |
| `< restrict` | PROCEED, `context_mode = 'FILL_CAPACITY'`, full eligible menu |

Additional guard: if total capacity for the next 3 days is 0 (branch closed, no operating hours) → `NO_ACTION`, reason `NO_CAPACITY`.

### Stage 4 — Customer filtering (SQL)

Run in this order against `ai.customer_features` for this branch. Each customer that is excluded gets its reason recorded in `ai.customer_features.suppression_reasons TEXT[]` so the owner UI can explain the funnel.

| # | Filter | Predicate | Reason code |
|---|---|---|---|
| 1 | Opt-out | `accepts_marketing = FALSE` | `OPTED_OUT` |
| 2 | No phone | `phone_normalized IS NULL` (fails 10-digit normalization) | `NO_VALID_PHONE` |
| 3 | Future booking | EXISTS appointment for this customer, `appointment_date >= today_local`, `status IN ('SCHEDULED','ARRIVED')` | `HAS_FUTURE_BOOKING` |
| 4 | Birthday soon | birthday (from `birth_month`/`birth_day`, ignoring year) falls within next 30 local days | `BIRTHDAY_WINDOW` |
| 5 | Recent visitor | `days_since_last_visit < rulebook.recent_visit_protection_days` (default 14) | `RECENT_VISITOR` |
| 6 | Point of no return | `days_since_last_visit >= rulebook.no_return_days` (default 180) | `CHURNED_OUT_OF_SCOPE` |
| 7 | Target window | NOT (`days_since_last_visit` BETWEEN `rulebook.target_window_min_days` (15) AND `rulebook.target_window_max_days` (100)) | `OUTSIDE_TARGET_WINDOW` |
| 8 | Compression floor | `days_since_last_visit < GREATEST(rulebook.compression_floor_days (25), 0.7 × customer_median_gap_days)` | `COMPRESSION_FLOOR` |
| 9 | Habituation | `sends_last_90d >= 2` AND `visits_without_preceding_send = 0` | `DISCOUNT_HABITUATED` → **not excluded; flagged.** Included in the proposal in a separate "needs your call" section, never auto-included in a play. |
| 10 | No name | `full_name IS NULL OR btrim(full_name) = ''` | `NO_NAME` — excluded, because the WhatsApp template requires a non-empty name variable. |

**Habituation derivation** (filter 9): `sends_last_90d` = count of `public.campaign_delivery_logs` rows for `(customer_id, org_id)` with `sent_at > now() - 90 days`. `visits_without_preceding_send` = count of COMPLETED-invoice visit days in the last 180 days that do **not** have a `campaign_delivery_logs` row for that customer within the preceding 14 days. This is coarse (see §3.2 — `campaign_delivery_logs` has no offer FK) and that is acceptable; it is a flag for a human, not an automated decision.

**Cohorting.** After filtering, bucket the qualified list into at most 5 cohorts on `(recency_band, value_band)`:
- `recency_band`: `DUE` (`recency_index` 0.9–1.3), `OVERDUE` (1.3–2.0), `SLIPPING` (> 2.0) where `recency_index = days_since_last_visit / NULLIF(customer_median_gap_days, 0)`, falling back to the branch median gap when the customer has < 2 gaps.
- `value_band`: `HIGH` (customer AOV ≥ 1.3 × branch AOV), `MID`, `LOW` (≤ 0.7 ×).
Keep only cohorts with `>= rulebook.min_cohort_size` (default 5). If the total qualified count `< rulebook.min_total_targets` (default 8) → `NO_ACTION`, reason `INSUFFICIENT_TARGETS`.

### Stage 5 — LLM Call A: Strategist

See §6.2 for the exact prompt layout and §6.5 for the response schema. Key constraints:
- The model receives **cohort summaries, never individual customer rows.**
- The model receives a **pre-filtered menu** of legal offer types (see below). It may only return codes from that menu. A code outside the menu is a validation failure, not an expansion of scope.
- The model receives no free-text history. Prior-run information arrives as aggregated priors (§6.3).

**Menu construction (deterministic, before the call):**
```
eligible = ai.offer_catalog
  WHERE is_enabled_globally
    AND requires_capabilities <@ branch_capabilities   -- computed in Stage 1
    AND code NOT IN (rulebook.forbidden_offer_codes)
    AND (context_mode <> 'MARGIN_PROTECT' OR mechanism_class IN ('ADDON_FREE','BUNDLE','THRESHOLD','UPGRADE'))
    AND min_data_maturity <= briefing.data_maturity
```
`branch_capabilities` is a `TEXT[]` computed in Stage 1 from real data — e.g. `HAS_RETAIL` is present only if a `catalog_items` row with `type = 'PRODUCT'` exists for the branch (per §3.2 it never will, so all GWP/sample offers drop out automatically). `HAS_NPS`, `HAS_LOYALTY`, `HAS_SUBSCRIPTION`, `HAS_STAFF_ROSTER` are never present in Phase 1.

### Stage 6 — Validate and assign (Python, deterministic)

For each returned play, in order. First failure records a violation and stops checking that play.

| Check | Rule |
|---|---|
| `offer_code` in menu | Else `VIOLATION_UNKNOWN_CODE` |
| `cohort_id` in the cohorts passed in | Else `VIOLATION_UNKNOWN_COHORT` |
| Service scope resolves | Every `service_id` exists, `is_active`, and `(branch_id IS NULL OR branch_id = run.branch_id)`. Non-empty when `mechanism_class` is service-specific. |
| Discount cap | For `DISCOUNT_PCT`: `discount_value <= rulebook.max_discount_pct`. For `DISCOUNT_CASH`: `discount_value <= rulebook.max_discount_pct/100 × min(scoped service price)`. |
| Margin floor | For each scoped service: `effective_margin_pct = (price − discount − cogs) / (price − discount)` where `cogs = COALESCE(cost_price, price × (1 − rulebook.assumed_service_margin_pct/100))`. Require `>= rulebook.min_margin_floor_pct`. Record `used_assumed_cogs = TRUE` when `cost_price` was NULL. |
| Commission protection | If `rulebook.commission_model = 'GROSS_PERCENTAGE'`, `mechanism_class IN ('DISCOUNT_CASH','DISCOUNT_PCT')` is **forbidden** → `VIOLATION_COMMISSION_FRICTION`. (This is the `advanced_salon_factors.md` §4 rule.) |
| Wallet | `target_count <= branches.message_wallet_balance` and `<= min(rulebook.max_recipients_per_run, 100)` |
| Template fit | See Stage 6b |
| Overlap | Two plays may not target the same customer. Resolve by play order; a customer belongs to the first play whose cohort contains them. |

**Stage 6b — Template fit.** `STOP GATE T-1`: before writing this check, open `services/whatsapp-bridge/controllers/whatsappController.js` (the `MESSAGE_TYPES` map, ~lines 163–192) and `WHATSAPP_MESSAGE_DESIGN.md` §8, and determine the **exact positional variable contract** of `hivance_salon_offer_v1`. Report the variable list, order, and any length limits. **Do not proceed until confirmed.** Reason: there is exactly one approved campaign template; every play's copy must fit its fixed slots, and `utils/messageFormat.js` enforces non-empty variables and a 100-char cap. If a play cannot be expressed in that template, it is invalid — the system does not invent templates.

**Retry:** if any play has violations, re-invoke Stage 5 **once**, appending a machine-generated block:
```
PREVIOUS ATTEMPT REJECTED. Fix these and return a new plan.
- play 1 (FLAT_DISCOUNT, cohort DUE_HIGH): VIOLATION_MARGIN_FLOOR — effective margin 41% < floor 55%
```
No prose, no negotiation. Second failure → drop the play. All plays dropped → `NO_ACTION`, reason `NO_VALID_PLAY`, with violations logged.

**Projection** (Python, from validated numbers only):
```
expected_uptake_pct  = COALESCE(prior for (offer_code, recency_band) from ai.outcome_ledger,
                                rulebook.default_uptake_pct)   -- default 12
projected_visits     = round(target_count × expected_uptake_pct / 100)
projected_revenue    = projected_visits × cohort_median_ticket × (1 − discount_fraction)
projected_margin     = projected_revenue × weighted_margin_pct
message_cost         = target_count   -- 1 wallet credit each
```
Every one of these is stored on `ai.proposal_plays` so the owner sees a number with a traceable derivation, and so §6.3's priors can be evaluated later.

### Stage 7 — LLM Call B: Copywriter

One call, all surviving plays at once. Input: the validated play facts (offer name, discount, service names, validity dates) + the exact template variable contract from STOP GATE T-1 + the salon's display name. Output: variable values per play, strictly typed and length-bounded (§6.5).

Then a **deterministic linter** (`template.py`): non-empty, within length caps, no unresolved placeholders, no currency symbol mismatches, no digits that do not appear in the validated play facts. **That last check is the hallucinated-number guard** — if the copy contains a number the validator did not produce, reject and fall back to a deterministic f-string template.

### Stage 8 — Persist proposal

Insert `ai.proposals` (status `AWAITING_APPROVAL`, `expires_at = now() + rulebook.proposal_ttl_hours` default 72), `ai.proposal_plays`, `ai.proposal_targets`. Snapshot the rulebook onto `ai.proposals.rulebook_snapshot` (D13).

### Stage 9 — Notify owner

Insert one `public.app_notifications` row **per OWNER membership in the org** (there is no broadcast row — see §3.1). `category = 'APPROVAL_REQUEST'`, `action_data = {"route":"/ai/offers","proposal_id":"<uuid>"}`. Title = the UX hook line, computed deterministically:
`"{n} clients • ₹{projected_revenue:,.0f} potential"`.

**Note:** `app_notifications` has no INSERT policy, so this must be done via a `SECURITY DEFINER` function — add `ai.notify_owners_of_proposal(p_proposal_id UUID)` with `SET search_path = public, pg_temp`, and grant EXECUTE to `ai_worker` only.

### Stage A — Approve (owner request)

Body: `{ included_target_ids: uuid[], play_edits: [{play_id, discount_value?}] }`.

1. Verify JWT, `role = 'OWNER'`, org matches the proposal.
2. Proposal must be `AWAITING_APPROVAL` and not expired.
3. **Re-run Stage 6 validation** on any edited play. An owner may lower a discount, never raise it above `rulebook.max_discount_pct`. Re-check the margin floor.
4. **Re-check the wallet** against the final included count (it may have been spent since the proposal was made).
5. Create real rows: one `public.active_campaigns` (with `branch_id` set, `target_customer_ids` = the included customers, `start_date` = today_local, `end_date` = today_local + `play.validity_days`), one `public.campaign_offers` per play, `public.offer_services` rows for scoped services. **This is what makes the offer visible on the booking portal via `get_public_offers` and attributable via `invoices.applied_campaign_offer_id`.**
6. Set `ai.proposals.status = 'APPROVED'`, store the created campaign/offer ids on `ai.proposal_plays`.
7. Enqueue an `ai.runs` row with `workflow_code = 'OFFER_DISPATCH'`.

### Stage B — Dispatch

`STOP GATE T-2`: open `services/whatsapp-bridge/routes/whatsapp.js` and `controllers/whatsappController.js` `handleSendBulkCampaign`, and report the **exact request contract** of `POST /api/whatsapp/campaign/send` — required body fields, auth path, and what it returns. **Do not proceed until confirmed.** Constraints already known: it is **JWT-only (403 for SERVICE_KEY)**, it runs `filterOptedInTargets` itself, it debits the wallet for the opted-in count, and it returns 200 immediately then loops in-process.

Because it is JWT-only, the dispatch cannot be performed by the background worker with a DB role. **Phase 1 decision: dispatch happens synchronously in the owner's approve request, using the owner's own JWT** — the same path `CustomersPage.tsx:781` already uses. The `OFFER_DISPATCH` run row then only records the outcome. If the bridge call fails, set `ai.proposals.status = 'DISPATCH_FAILED'` and surface it; the wallet refund is already the bridge's responsibility.

Also write `public.campaign_delivery_logs` rows (`campaign_type = 'AI_REGULAR_OFFER'`, `offer_details` = the play's short label) so existing UI continues to work.

### Stage C — Measure (table now, job in Phase 2)

Create `ai.outcome_ledger`. Do not build the population job in Phase 1. Do not build a control holdback in Phase 1.

---

## §5 — The `ai` schema (exact DDL)

Write these as **new files in a new folder**: `salon-erp-base/docs/migrations/ai/`. Use the `ai_NN_` prefix, not the numeric `public` sequence — this sidesteps the existing duplicate-`021` collision entirely (§3.4.3).

- `ai_01_schema_and_roles.sql`
- `ai_02_catalog_and_rulebook.sql`
- `ai_03_context_tables.sql`
- `ai_04_runs_and_proposals.sql`
- `ai_05_festival_calendar.sql`
- `ai_06_functions.sql`
- `ai_07_seed_offer_catalog.sql`
- `ai_08_seed_festivals.sql`
- `ai_09_cron.sql`

Every file must be idempotent (`IF NOT EXISTS`, `CREATE OR REPLACE`, `DROP POLICY IF EXISTS` before `CREATE POLICY`) and must open with a comment block explaining *why*, matching the house style of `docs/migrations/002d_rls_hardening.sql`.

### §5.1 Schema, role, grants (`ai_01`)

```sql
CREATE SCHEMA IF NOT EXISTS ai;

-- Dedicated runtime role. NOLOGIN + no BYPASSRLS: it is a grantee, not a superuser.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_worker') THEN
    CREATE ROLE ai_worker NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA ai TO ai_worker;

-- Deliberately NOT granted to anon/authenticated/service_role, and the schema is
-- NOT added to Supabase "Exposed schemas". PostgREST has no route here at all.
REVOKE ALL ON SCHEMA ai FROM PUBLIC;

-- Narrow read access to the public tables the pipeline needs. Enumerate explicitly;
-- never GRANT ... ON ALL TABLES IN SCHEMA public.
GRANT USAGE ON SCHEMA public TO ai_worker;
GRANT SELECT ON public.organizations, public.branches, public.memberships,
                public.customers, public.customer_notes,
                public.invoices, public.invoice_line_items, public.invoice_payments,
                public.appointments, public.catalog_items,
                public.branch_operating_hours, public.branch_hour_overrides,
                public.branch_closures, public.branch_booking_settings,
                public.salon_profiles, public.active_campaigns, public.campaign_offers,
                public.offer_services, public.campaign_delivery_logs
  TO ai_worker;

-- Writes into public are limited to exactly what Stage A and Stage B need.
GRANT INSERT ON public.active_campaigns, public.campaign_offers,
                public.offer_services, public.campaign_delivery_logs TO ai_worker;

GRANT EXECUTE ON FUNCTION public.org_timezone(UUID, UUID) TO ai_worker;
GRANT EXECUTE ON FUNCTION public.salon_visit_days(UUID, UUID, TEXT) TO ai_worker;
GRANT EXECUTE ON FUNCTION public.is_branch_closed_on(UUID, DATE) TO ai_worker;
```

`STOP GATE T-3`: verify each granted function's **exact signature** against `docs/functions.md` and the migrations before writing these GRANTs. A wrong signature makes the migration fail. Report the confirmed signatures.

**Every table below must have, appended after its definition:**
```sql
ALTER TABLE ai.<t> ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai.<t> TO ai_worker;
DROP POLICY IF EXISTS "<t>_worker_all" ON ai.<t>;
CREATE POLICY "<t>_worker_all" ON ai.<t> FOR ALL TO ai_worker USING (TRUE) WITH CHECK (TRUE);
-- Defence in depth: if `ai` is ever exposed, authenticated OWNERs see only their org.
DROP POLICY IF EXISTS "<t>_owner_read" ON ai.<t>;
CREATE POLICY "<t>_owner_read" ON ai.<t> FOR SELECT TO authenticated
  USING (org_id = public.current_org_id() AND public.current_role_name() = 'OWNER');
```
(Omit the `_owner_read` policy on global tables that have no `org_id`: `ai.offer_catalog`, `ai.festival_calendar`.)

### §5.2 Global offer catalog + per-salon rulebook (`ai_02`)

```sql
CREATE TYPE ai.mechanism_class AS ENUM (
  'DISCOUNT_CASH','DISCOUNT_PCT','ADDON_FREE','BUNDLE','YIELD_TIME','THRESHOLD',
  'PREPAID','GIFT','REFERRAL','LOYALTY','UPGRADE','SUBSCRIPTION','GAMIFIED','OTHER');

CREATE TABLE IF NOT EXISTS ai.offer_catalog (
  code              TEXT PRIMARY KEY,               -- e.g. 'FREE_SERVICE_ADDON'
  display_name      TEXT NOT NULL,
  definition        TEXT NOT NULL,
  core_purpose      TEXT NOT NULL,
  mechanism_class   ai.mechanism_class NOT NULL,
  cogs_risk         TEXT NOT NULL CHECK (cogs_risk  IN ('MINIMAL','VERY_LOW','LOW','MEDIUM','HIGH')),
  brand_risk        TEXT NOT NULL CHECK (brand_risk IN ('VERY_LOW','LOW','MEDIUM','HIGH')),
  tier_viability    JSONB NOT NULL,                 -- {"T1":"HIGH","T2":"MEDIUM","T3":"LOW","T4":"LOW"}
  requires_capabilities TEXT[] NOT NULL DEFAULT '{}',
  min_data_maturity TEXT NOT NULL DEFAULT 'BASIC' CHECK (min_data_maturity IN ('NONE','BASIC','ADVANCED')),
  is_enabled_globally BOOLEAN NOT NULL DEFAULT TRUE,
  notes             TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai.salon_rulebook (
  branch_id  UUID PRIMARY KEY REFERENCES public.branches(id) ON DELETE CASCADE,
  org_id     UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  version    INTEGER NOT NULL DEFAULT 1,
  is_complete BOOLEAN NOT NULL DEFAULT FALSE,

  -- MUST be set by the owner (Stage 0 halts otherwise)
  commission_model      TEXT CHECK (commission_model IN ('FLAT_SALARY','GROSS_PERCENTAGE','TIERED_COMMISSION')),
  commission_rate_pct   NUMERIC(5,2) CHECK (commission_rate_pct BETWEEN 0 AND 100),
  pricing_tier          TEXT CHECK (pricing_tier IN ('BUDGET','MID','LUXURY')),
  assumed_service_margin_pct NUMERIC(5,2) DEFAULT 60 CHECK (assumed_service_margin_pct BETWEEN 0 AND 100),
  max_discount_pct      NUMERIC(5,2) DEFAULT 20 CHECK (max_discount_pct BETWEEN 0 AND 60),
  min_margin_floor_pct  NUMERIC(5,2) DEFAULT 55 CHECK (min_margin_floor_pct BETWEEN 0 AND 100),

  -- Gates (defaults come from plan.md; owner may tighten)
  occupancy_halt_pct        NUMERIC(5,2) NOT NULL DEFAULT 80,
  occupancy_restrict_pct    NUMERIC(5,2) NOT NULL DEFAULT 60,
  festival_blackout_days    INTEGER NOT NULL DEFAULT 17,
  post_festival_recovery_days INTEGER NOT NULL DEFAULT 7,
  recent_visit_protection_days INTEGER NOT NULL DEFAULT 14,
  no_return_days            INTEGER NOT NULL DEFAULT 180,
  target_window_min_days    INTEGER NOT NULL DEFAULT 15,
  target_window_max_days    INTEGER NOT NULL DEFAULT 100,
  compression_floor_days    INTEGER NOT NULL DEFAULT 25,
  min_days_between_campaigns INTEGER NOT NULL DEFAULT 21,
  min_cohort_size           INTEGER NOT NULL DEFAULT 5,
  min_total_targets         INTEGER NOT NULL DEFAULT 8,
  max_recipients_per_run    INTEGER NOT NULL DEFAULT 40 CHECK (max_recipients_per_run BETWEEN 1 AND 100),
  max_plays_per_proposal    INTEGER NOT NULL DEFAULT 3 CHECK (max_plays_per_proposal BETWEEN 1 AND 3),
  default_uptake_pct        NUMERIC(5,2) NOT NULL DEFAULT 12,
  proposal_ttl_hours        INTEGER NOT NULL DEFAULT 72,

  forbidden_offer_codes  TEXT[] NOT NULL DEFAULT '{}',
  forbidden_service_ids  UUID[] NOT NULL DEFAULT '{}',
  never_discount_categories TEXT[] NOT NULL DEFAULT '{}',
  owner_notes            TEXT,                      -- shown to the model verbatim, max 1000 chars
  CONSTRAINT rulebook_owner_notes_len CHECK (owner_notes IS NULL OR length(owner_notes) <= 1000),
  CONSTRAINT rulebook_occupancy_order CHECK (occupancy_restrict_pct < occupancy_halt_pct),
  CONSTRAINT rulebook_window_order CHECK (target_window_min_days < target_window_max_days),

  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

A `BEFORE UPDATE` trigger increments `version` and stamps `updated_at`.

### §5.3 Context tables (`ai_03`)

```sql
CREATE TABLE IF NOT EXISTS ai.salon_briefing (
  branch_id UUID PRIMARY KEY REFERENCES public.branches(id) ON DELETE CASCADE,
  org_id    UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  timezone  TEXT NOT NULL,

  -- gate inputs (first-class because deterministic SQL reads them)
  occupancy_next_3d_pct   NUMERIC(5,2),
  capacity_next_3d_slots  INTEGER,
  booked_next_3d_slots    INTEGER,
  aov                     NUMERIC(10,2),
  median_ticket           NUMERIC(10,2),
  avg_dwell_minutes       NUMERIC(10,2),
  revenue_velocity        NUMERIC(10,2),      -- aov / avg_dwell_minutes
  branch_median_gap_days  NUMERIC(6,2),
  revenue_last_30d        NUMERIC(12,2),
  revenue_prev_30d        NUMERIC(12,2),
  active_customer_count   INTEGER,
  trading_history_days    INTEGER,            -- from MIN(invoices.created_at); NOT salon age
  data_maturity           TEXT NOT NULL CHECK (data_maturity IN ('NONE','BASIC','ADVANCED')),
  capabilities            TEXT[] NOT NULL DEFAULT '{}',
  message_wallet_balance  INTEGER,

  -- model-facing payload (prose-ish; see §6.2)
  payload                 JSONB NOT NULL,
  weather_signal          JSONB,              -- ALWAYS NULL in Phase 1; do not populate
  CONSTRAINT briefing_payload_is_object CHECK (jsonb_typeof(payload) = 'object')
);

CREATE TABLE IF NOT EXISTS ai.customer_features (
  branch_id   UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  org_id      UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  phone_normalized TEXT,                      -- bare 10 digits, or NULL if not normalizable
  display_name     TEXT,
  visit_count      INTEGER NOT NULL DEFAULT 0,
  lifetime_spend   NUMERIC(12,2) NOT NULL DEFAULT 0,
  customer_aov     NUMERIC(10,2),
  last_visit_date  DATE,                      -- DERIVED from invoices, NOT customers.last_visit_date
  days_since_last_visit INTEGER,
  customer_median_gap_days NUMERIC(6,2),
  interval_basis   TEXT CHECK (interval_basis IN ('CUSTOMER_MEDIAN','SINGLE_GAP','BRANCH_MEDIAN','FIRST_VISIT','NO_HISTORY')),
  recency_index    NUMERIC(6,3),
  recency_band     TEXT CHECK (recency_band IN ('EARLY','DUE','OVERDUE','SLIPPING','CHURNED')),
  value_band       TEXT CHECK (value_band  IN ('LOW','MID','HIGH')),
  top_service_id   UUID REFERENCES public.catalog_items(id) ON DELETE SET NULL,
  top_service_name TEXT,
  accepts_marketing BOOLEAN NOT NULL DEFAULT TRUE,
  has_future_booking BOOLEAN NOT NULL DEFAULT FALSE,
  birthday_within_30d BOOLEAN NOT NULL DEFAULT FALSE,
  sends_last_90d   INTEGER NOT NULL DEFAULT 0,
  visits_without_preceding_send INTEGER NOT NULL DEFAULT 0,
  is_habituated    BOOLEAN NOT NULL DEFAULT FALSE,
  is_qualified     BOOLEAN NOT NULL DEFAULT FALSE,
  suppression_reasons TEXT[] NOT NULL DEFAULT '{}',
  cohort_key       TEXT,                      -- e.g. 'OVERDUE_HIGH'; NULL if unqualified
  PRIMARY KEY (branch_id, customer_id)
);
CREATE INDEX IF NOT EXISTS idx_ai_cf_branch_qualified
  ON ai.customer_features (branch_id, cohort_key) WHERE is_qualified;
```

`interval_basis` mirrors `public.get_recall_context`'s vocabulary deliberately. **Note:** that function uses the **median** of gaps; `AI_CAMPAIGN_ENGINE.md` specifies the mean. **Use the median**, matching the existing shipped code, so the AI and the recall UI never disagree in front of the owner.

### §5.4 Runs, steps, proposals (`ai_04`)

```sql
CREATE TYPE ai.run_status AS ENUM ('QUEUED','RUNNING','SUCCEEDED','NO_ACTION','FAILED','CANCELLED');
CREATE TYPE ai.trigger_type AS ENUM ('SCHEDULE','INVOCATION','EVENT');
CREATE TYPE ai.proposal_status AS ENUM
  ('AWAITING_APPROVAL','APPROVED','DISPATCHING','DISPATCHED','DISPATCH_FAILED','REJECTED','EXPIRED','CANCELLED');

CREATE TABLE IF NOT EXISTS ai.runs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  branch_id     UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  workflow_code TEXT NOT NULL,                -- 'REGULAR_OFFER_PLANNING' | 'OFFER_DISPATCH'
  trigger_type  ai.trigger_type NOT NULL,
  triggered_by  UUID REFERENCES public.users(id) ON DELETE SET NULL,  -- NULL for SCHEDULE
  period_key    TEXT NOT NULL,                -- '2026-W33' for cron; 'manual-<uuid>' for invocation
  status        ai.run_status NOT NULL DEFAULT 'QUEUED',
  context_mode  TEXT,                         -- FILL_CAPACITY | MARGIN_PROTECT | POST_FESTIVAL_RECOVERY
  no_action_reason TEXT,
  error_text    TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL DEFAULT 3,
  worker_id     TEXT,
  lease_expires_at TIMESTAMPTZ,
  run_after     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotency: a retried scan can never double-enqueue the same branch/period.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_runs_idem
  ON ai.runs (branch_id, workflow_code, period_key);

-- At most one live run per branch per workflow.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_runs_one_live
  ON ai.runs (branch_id, workflow_code) WHERE status IN ('QUEUED','RUNNING');

CREATE INDEX IF NOT EXISTS idx_ai_runs_claimable
  ON ai.runs (run_after) WHERE status = 'QUEUED';

CREATE TABLE IF NOT EXISTS ai.run_steps (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id     UUID NOT NULL REFERENCES ai.runs(id) ON DELETE CASCADE,
  org_id     UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  stage      TEXT NOT NULL,                   -- 'STAGE_3_OCCUPANCY_GATE', 'LLM_A_STRATEGIST', ...
  outcome    TEXT NOT NULL CHECK (outcome IN ('OK','HALT','RETRY','FAIL')),
  detail     JSONB,                           -- decision inputs + outputs; NEVER raw PII lists
  model      TEXT,
  input_tokens INTEGER, output_tokens INTEGER,
  latency_ms INTEGER,
  prompt_sha256 TEXT,                         -- hash only, not the prompt
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_ai_run_steps_run ON ai.run_steps (run_id, started_at);

CREATE TABLE IF NOT EXISTS ai.proposals (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id      UUID NOT NULL REFERENCES ai.runs(id) ON DELETE CASCADE,
  org_id      UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  branch_id   UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  status      ai.proposal_status NOT NULL DEFAULT 'AWAITING_APPROVAL',
  context_mode TEXT NOT NULL,
  hook_line   TEXT NOT NULL,
  total_targets INTEGER NOT NULL,
  projected_visits INTEGER NOT NULL,
  projected_revenue NUMERIC(12,2) NOT NULL,
  projected_margin  NUMERIC(12,2) NOT NULL,
  message_cost_credits INTEGER NOT NULL,
  rulebook_snapshot JSONB NOT NULL,
  briefing_snapshot JSONB NOT NULL,
  funnel_snapshot   JSONB NOT NULL,           -- counts per suppression reason
  decided_by  UUID REFERENCES public.users(id) ON DELETE SET NULL,
  decided_at  TIMESTAMPTZ,
  rejection_reason TEXT,
  expires_at  TIMESTAMPTZ NOT NULL,
  dispatched_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_proposals_one_open
  ON ai.proposals (branch_id) WHERE status IN ('AWAITING_APPROVAL','APPROVED','DISPATCHING');

CREATE TABLE IF NOT EXISTS ai.proposal_plays (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id   UUID NOT NULL REFERENCES ai.proposals(id) ON DELETE CASCADE,
  org_id        UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  play_order    INTEGER NOT NULL,
  offer_code    TEXT NOT NULL REFERENCES ai.offer_catalog(code),
  cohort_key    TEXT NOT NULL,
  discount_type TEXT CHECK (discount_type IN ('PERCENTAGE','FLAT')),
  discount_value NUMERIC(10,2),
  service_ids   UUID[] NOT NULL DEFAULT '{}',
  validity_days INTEGER NOT NULL DEFAULT 7,
  rationale     TEXT NOT NULL,                -- model's reason, shown to owner
  template_vars JSONB NOT NULL,               -- Call B output, post-linter
  message_preview TEXT NOT NULL,              -- rendered, exactly what the customer sees
  target_count  INTEGER NOT NULL,
  expected_uptake_pct NUMERIC(5,2) NOT NULL,
  projected_visits INTEGER NOT NULL,
  projected_revenue NUMERIC(12,2) NOT NULL,
  weighted_margin_pct NUMERIC(5,2) NOT NULL,
  used_assumed_cogs BOOLEAN NOT NULL DEFAULT FALSE,
  validation_log JSONB NOT NULL DEFAULT '[]'::jsonb,
  was_edited_by_owner BOOLEAN NOT NULL DEFAULT FALSE,
  campaign_id   UUID REFERENCES public.active_campaigns(id) ON DELETE SET NULL,
  campaign_offer_id UUID REFERENCES public.campaign_offers(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (proposal_id, play_order)
);

CREATE TABLE IF NOT EXISTS ai.proposal_targets (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id UUID NOT NULL REFERENCES ai.proposals(id) ON DELETE CASCADE,
  play_id     UUID NOT NULL REFERENCES ai.proposal_plays(id) ON DELETE CASCADE,
  org_id      UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  phone_normalized TEXT NOT NULL,
  display_name TEXT NOT NULL,
  trigger_reason TEXT NOT NULL,               -- deterministic, e.g. 'Haircut due (35d, usual 28d)'
  needs_owner_call BOOLEAN NOT NULL DEFAULT FALSE,   -- habituation flag
  is_included  BOOLEAN NOT NULL DEFAULT TRUE,
  send_status  TEXT NOT NULL DEFAULT 'PENDING'
               CHECK (send_status IN ('PENDING','SENT','FAILED','SKIPPED','EXCLUDED_BY_OWNER')),
  send_error   TEXT,
  sent_at      TIMESTAMPTZ,
  idempotency_key TEXT NOT NULL,              -- sha256(proposal_id||customer_id)
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (proposal_id, customer_id)
);

CREATE TABLE IF NOT EXISTS ai.outcome_ledger (   -- created now, populated in Phase 2
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  play_id UUID REFERENCES ai.proposal_plays(id) ON DELETE SET NULL,
  offer_code TEXT NOT NULL,
  cohort_key TEXT NOT NULL,
  recency_band TEXT,
  targets_sent INTEGER NOT NULL DEFAULT 0,
  visits_within_window INTEGER NOT NULL DEFAULT 0,
  revenue_attributed NUMERIC(12,2) NOT NULL DEFAULT 0,
  redemptions INTEGER NOT NULL DEFAULT 0,       -- via invoices.applied_campaign_offer_id
  measured_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

### §5.5 Functions (`ai_06`)

- `ai.claim_runs(p_limit INTEGER, p_worker TEXT, p_lease_seconds INTEGER DEFAULT 600)` — returns claimed rows. **Must increment `attempts` at claim time, not at failure time** (a SIGKILLed Cloud Run instance never runs failure code, so failure-time increments let a crash-looping run retry forever). Pattern:
  ```sql
  WITH claimed AS (
    SELECT id FROM ai.runs
     WHERE status = 'QUEUED' AND run_after <= NOW() AND attempts < max_attempts
     ORDER BY run_after
     LIMIT GREATEST(COALESCE(p_limit,1),1)
     FOR UPDATE SKIP LOCKED
  )
  UPDATE ai.runs r SET status='RUNNING', attempts = r.attempts + 1,
         worker_id = p_worker, started_at = NOW(),
         lease_expires_at = NOW() + make_interval(secs => p_lease_seconds)
    FROM claimed WHERE r.id = claimed.id
  RETURNING r.*;
  ```
  The transaction commits immediately — **it must not stay open across the LLM calls**, or dead tuples accumulate and bloat the database.
- `ai.heartbeat_run(p_run_id UUID, p_lease_seconds INTEGER)` — called between stages to extend the lease.
- `ai.reap_expired_leases()` — returns `RUNNING` rows past `lease_expires_at` to `QUEUED` when `attempts < max_attempts`, else marks `FAILED` with `error_text = 'lease expired, max attempts exhausted'`.
- `ai.expire_stale_proposals()` — `AWAITING_APPROVAL` past `expires_at` → `EXPIRED`.
- `ai.enqueue_scheduled_runs(p_period_key TEXT)` — inserts `QUEUED` rows for every eligible branch, `ON CONFLICT (branch_id, workflow_code, period_key) DO NOTHING`. Eligibility: branch active, org active, `enable_whatsapp`, rulebook complete.
- `ai.notify_owners_of_proposal(p_proposal_id UUID)` — `SECURITY DEFINER`, `SET search_path = public, pg_temp`. Needed because `public.app_notifications` has no INSERT policy.

Every `SECURITY DEFINER` function **must** pin `search_path` (the house rule from `002d_rls_hardening.sql`) and must be `REVOKE`d from `PUBLIC` then granted only to `ai_worker`.

### §5.6 pg_cron (`ai_09`)

```sql
-- pg_cron here is PURE SQL ONLY. pg_net is not installed; Postgres cannot call HTTP.
SELECT cron.schedule('ai-reap-leases',      '*/5 * * * *',  $$SELECT ai.reap_expired_leases()$$);
SELECT cron.schedule('ai-expire-proposals', '17 * * * *',   $$SELECT ai.expire_stale_proposals()$$);
SELECT cron.schedule('ai-prune-run-steps',  '40 3 * * 0',
  $$DELETE FROM ai.run_steps WHERE started_at < NOW() - INTERVAL '90 days'$$);
```
Wrap each in the `BEGIN ... PERFORM cron.unschedule(...) EXCEPTION WHEN OTHERS THEN NULL; END;` idiom used by `012_appointment_lifecycle.sql`. Note `cron.timezone` defaults to GMT and pg_cron **queues** overlapping runs rather than skipping them — keep these jobs fast.

### §5.7 Seeds

`ai_07` seeds all 24 rows of `ai.offer_catalog` from `plans/offers.md`. Map each to a `mechanism_class` and `requires_capabilities`. Required mappings (these determine what the model can ever propose, so get them right):

| offers.md # | code | mechanism_class | requires_capabilities |
|---|---|---|---|
| 1 | `FLAT_CASH_DISCOUNT` | DISCOUNT_CASH | `{}` |
| 2 | `PERCENTAGE_DISCOUNT` | DISCOUNT_PCT | `{}` |
| 3 | `FREE_SERVICE_ADDON` | ADDON_FREE | `{}` |
| 4 | `OFF_PEAK_YIELD` | YIELD_TIME | `{}` |
| 5 | `BUNDLED_SUITE` | BUNDLE | `{}` |
| 6 | `MONTHLY_SUBSCRIPTION` | SUBSCRIPTION | `{HAS_SUBSCRIPTION}` |
| 7 | `REBOOKING_INCENTIVE` | THRESHOLD | `{}` |
| 8 | `DOUBLE_SIDED_REFERRAL` | REFERRAL | `{HAS_REFERRAL_TRACKING, HAS_NPS}` |
| 9 | `RETAIL_GWP` | GIFT | `{HAS_RETAIL}` |
| 10 | `TIERED_SPEND_THRESHOLD` | THRESHOLD | `{}` |
| 11 | `LAST_MINUTE_FLASH` | YIELD_TIME | `{}` |
| 12 | `BIRTHDAY_MILESTONE` | GIFT | `{}` — **but add to `is_enabled_globally = FALSE`**: birthday customers are excluded by Filter 4; this belongs to a separate workflow |
| 13 | `SINGLE_SIDED_REFERRAL` | REFERRAL | `{HAS_REFERRAL_TRACKING, HAS_NPS}` |
| 14 | `WINBACK_LAPSED` | DISCOUNT_CASH | `{}` — **`is_enabled_globally = FALSE`**: owned by the churned workflow |
| 15 | `FIRST_TIME_DISCOUNT` | DISCOUNT_PCT | `{}` — **`is_enabled_globally = FALSE`**: this workflow targets returning customers only |
| 16 | `QUANTITY_VOLUME` | BUNDLE | `{}` |
| 17 | `FREE_TRIAL_SAMPLE` | GIFT | `{HAS_RETAIL}` |
| 18 | `GROUP_PARTY` | BUNDLE | `{}` |
| 19 | `LOYALTY_POINTS` | LOYALTY | `{HAS_LOYALTY}` |
| 20 | `PREPAID_SERVICE_PASS` | PREPAID | `{HAS_PREPAID}` |
| 21 | `GIFT_CARD_BONUS` | PREPAID | `{HAS_GIFT_CARDS}` |
| 22 | `MYSTERY_OFFER` | GAMIFIED | `{}` |
| 23 | `UPGRADE_UPSELL` | UPGRADE | `{}` |
| 24 | `BOUNCE_BACK_VOUCHER` | THRESHOLD | `{}` |

Because §3.2 establishes that `HAS_RETAIL`, `HAS_NPS`, `HAS_REFERRAL_TRACKING`, `HAS_LOYALTY`, `HAS_SUBSCRIPTION`, `HAS_PREPAID`, `HAS_GIFT_CARDS` are **never** in `capabilities` in Phase 1, the real Phase 1 menu is ~11 codes. That is correct and intended — the model's action space is bounded by what the product can actually deliver.

`ai_08` seeds `ai.festival_calendar` for **2026-08-01 → 2027-12-31** for India. `STOP GATE T-4`: produce the list of festivals with dates and proposed `default_importance` (`MAJOR` / `MINOR`), and **get it confirmed before inserting.** Do not guess lunar-calendar dates. Suggested MAJOR set to validate: Diwali, Eid al-Fitr, Eid al-Adha, Christmas/New Year, Karwa Chauth, Raksha Bandhan (regional), Navratri/Durga Puja, Ganesh Chaturthi, Onam, Pongal, Gudi Padwa. Wedding season is a *range*, not a date — model it as `festival_kind = 'SEASON'` with `start_date`/`end_date`.

### §5.8 Festival calendar shape (`ai_05`)

```sql
CREATE TABLE IF NOT EXISTS ai.festival_calendar (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  festival_code TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  festival_kind TEXT NOT NULL CHECK (festival_kind IN ('DAY','SEASON')),
  festival_date DATE,                          -- for DAY
  start_date DATE, end_date DATE,              -- for SEASON
  country TEXT NOT NULL DEFAULT 'India',
  region  TEXT,                                -- NULL = national
  default_importance TEXT NOT NULL CHECK (default_importance IN ('MAJOR','MINOR')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fc_shape CHECK (
    (festival_kind = 'DAY'    AND festival_date IS NOT NULL AND start_date IS NULL) OR
    (festival_kind = 'SEASON' AND start_date IS NOT NULL AND end_date IS NOT NULL AND end_date >= start_date)),
  UNIQUE (festival_code, COALESCE(festival_date, start_date))
);

CREATE TABLE IF NOT EXISTS ai.branch_festival_importance (
  branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  org_id    UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  festival_code TEXT NOT NULL,
  importance TEXT NOT NULL CHECK (importance IN ('MAJOR','MINOR','IGNORE')),
  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (branch_id, festival_code)
);
```

---

## §6 — Context and memory architecture

This is the part most likely to be got wrong, so it is specified rather than left to judgment.

### §6.1 The principle: memory is COMPILED, not ACCUMULATED

**No run ever inherits another run's transcript.** There is no conversation. Every run rebuilds its entire context from source-of-truth tables at the moment it executes. The pipeline is a pure function of `(branch state, rulebook, catalog, priors)`.

Concretely, this means:
- **No ADK `SessionService`**, no chat threads, no `MemoryService`, no vector store, no embedding retrieval anywhere in this pipeline (D7).
- The `ai.run_steps` table is an **audit log for humans**, not an input to any future prompt. Nothing ever reads it back into a model.
- Growth is bounded by construction: the prompt size is a function of the number of cohorts (≤5) and menu entries (~11), not of how long the salon has been a customer. A branch on day 900 has the same prompt size as on day 30.

### §6.2 The three real memory tiers

| Tier | What it is | Where it lives | Written by | Read into prompt |
|---|---|---|---|---|
| **Semantic — the briefing** | Compiled facts about this salon right now: AOV, utilisation, margin topography, day-of-week index, top/bottom services | `ai.salon_briefing` (+ `ai.customer_features`) | Deterministic SQL, Stage 1, every run | Yes, fully. ~1.5k tokens. Recomputed, never appended to. |
| **Procedural — the rulebook** | The hard constraints. "Never discount COLOUR." "Max 15%." "Commission is gross percentage." | `ai.salon_rulebook` | The **owner**, through a settings screen. The model can never write it. | Yes, fully. ~600 tokens. |
| **Episodic — the priors** | What has actually worked: uptake rate per `(offer_code, recency_band)` | `ai.outcome_ledger`, consumed as **aggregated numbers** | Measurement job (Phase 2) | Only as a small table of numbers. **Never as narrative episodes.** |

Note what is deliberately absent: there is no tier for "things the AI concluded about this salon." That is the tier that rots, poisons, and grows without bound.

### §6.3 Prompt layout and cache ordering

Gemini implicit caching is on by default for 2.5 models and keys on a **stable prefix**. Cached input bills at ~1/10 of standard input. So ordering is not cosmetic — it is the cost model.

```
┌─ BLOCK 1 — STABLE (identical for every branch, every run) ─────────┐
│ role definition, the C1-C5 commitments, output contract,           │
│ the arithmetic prohibition, worked examples                        │
├─ BLOCK 2 — SEMI-STABLE (changes when the owner edits settings) ────┤
│ rulebook, eligible offer menu, service catalog with margin index   │
├─ BLOCK 3 — VOLATILE (changes every run) ──────────────────────────┤
│ context_mode, briefing numbers, cohort summaries, priors table,    │
│ (on retry only) the violation list                                 │
└────────────────────────────────────────────────────────────────────┘
```

**Hard rules for the executing agent:**
- Never put a timestamp, `run_id`, or `period_key` in Block 1 or 2. This is the single most common way to destroy a cache prefix.
- Block 1 must be a module-level constant string, not an f-string.
- Never reorder the offer menu run-to-run — sort by `code` so it is byte-stable.
- The existing interactive copilot has this bug today (`gemini-orchestrator/app/agent.py:129-163` appends per-user memory into the system instruction, so its prefix is not byte-stable). **Do not copy that pattern. Do not fix it either — out of scope.**

### §6.4 The feedback loop, and why it is NOT a growing prompt

`plan.md` §4.3 says a rejection "updates the salon's local AI context prompt." **Implemented literally, that is a defect**: it grows without bound, it lets one bad rejection permanently skew behaviour, and it is a memory-poisoning vector (a manipulated or mistaken rejection becomes a permanent instruction no one reviews).

The correct implementation, and the one to build:

1. Owner rejects or edits → the reason is stored **as structured data** on `ai.proposals.rejection_reason` and `ai.proposal_plays.was_edited_by_owner`, from a **fixed enum** of reasons, not free text:
   `TOO_DISCOUNTED`, `WRONG_SERVICE`, `WRONG_CUSTOMERS`, `BAD_TIMING`, `MESSAGE_TONE`, `TOO_MANY_RECIPIENTS`, `OTHER`.
2. Nothing is appended to any prompt.
3. A deterministic rule maps repeated signals to a **proposed rulebook change**, surfaced to the owner as a suggestion they must accept:
   - `TOO_DISCOUNTED` ×2 on the same `mechanism_class` → suggest lowering `max_discount_pct` by 5, or adding the code to `forbidden_offer_codes`.
   - `WRONG_SERVICE` ×2 on the same `category` → suggest adding it to `never_discount_categories`.
   - `TOO_MANY_RECIPIENTS` ×2 → suggest lowering `max_recipients_per_run`.
4. The owner accepts → the rulebook changes → `version` increments → subsequent runs are constrained differently, and the change is attributable to a human with a timestamp.

The only free-text channel into the model is `ai.salon_rulebook.owner_notes`, capped at 1000 characters, owner-authored, owner-editable, and included verbatim in Block 2. That is a deliberate, bounded, human-controlled aperture.

### §6.5 Response schemas (exact)

Both calls use `response_mime_type = "application/json"` with `response_schema`. **Never parse free text.**

**Call A — Strategist:**
```python
STRATEGIST_SCHEMA = {
  "type": "object",
  "required": ["plays", "reasoning_summary"],
  "properties": {
    "plays": {
      "type": "array", "minItems": 0, "maxItems": 3,
      "items": {
        "type": "object",
        "required": ["offer_code","cohort_key","rationale","validity_days"],
        "properties": {
          "offer_code":   {"type": "string"},   # MUST be from the supplied menu
          "cohort_key":   {"type": "string"},   # MUST be from the supplied cohorts
          "discount_type":{"type": "string", "enum": ["PERCENTAGE","FLAT","NONE"]},
          "discount_value":{"type": "number"},
          "service_ids":  {"type": "array", "items": {"type": "string"}},
          "validity_days":{"type": "integer"},
          "rationale":    {"type": "string"},   # <= 240 chars, shown to the owner
        }
      }
    },
    "reasoning_summary": {"type": "string"},    # <= 400 chars, stored in run_steps
    "no_action_reason":  {"type": "string"}     # set when plays is empty
  }
}
```
An empty `plays` array is a legitimate answer and must be handled as `NO_ACTION` / reason `MODEL_RECOMMENDS_NO_ACTION`. **The model must be told explicitly that proposing nothing is an acceptable and sometimes correct outcome** — otherwise it will always invent something.

**Call B — Copywriter:** shape depends on STOP GATE T-1's variable contract. It must be `{"plays":[{"play_order":int,"template_vars":{...}}]}` with each variable a plain string, length-capped per the template.

### §6.6 On "saving to Supabase is fundamentally wrong"

Partly right, and worth stating precisely because it changes what gets built.

What is genuinely wrong is **persisting a conversation transcript and replaying it as context.** That pattern degrades (measured, not theoretical — Chroma's context-rot study found *all 18* models tested, including Gemini 2.5 Flash, perform worse as input length grows, and that a ~300-token focused prompt beat a ~113k-token full-history prompt on the same task), it grows without bound, it poisons, and it destroys cache prefixes.

What is **not** wrong is Postgres as the storage medium. Anthropic's own memory-tool docs name "keys in a database" as a valid backing store; LangGraph explicitly recommends Postgres over in-memory checkpointers for durability. There is no published frontier-lab position against relational storage for agent state.

So the design above keeps Postgres and discards the transcript. Storage is Postgres; the *artifact* is compiled state, and context is *assembled* per run rather than replayed. That is the actual consensus, and it is what §6.1–§6.4 implement.

---

## §7 — Task list

Each task = one commit. Do not start a task until the previous one is reported and any STOP GATE in it is cleared.

| ID | Task | Deliverable | Gate |
|---|---|---|---|
| **T0** | **Resolve the duplicate migration `021`.** Both `021_customer_search.sql` and `021_overdue_alert_autoclear.sql` exist and are untracked. Determine from git history and the live DB which are applied. Report findings. **Do not rename or delete anything.** | A written report | **STOP GATE** — wait for a decision before T1 |
| **T1** | Verify every claim in §3.1 and §3.4 against the actual SQL. Report any discrepancy. Confirm the signatures for STOP GATE T-3. | A written report + confirmed signatures | **STOP GATE** |
| **T2** | `ai_01_schema_and_roles.sql` | migration | — |
| **T3** | `ai_02_catalog_and_rulebook.sql`, `ai_03_context_tables.sql` | migrations | — |
| **T4** | `ai_04_runs_and_proposals.sql` | migration | — |
| **T5** | `ai_05_festival_calendar.sql`, `ai_08_seed_festivals.sql` | migrations | **STOP GATE T-4** (festival dates) |
| **T6** | `ai_06_functions.sql`, `ai_09_cron.sql` | migrations | — |
| **T7** | `ai_07_seed_offer_catalog.sql` per §5.7's table | migration | — |
| **T8** | Extend `scripts/verify_migrations.mjs` (or add `scripts/verify_ai_schema.mjs` in the same style) to assert: schema exists, every table exists with RLS enabled, `ai` is NOT in exposed schemas, `ai_worker` has no grants on `public` beyond the enumerated list, all cron jobs registered. Read-only. | script + passing output | — |
| **T9** | **Python: context + gates.** New package `gemini-orchestrator/app/offers/`: `db.py` (asyncpg pool on `DATABASE_URL` as `ai_worker`), `briefing.py` (Stage 1), `gates.py` (Stages 0/2/3), `filters.py` (Stage 4). Pure functions, no LLM. Unit tests with a fixture branch. | code + tests | — |
| **T10** | **Python: LLM + validation.** `strategist.py` (Call A), `validator.py` (Stage 6), `template.py` (Stage 6b + linter), `copywriter.py` (Call B), `projection.py`. Prompt blocks per §6.3 with Block 1 as a module constant. | code + tests | **STOP GATE T-1** (template contract) |
| **T11** | **Python: orchestration + endpoints.** `runner.py` (stage sequencing, heartbeats, `ai.run_steps` writes) and new FastAPI routes in `app/main.py`: `POST /internal/ai/offers/scan` (OIDC), `POST /internal/ai/runs/drain` (OIDC), `POST /api/ai/offers/invoke`, `GET /api/ai/offers/proposal`, `POST /api/ai/offers/proposal/{id}/approve`, `POST /api/ai/offers/proposal/{id}/reject`, `GET /api/ai/offers/rulebook`, `PUT /api/ai/offers/rulebook`. **All `/api/ai/offers/*` require `role == 'OWNER'`** — add an explicit guard, do not rely on RLS. | code | — |
| **T12** | Stage A + Stage B wiring. Creating `public.active_campaigns`/`campaign_offers`/`offer_services`, then calling the bridge with the owner's JWT. | code | **STOP GATE T-2** (bridge contract) |
| **T13** | Deploy config: add `AI_OFFERS_MODEL`, `AI_OFFERS_ENABLED` (default `false`), `OIDC_AUDIENCE` to `cloudbuild.yaml` **and** `deploy.sh`. Note: `deploy.sh:31` currently omits `GEMINI_IMAGE_MODEL`, causing config drift between deploy paths — do not replicate that mistake, and do not fix the existing one. | config | — |
| **T14** | Cloud Scheduler jobs (OIDC, `roles/run.invoker`): `ai-offer-scan` at `0 2 * * 1` UTC (= Mon 07:30 IST; IST has no DST so this is stable), and `ai-run-drain` at `*/5 * * * *`. Provide the exact `gcloud` commands in `gemini-orchestrator/README.md`; **do not run them.** | docs | — |
| **T15** | **UI: rulebook settings screen.** New `salon-erp-base/src/pages/settings/OfferRulesScreen.tsx`. OWNER-only. Follow `salon-erp-base/CLAUDE.md`: **vanilla CSS / CSS Modules, no utility classes.** Calls the orchestrator, not PostgREST. | code | — |
| **T16** | **UI: proposal review screen.** New `salon-erp-base/src/pages/ai/OfferProposalPage.tsx` at route `/ai/offers`. Hook line, per-play cards with `message_preview`, per-customer table with `trigger_reason` and include/exclude toggles, a separate "needs your call" section for habituation flags, the funnel breakdown, and a visible warning wherever `used_assumed_cogs = TRUE`. Approve / Reject with the fixed reason enum. | code | — |
| **T17** | End-to-end test on ONE branch with `AI_OFFERS_ENABLED=true` for that branch only. Verify: cron enqueues, drain runs, proposal appears, notification fires, approve creates real campaign rows, dispatch sends, `NO_ACTION` paths all log a reason. | test report | **STOP GATE** — report before any wider enablement |

---

## §8 — Edge case register

Every one of these must be handled; several are the difference between working and embarrassing.

**Tenancy and identity**
1. A customer exists in two branches of one org (`customers` is unique on `(org_id, phone_number)`, and `branch_id` is a separate column). Dedupe per branch; never send the same person two branches' offers in one week.
2. `catalog_items.branch_id IS NULL` = org-wide. Every catalog query needs `(branch_id IS NULL OR branch_id = $1)`.
3. `active_campaigns.branch_id IS NULL` = org-wide (§3.4.5).
4. Owner belongs to multiple orgs — the JWT's `org_id` is authoritative; verify the proposal's `org_id` matches it on every endpoint.

**Time**
5. All "today", "next 3 days", and birthday windows are computed in the **branch's** timezone via `public.org_timezone`. The bridge runs UTC on Render; a naive `CURRENT_DATE` is off by up to 5h30m.
6. Birthdays wrap the year end (Dec 20 + 30 days). Compare on `(month, day)` with wraparound, not on a constructed date.
7. Feb 29 birthdays. `birth_day = 29 AND birth_month = 2` in a non-leap year → treat as Mar 1.
8. `period_key` must be ISO week (`2026-W33`), computed in IST, so a Monday-morning run lands in the right bucket.

**Data quality**
9. `full_name` NULL or whitespace → excluded (Filter 10), because the template variable cannot be empty.
10. Phone in `+91…` form → normalize to bare 10 digits; unparseable → excluded.
11. `customer_median_gap_days` NULL (first-time or single visit) → fall back to `briefing.branch_median_gap_days`, record `interval_basis = 'BRANCH_MEDIAN'`.
12. `cost_price` NULL on every scoped service → use `assumed_service_margin_pct`, set `used_assumed_cogs`, and surface it in the UI.
13. Division by zero: `recency_index` when `median_gap = 0`; `revenue_velocity` when `avg_dwell = 0`; occupancy when capacity = 0. Guard all three with `NULLIF`.
14. `appointments.services` is not an array (§3.4.4) → skip that row's duration, fall back to `default_service_duration_minutes`.
15. Branch has zero COMPLETED invoices → `data_maturity = 'NONE'`, `NO_ACTION` reason `INSUFFICIENT_HISTORY`.

**Concurrency and failure**
16. Two drain invocations overlap → `FOR UPDATE SKIP LOCKED` handles it; verify with a concurrent test.
17. The scan runs twice (Cloud Scheduler retry) → `uq_ai_runs_idem` handles it. Confirm `ON CONFLICT DO NOTHING`.
18. Worker SIGKILLed mid-run → lease expires, reaper requeues, `attempts` already incremented at claim time.
19. A run fails at Stage 7 after Stage 5 spent tokens → tokens are recorded per step; on retry, Stages 1–4 recompute (cheap) and Stage 5 re-runs (accepted cost). Do not attempt to resume mid-stage.
20. `max_attempts` exhausted → `FAILED`, no owner notification (do not spam an owner about our bug).
21. LLM returns valid JSON with an `offer_code` not in the menu → `VIOLATION_UNKNOWN_CODE`, retry once, then `NO_ACTION`.
22. LLM returns `plays: []` → `NO_ACTION`, reason `MODEL_RECOMMENDS_NO_ACTION`. **This is a success.**
23. Vertex 429/5xx → exponential backoff, 3 tries within the stage; then fail the run so the reaper retries later.

**Owner interaction**
24. Owner approves after `expires_at` → 409, reason `PROPOSAL_EXPIRED`.
25. Owner excludes so many targets that the count drops below `min_total_targets` → warn but allow; it is their salon.
26. Owner raises a discount above `max_discount_pct` → reject the edit with the specific cap. They change the rulebook if they want a higher cap.
27. Wallet was spent between propose and approve → re-check at approve; if short, reduce the recipient list to what the wallet allows and show it, or 402 if zero.
28. Two owners approve simultaneously → the `uq_ai_proposals_one_open` index plus a status-guarded `UPDATE ... WHERE status = 'AWAITING_APPROVAL'` makes the second a no-op. Return 409.
29. Owner rejects → `REJECTED`, cooldown does **not** apply (a rejection is not a send). But do not re-run before the next scheduled week.
30. Dispatch partially succeeds → per-target `send_status`; `DISPATCH_FAILED` only if zero sent.

**Messaging**
31. `admin_whatsapp_permissions.is_premium_enabled` defaults FALSE for every new branch, so a 403 `MESSAGING_NOT_ENABLED` from the bridge is **routine, not exotic.** Surface it as a setup prompt, not an error.
32. The 250-recipient shared tier ceiling (§3.4.6) → `max_recipients_per_run` default 40, hard-capped at 100.
33. Only one approved campaign template exists. If a play does not fit it, the play is invalid. **Never generate a new template.**
34. Template variables are capped at 100 chars and may not be empty (`utils/messageFormat.js`). Truncate on a word boundary, exactly as the existing helper does.

---

## §9 — Definition of done

- All migrations in `salon-erp-base/docs/migrations/ai/` apply cleanly to a fresh database **and** are idempotent on re-run.
- `scripts/verify_ai_schema.mjs` passes, including the assertion that `ai` is not an exposed schema.
- Unit tests cover: each of the 10 filters, each gate branch (including the 60–80% band), each validator violation, the template linter's hallucinated-number rejection, and the retry-then-drop path.
- A full end-to-end run on one real branch produces a proposal, an owner notification, and — on approval — real `active_campaigns` rows and delivered messages.
- Every `NO_ACTION` path writes an `ai.run_steps` row with a machine-readable reason. A silent no-op is a bug.
- `AI_OFFERS_ENABLED` defaults to `false`. Nothing runs for any tenant until a human flips it per branch.
- No file outside these paths is modified: `salon-erp-base/docs/migrations/ai/**`, `gemini-orchestrator/app/offers/**`, `gemini-orchestrator/app/main.py`, `gemini-orchestrator/cloudbuild.yaml`, `gemini-orchestrator/deploy.sh`, `gemini-orchestrator/README.md`, `gemini-orchestrator/requirements.txt`, `salon-erp-base/src/pages/settings/OfferRulesScreen.tsx`, `salon-erp-base/src/pages/ai/OfferProposalPage.tsx`, `salon-erp-base/src/App.tsx` (route only), `scripts/verify_ai_schema.mjs`.

---

## §10 — Open questions for the owner (answer before T5 / T10 / T12)

1. **Festival calendar** (blocks T5): confirm the MAJOR/MINOR split and the 2026–2027 dates. Lunar dates must not be guessed.
2. **`hivance_salon_offer_v1` variable contract** (blocks T10): the exact positional list. This constrains every message the system can ever send.
3. **Commission model per branch** (blocks first real run): what is it actually — flat salary, gross percentage, or tiered? For Texture/Trance specifically.
4. **`max_discount_pct` and `min_margin_floor_pct` defaults**: 20% and 55% are placeholders. Confirm or set.
5. **Dispatch path** (blocks T12): the bridge's campaign endpoint is JWT-only, so Phase 1 dispatches inside the owner's approve request. Accept, or should the bridge gain a service-key campaign path? (The latter is a security change and would need its own review.)
6. **Cooldown**: `min_days_between_campaigns` default 21 days. Confirm.
7. **Weekly cadence**: `plan.md` mentions "Mon 7:30 AM / Wed 7:30 PM Emergency". Phase 1 implements **Monday only**. Confirm the Wednesday emergency run is deferred.
