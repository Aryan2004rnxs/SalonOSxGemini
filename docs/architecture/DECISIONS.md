# Decision log

Every non-obvious architectural decision, why, and — where one exists — what it replaced.

**Why this file exists.** A reversal with no recorded reason gets re-litigated forever. The
next agent (or the next me) reads a design that looks needlessly complicated, "simplifies" it,
and reintroduces the bug the complexity was there to prevent. Entries marked **REVERSED** are
the most important ones in the file: they name a decision that was made, found wrong, and
changed. Do not re-adopt a reversed decision without reading its `Why reversed` line.

Dates are the date the decision was settled. Format: `D-NNN`, append-only, never renumber.

---

## How to add an entry

```
### D-0NN — <one-line decision>
**Date** · **Status:** ACTIVE | REVERSED | SUPERSEDED BY D-0NN · **Owner doc:** [nn](nn-….md)
**Decision.** What is now true.
**Alternative.** What was considered instead.
**Why.** The specific failure the chosen option prevents.
**Reversed/superseded from.** (only if applicable) What it replaced, and why that was wrong.
```

An entry with no named failure in **Why** is not a decision, it is a preference. Preferences
belong in [00-principles.md](00-principles.md) §naming, not here.

---

# 1 · Architecture shape

### D-001 — One master agent holding agent-tools; not a cron-first background worker
**2026-08-07** · ACTIVE · Owner doc: [01](01-system-topology.md), [05](05-master-agent.md)

**Decision.** The salon interacts with a single master `LlmAgent`. Specialists (analyst,
opportunity finder, image generation) are tools it calls. There is one conversational surface.

**Alternative.** The original plan: a weekly background pipeline that produces a proposal, with
the copilot as a separate unrelated chat.

**Why.** Two separate AI surfaces means two prompts, two memory stores, two failure modes, and
an owner who has to learn which box answers which question. The interactive path also gives the
engine something the cron path never could — a human in the loop at the moment of the decision,
which is invariant I2's cheapest possible implementation.

**Reversed from.** The plan's L0–L13 twelve-layer worker as *the* entry point. The **stages
survive unchanged**; what changed is who invokes them. See D-002.

---

### D-002 — The opportunity engine is a library with three callers, not an endpoint
**2026-08-07** · ACTIVE · Owner doc: [08](08-opportunity-finder.md)

**Decision.** `app/opportunities/` is pure Python: no FastAPI, no ADK, no SSE imports.
`engine.run(RunOptions)` is called by (a) a specialist sub-agent during a chat turn, (b) an HTTP handler
behind Cloud Scheduler OIDC, (c) a test.

**Alternative.** Wire the engine into the agent directly, and add a cron endpoint later.

**Why.** "Later" never has a seam to add it at. Making the engine unaware of its caller is what
makes the cron path a 30-line handler instead of a refactor — and it is the only reason the
finders are unit-testable without an LLM. Enforced by `test_opportunities_is_pure`
([10 §6](10-file-layout.md#6-teststest_architecturepy--the-anti-drift-guardrail)), not by
discipline.

---

### D-003 — No scratchpad component
**2026-08-07** · ACTIVE · Owner doc: [03](03-state-management.md)

**Decision.** No scratchpad is built. The three needs it would serve are already served: ADK's
invocation context carries tool results across a turn; the `ui_card` side channel carries large
payloads to the UI without passing through the model; ADK session state carries facts across
turns.

**Alternative.** A per-turn scratch buffer the model reads and writes.

**Why.** A model-writable scratchpad is a place for the model to record a number it computed
itself and later read back as fact — a direct route around invariant I1. The thing that
*looks* like a scratchpad in this design is the `ui_card` bypass, and its defining property is
that the model **cannot** read what it contains.

---

### D-004 — A typed `query_data` semantic layer; the model never writes SQL
**2026-08-07** · ACTIVE · Owner doc: [07 §3](07-analyst-agent.md#3-query_data--the-typed-semantic-layer)

**Decision.** The analyst emits a typed `QuerySpec` (entity, metrics, filters from an
allowlist, grouping, window). A compiler turns it into parameterised SQL and applies
`status = 'COMPLETED'` itself.

**Alternative (requested).** Give the AI direct read-only DB access scoped to the invoker.

**Why.** Read-only + RLS bounds *what* can be read, not *what can be believed*. A model writing
its own SQL will eventually omit `status = 'COMPLETED'` and report cancelled invoices as
revenue — with correct-looking arithmetic, under correct RLS, and no error anywhere. Making
that filter the compiler's job means it cannot be forgotten. The user's underlying ask —
"don't make me add a tool for every question" — is met by the spec's expressiveness, not by
raw SQL.

**Note.** This is the one place I pushed back on an explicit request. Recorded as such
deliberately: if the expressiveness ceiling becomes the real constraint in practice, extend the
spec, don't hand over SQL.

---

# 2 · Identity and data access

### D-005 — Claims injection over asyncpg, not an `ai_worker` service role, for the user path
**2026-08-07** · ACTIVE · Owner doc: [02](02-identity-and-data-access.md)

**Decision.** Mode A: inside one transaction, `SET LOCAL ROLE authenticated` then
`SELECT set_config('request.jwt.claims', $verified_claims, true)`. This replicates what
PostgREST does, so existing RLS policies and `current_org_id()` / `current_role_name()` work
unchanged against the `ai` schema without exposing it.

**Alternative.** Add `ai` to Supabase's Exposed schemas and query it over PostgREST with the
user's token.

**Why.** This is the direct answer to *"the AI works with the user token, but I want a separate
`ai` schema, which means the user needs access there — contradicting everything."* The
contradiction dissolves because **RLS-as-the-caller and PostgREST-reachability are two
different things.** Exposing the schema creates a browser-reachable URL for every AI table,
forever, for the sake of one server-side consumer. Claims injection gets the identity semantics
with no public route at all.

**Cost, stated plainly.** We are now responsible for a thing PostgREST did for us. Hence
[02 §9](02-identity-and-data-access.md#9-stop-gates-before-implementation)'s two gates (G1, G2
in the plan) and the pool-leak test in D-006.

---

### D-006 — `SET LOCAL`, never `SET`; asserted by a regex test
**2026-08-07** · ACTIVE · Owner doc: [02 §6](02-identity-and-data-access.md)

**Decision.** Every `SET` in `app/db/` must be `SET LOCAL`. `test_no_session_scoped_set`
greps for `\bSET\s+(?!LOCAL\b)` and fails the build.

**Why.** On a pooled connection, a session-scoped `SET` survives the request and the **next
tenant's query runs with the previous tenant's claims.** It is a cross-tenant data leak with no
error message, no log line, and no reproduction unless two orgs happen to land on the same
connection. A regex is a crude control; the failure it prevents is the worst one in this
system. Backed by an integration test that reuses a connection across two identities and
asserts the second sees nothing of the first.

---

### D-007 — Mode B (service path) derives tenancy from server-side enumeration only
**2026-08-07** · ACTIVE · Owner doc: [02 §3](02-identity-and-data-access.md)

**Decision.** `POST /internal/ai/scan` accepts **no tenant identifier in its body.** The
handler enumerates eligible branches itself.

**Why.** Any request-supplied `branchId` is a cross-tenant escalation waiting for a
misconfigured scheduler or a leaked OIDC audience. Same rule as the WhatsApp bridge, which
takes `branchId` from `req.user`, never the body. An endpoint that cannot be pointed at a
tenant cannot be pointed at the wrong one.

---

### D-008 — No `SUPABASE_SERVICE_KEY` in the orchestrator, asserted by CI
**2026-08-07** · ACTIVE · Owner doc: [00](00-principles.md), [10 §6](10-file-layout.md)

**Decision.** `test_no_service_role_key` asserts the strings `service_role` and
`SUPABASE_SERVICE_KEY` appear nowhere under `app/`.

**Why.** Absence is the control. A service key present "just for one admin task" is a
BYPASSRLS credential in a process that also runs model-influenced code paths — and it will be
reached for the first time someone hits a permissions error at 1am. Testing for absence makes
adding it a deliberate, visible act.

---

# 3 · Selection and statistics

### D-009 — Take Step replaces the LLM-retry-on-validation-failure loop
**2026-08-07** · ACTIVE · REVERSED from an earlier design · Owner doc: [08 §7](08-opportunity-finder.md#7-s5--take-step)

**Decision.** The model returns 2–3 *ranked* offer candidates per customer. Deterministic code
walks them top-down; the first passing every filter wins; nothing passing means that customer is
dropped with a logged reason.

**Reversed from.** My own earlier advice: on margin/policy failure, re-invoke the LLM with the
violation list.

**Why reversed.** X's `pushservice` ("Take Step" / Heavy Filtering) does the deterministic
walk, and it is better on every axis: bounded latency, bounded cost, reproducible, and no
possibility of a retry loop that never converges. A retry loop also *teaches the model to
negotiate with the validator*, which is precisely the behaviour a hard veto exists to refuse.
**"Nothing sent" is a first-class outcome.**

---

### D-010 — Margin is a hard veto, never a weight
**2026-08-07** · ACTIVE · Owner doc: [08 §7](08-opportunity-finder.md#7-s5--take-step)

**Decision.** The margin floor is a boolean filter in Take Step.

**Alternative.** Both source specs put `margin_pct` inside the NET score.

**Why.** Inside a score, a high-uplift customer can carry a margin-destroying discount to a
positive total — the arithmetic is right and the outcome is a loss. A veto cannot be
outvoted. `advanced_salon_factors.md` §3 independently reaches the same conclusion: below a 60%
margin index, percentage discounts are *prohibited*, not *penalised*.

---

### D-011 — Measured `regularity_index`, not an LLM judgment of salon type
**2026-08-07** · ACTIVE · REVERSED from the requested design · Owner doc: [05-regular-due §5](opportunities/05-regular-due.md), [03-churned §4](opportunities/03-churned.md)

**Decision.** `regularity_index(branch) = median over customers of ( IQR(own gaps) /
median(own gaps) )`. Low → select more; high → filter harder, per the tables in the finder docs.

**Alternative (requested).** An internal agent inside the finder that adapts to salon type —
churny clientele → filter harder, loyal → select more.

**Why.** The *goal* is right and is implemented in full. The *mechanism* is wrong: there is no
ground truth for "loyal", so a model's answer can never be calibrated, and it will differ
across runs on identical data. Coefficients that drift silently between runs are unfalsifiable
and undebuggable — the owner asks "why fewer this week?" and there is no answer. The measured
index is one query, explainable to the owner in a sentence, and it is literally the axis the
six Phase 0 archetypes vary along, so it gets validated for free.

---

### D-012 — Holdback 30% → 10% by maturity, not 5–10%
**2026-08-07** · ACTIVE · REVERSED · Owner doc: [08 §8](08-opportunity-finder.md#8-s6--diversity-fatigue-holdback)

**Decision.** 30% at Stage 1, 20% at Stage 2, 10% at Stage 3. Selection by
`hash(customer_id ‖ period_key)`. Priors pooled platform-wide per quarter. Per-salon UI shows
counts (`Redeemed: 5 of 40`), never a per-salon uplift percentage.

**Reversed from.** Both source specs' 5–10%.

**Why reversed.** 40 targets × 10% = **4 controls.** Detecting 12% vs 22% at 80% power needs
~200 per arm; four controls give a confidence interval spanning roughly 0–70%. And the spec's
exponential prior update would feed that noise straight back into targeting. **A holdback too
small is worse than none, because it produces a number that looks like evidence.** The
counter-intuitive part is deliberate: when observations are scarce, each control is worth
*more*, so the holdback should be *larger* early — the instinct to protect reach at small scale
is backwards.

---

### D-013 — Contact cooldown is relative with an absolute floor: `max(21, 0.5 × current_gap)`
**2026-08-07** · ACTIVE · Owner doc: [08 §5](08-opportunity-finder.md#5-s2--eligibility)

**Decision.** Plus max 2 per rolling 60 days and 8 per rolling 365 days, in SQL, where no
prompt or owner setting overrides them.

**Alternative.** A fixed 21-day cooldown.

**Why.** "Long enough to be undetectable" depends on *their* cycle. A fixed 21 days permits ~17
messages a year to a 28-day haircut customer — they learn the pattern in four months — while a
90-day colour customer's natural cadence supports four visits, so 15 of those are noise.

**Why the floor is 21, strongest reason first.** Hivance sends from **one shared WhatsApp
number across all tenants.** Meta's quality rating responds to blocks and reports, and a low
rating throttles the shared tier. One salon over-messaging degrades delivery **for every other
salon.** That makes "don't annoy customers" a platform-integrity constraint, not a courtesy —
which is exactly why it lives in SQL and not in a rulebook the owner can raise.

---

### D-014 — Manual sends are never blocked, but must write to `ai.contact_ledger`
**2026-08-07** · ACTIVE · Owner doc: [08 §5](08-opportunity-finder.md#5-s2--eligibility)

**Decision.** `was_manual = TRUE` rows, plus a pre-send advisory showing how many recipients are
inside cooldown, with three buttons.

**Why.** If manual sends are invisible to the ledger, the ledger lies, and every automated
decision built on it is wrong: a manual blast on Monday plus a background offer on Tuesday, and
the system believes it was careful. **Manual sends must be visible to the automation even
though they are not governed by it.**

---

### D-015 — Stage 1 permits only zero-cash mechanisms; this is arithmetic, not caution
**2026-08-07** · ACTIVE · Owner doc: [05-regular-due §4](opportunities/05-regular-due.md)

**Decision.** At maturity Stage 1, only `ADDON_FREE` / `BUNDLE`-class mechanisms where
`discount_cost ≈ 0`.

**Why.** `NET` needs `discount_cost = visits × discount × P(redeem)`; `P(redeem)` comes from
holdback data; holdback data needs sends; sends need `NET > 0`. **The loop cannot bootstrap.**
Zero-cost mechanisms make `NET > 0` nearly automatic, so sends happen on day one and every send
produces a `P(redeem)` label.

**Warning for future agents.** Enabling percentage discounts at Stage 1 "for flexibility"
reintroduces a circular dependency that will present as a tuning problem for months. This entry
exists so that change gets recognised for what it is.

---

### D-016 — Build `ai.ranking_features` now; do not build the model
**2026-08-07** · ACTIVE · Owner doc: [05-regular-due §4](opportunities/05-regular-due.md)

**Decision.** Log every feature as it was at send time. Ranking stays heuristic.

**Why.** ~48 positive labels a month at current scale; logistic regression on five features
wants ~250 positives (≈5 months), gradient boosting several thousand rows (12–18 months). The
model can be trained whenever. **Features cannot be retroactively reconstructed as they were at
send time** — that is the one thing a later model cannot recover, and it costs a table to
preserve.

---

### D-017 — Hierarchical shrinkage needs a ≥30-observation support floor per level
**2026-08-07** · ACTIVE · Owner doc: [05-regular-due §4](opportunities/05-regular-due.md)

**Decision.** A cascade level may serve as a prior only with ≥30 gap observations; otherwise
skip to the parent. `interval_basis` records which level was actually used.

**Why.** Without it, a segment with four customers becomes a "prior" noisier than the data it
smooths, while carrying the authority of a population estimate. **Cross-archetype prior
contamination is the single largest statistical risk at five salons** and is a named Phase 0
test axis.

---

### D-018 — Median, matching `get_recall_context`; not mean + stddev
**2026-08-07** · ACTIVE · Owner doc: [05-regular-due §3](opportunities/05-regular-due.md)

**Decision.** `percentile_cont(0.5)` over gaps from distinct branch-local visit days,
reimplemented in `app/data/gaps.py` and asserted equal to `get_recall_context` on fixtures.

**Alternative.** `AI_CAMPAIGN_ENGINE.md`'s mean + standard deviation.

**Why.** Two reasons. Statistically, one 400-day gap wrecks a mean and barely moves a median.
Practically: the recall UI already ships `get_recall_context`, so a divergence means **the AI
and the recall prefill show different numbers for the same customer, side by side, in front of
the owner.** Reimplemented rather than called because `get_recall_context` raises
`insufficient_privilege` when `current_org_id()` is NULL (`020:151-155`), so it is unavailable
on the service path.

---

### D-019 — Capacity is sized against the redemption window, not this period
**2026-08-07** · ACTIVE · REVERSED · Owner doc: [05-regular-due §4](opportunities/05-regular-due.md)

**Decision.** Cap the selected set against capacity across `[today, today + validity_days]`
minus already-booked load.

**Reversed from.** The spec's `N = available_slots × conversion_factor` against this period's
capacity.

**Why reversed.** Compressed visits land across roughly `target_gap`, not this week. Sizing
against this week's empty slots **systematically over-sends** — and the failure mode is a full
salon with unhappy walk-ins, which reads as "the AI overbooked us."

---

### D-020 — Layer 1 embeddings + HDBSCAN cut; `ai.service_cadence` per catalog item instead
**2026-08-07** · ACTIVE · REVERSED · Owner doc: [05-regular-due](opportunities/05-regular-due.md)

**Decision.** One LLM classification per new catalog item into `cadence_class` /
`margin_band`, validated monthly by SQL, confirmed by the owner. No clustering.

**Reversed from.** The spec's embeddings + HDBSCAN + JS-divergence service clustering.

**Why reversed.** It solves a problem this schema does not have: `invoice_line_items.
catalog_item_id` is a **FK**, so services are already normalised entities. HDBSCAN on 384-dim
embeddings needs hundreds-to-thousands of points for stable density; a salon has 30–80 catalog
items. Clusters would reshuffle every monthly run and silently change every customer's
`current_gap` — a moving clock nobody would notice.

---

### D-021 — 29 February clamps to 28 February, not 1 March
**2026-08-07** · ACTIVE · SUPERSEDES the plan's rule · Owner doc: [01-birthday §2](opportunities/01-birthday.md)

**Decision.** `LEAST(bday, days_in_month)` → a 29 Feb birthday is treated as 28 Feb in
non-leap years.

**Alternative.** The plan's "treat as Mar 1".

**Why.** `make_date(year, 2, 29)` **raises** in a non-leap year, killing the entire query — not
one row. The fix must be a single expression inside the date construction, and clamping inside
the month is the only such form that cannot roll a birthday into the *next* lead window. Mar 1
requires a second branch and can. One day of accuracy traded for a class of exception removed.

---

# 4 · Timing and calendar

### D-022 — T−17 festival halt replaced by redemption-window overlap
**2026-08-07** · ACTIVE · REVERSED · Owner doc: [04-festival §6](opportunities/04-festival.md#6-overlap-with-other-classes--the-t17-correction)

**Decision.** A pure function over date ranges in `app/services/rules/festival_overlap.py`.
Offer window ∩ festival window → no price cut, or shorten validity. Offer window ∩ early-bird
window with a festival campaign scheduled → defer to the festival finder. **17 days is retained
as the *notification* threshold only.**

**Reversed from.** "Halt regular offers 17 days before a festival."

**Why reversed.** It bundles two different concerns and gets both wrong. Too **wide** for "don't
discount organic traffic": salon festival demand lifts around T−7 to T−10, so at T−17 the salon
is having an ordinary week and halting throws away a good revenue week — material at ~8
festivals a year. Too **narrow** for "don't collide with your own marketing": early-bird starts
at T−14, so an offer *sent* at T−16 with 7-day validity is still live during it. **The send
date doesn't collide; the redemption window does.** A 3-day flash at T−14 is fine under overlap
and forbidden by T−17; a 30-day voucher at T−25 is forbidden by overlap and waved through by
T−17. Overlap is right both times.

---

### D-023 — Festival calendar seeded manually, 18 months forward; no API
**2026-08-07** · ACTIVE · Owner doc: [04-festival §2](opportunities/04-festival.md)

**Decision.** Git-versioned seed SQL, dates cited per date, Maharashtra-weighted first.

**Why, in order.** (1) No API knows the actual question — *"does grooming demand spike for a
women's salon in Pune"* is the entire value, and the importance rating is ours to author.
(2) The salon-critical dates are the ones APIs handle worst: Karwa Chauth, Gudi Padwa, Ganesh
visarjan, **wedding muhurat season** — lunar, regional, frequently absent or wrong in free
tiers; muhurat is not a holiday at all but a per-panchang range. (3) ~40 rows a year, two hours
once. (4) Git-versioned SQL is auditable; an API response is not.

---

### D-024 — `branch_festival_importance` is keyed `(branch_id, festival_code)` with no date
**2026-08-07** · ACTIVE · Owner doc: [04-festival §2](opportunities/04-festival.md)

**Decision.** Four tables: identity (never changes), instance (yearly), branch importance
(rarely, **no date**), decision (per instance).

**Why.** *"Does my clientele care about Karwa Chauth?"* is a property of the salon, not of
2026. With no date in the key, inserting Diwali 2027 **automatically inherits every branch's
importance** — nothing to migrate, nothing to re-ask. Decisions then carry forward as defaults
(*"Last Diwali you chose add-on only. Same again?"*), which is learning across years without
hardcoding a date. Put the date in that key and the annual calendar update becomes a migration
plus a re-onboarding.

---

### D-025 — A stale festival calendar is checked inside the consuming gate, not only alarmed
**2026-08-07** · ACTIVE · Owner doc: [04-festival §7](opportunities/04-festival.md)

**Decision.** Two guards: a monthly runway alarm at 120 days, **and** a staleness check inside
the gate itself at 60 days that sets `FESTIVAL_CALENDAR_STALE` on the proposal. **Guard 2
matters more.**

**Why.** An empty calendar fails **open** — no future rows means every overlap check passes and
the system discounts straight through Diwali, silently and confidently. Any system where
forgetting a data update produces confident wrong answers needs the check *in the code that
produces the answer*. Alarms get muted; the consuming code is where the damage happens.

---

### D-026 — Post-festival recovery is a `context_mode`, not a workflow
**2026-08-07** · ACTIVE · Owner doc: [04-festival §5](opportunities/04-festival.md)

**Decision.** T+3 to T+10 sets `POST_FESTIVAL_RECOVERY`, which widens `regular_due`'s cap and
permits real discounts. No new finder.

**Why.** `regular_due` owns `DUE`/`OVERDUE` in every season; only the mechanism and the cap
change. And the window itself is the strongest discount opportunity in the calendar — the
documents' own 40–60% footfall drop for 7–10 days coincides with free capacity, chemically
damaged hair, and margin-rich repair services. `plan.md` treats it as an ordinary week, which
is a genuine miss.

---

### D-027 — Clustered festivals collapse into one instance via `festival_group_code`
**2026-08-07** · ACTIVE · Owner doc: [04-festival §10](opportunities/04-festival.md)

**Decision.** Dhanteras / Diwali / Bhai Dooj are one instance for candidacy and dedupe.

**Why.** India's festival calendar clusters hard. The naive implementation fires "a festival is
coming" on three consecutive weekly runs for the same ten days and sends one customer three
messages — **during the busiest week of the year**, when the salon least wants to look
automated. Build this first, not as a later fix.

---

# 5 · Finder correctness

### D-028 — Recency is derived from `invoices`; `customers.last_visit_date` is never a filter
**2026-08-07** · ACTIVE · Owner doc: [03-churned §2](opportunities/03-churned.md), [06 §6](06-fast-path-tools.md)

**Decision.** One shared `app/data/recency.py`, numerically identical to
`get_recall_context`'s `visit_days` CTE (`020:194-205`).

**Why.** `last_visit_date` is a **cache**, written only by `upsert_walkin_customer` when
`p_stamp_visit = TRUE` (`018:185-188`). Any invoice path bypassing that RPC leaves it stale, and
a customer who visited last month gets *"we miss you — it's been a while"*: false, and
embarrassing in front of a customer standing at the counter. The same defect exists today in
`get_customer_insights(focus="lapsed")` (`customers.py:71-80`) and is fixed by pointing it at
the shared module.

---

### D-029 — `final_callback` requires "no COMPLETED invoice on or after the callback date"
**2026-08-07** · ACTIVE · Owner doc: [02-final-callback §2](opportunities/02-final-callback.md)

**Decision.** A fulfilment check is part of the trigger predicate, and `CALLBACK_FULFILLED` is
counted in the funnel.

**Why.** `next_callback_date` is **not cleared when the customer visits** —
`upsert_walkin_customer` only changes it when `p_recall_date` is supplied or `p_clear_recall` is
TRUE (`018:179-184`). So a stale date sits on the row indefinitely. Filtering on the date alone
messages people who already came back, which is the single most damaging mistake this finder can
make: it proves to the owner that the system isn't reading their books.

---

### D-030 — `final_callback` dedupe keys on `(customer_id, next_callback_date)`, not the period
**2026-08-07** · ACTIVE · Owner doc: [02-final-callback §6](opportunities/02-final-callback.md)

**Why.** `next_callback_date` is a **static column**. A period-keyed dedupe would let this
finder message the same person every single week until `callback_stale_days` expired. **Key the
dedupe on the trigger value, not on the run.** Same reasoning gives festival dedupe an
instance key rather than a period key.

---

### D-031 — `callback_stale_days = 45`, handing older rows to `churned`
**2026-08-07** · ACTIVE · Owner doc: [02-final-callback §2](opportunities/02-final-callback.md)

**Why.** A recall six months overdue is not a callback, it is a churned customer, and `churned`
has the right register and mechanism. Without the bound, `final_callback` at priority 90
permanently outranks `churned` at 50 for the same people and **the churn path never fires at
all.**

---

### D-032 — No provenance check on who set a callback date
**2026-08-07** · ACTIVE · Owner doc: [02-final-callback §2](opportunities/02-final-callback.md)

**Decision.** Do not check which role wrote `next_callback_date`.

**Why.** `upsert_walkin_customer` already ignores recall input from APPRENTICE
(`018:141`, `v_may_recall := (v_role <> 'APPRENTICE')`), so every date in the table came from an
OWNER, MANAGER, or STAFF member. Adding a check duplicates a guarantee that already exists, and
**duplicated guarantees drift** — the copy gets updated, the original doesn't, and the two
disagree with no error.

---

### D-033 — Priority order is fixed, not scored: birthday 100 > callback 90 > festival 70 > churned 50 > regular_due 30
**2026-08-07** · ACTIVE · Owner doc: [opportunities README §4](opportunities/README.md#4-cross-class-priority-and-why-it-isnt-a-score)

**Decision.** Fixed integers. Losers **defer** and the deferral is logged.

**Why.** Scores are not comparable across finders — that is why the field is named
`in_class_score`, to stop a future agent summing them. The order encodes three defensible
judgments: a birthday's date is **externally fixed** and cannot be moved; a **human wrote** the
callback date, which outranks anything the system inferred; `regular_due` is inference, so it
yields to facts. Logged deferrals also make cadence density measurable — if `regular_due` loses
40% of its candidates to festival every month, the calendar is too dense, and you only know
because it was recorded.

---

### D-034 — `churn_min_visits = 2`; one-visit customers are `NEVER_ACQUIRED`
**2026-08-07** · ACTIVE · Owner doc: [03-churned §2](opportunities/03-churned.md)

**Why.** A single-visit customer who never returned is not churned — **they were never
acquired.** There is no shared history for the message to reference (`hivance_we_miss_you_v1`
needs a "usual service" variable), and their real play is a first-visit follow-up within days,
which is a different finder nobody has built. Spending a shared-number message slot on them
costs the platform more than it returns.

---

### D-035 — Two failed win-backs promote the customer to `DEAD`
**2026-08-07** · ACTIVE · Owner doc: [03-churned §2](opportunities/03-churned.md)

**Decision.** `DEAD` is a lifecycle state, not a filter. Plus a 180-day `WINBACK_COOLDOWN`.

**Why.** Expressing budget protection as a **state** means no future finder, however written,
can accidentally message them — the targetable-state list gates it. A rule written as a filter
inside one finder protects only that finder. And `DEAD` is not permanent in the real world: a
COMPLETED invoice returns them to `ACTIVE` on the nightly recompute and resets the counter, which
is the outcome we wanted anyway.

---

### D-036 — `INSUFFICIENT_RECENT_ACTIVITY` preflight: <5 COMPLETED invoices in 30 days → `NO_ACTION`
**2026-08-07** · ACTIVE · Owner doc: [03-churned §7](opportunities/03-churned.md)

**Why.** If the owner stops using Hivance for six months, **every customer floods into `LAPSED`
simultaneously** and the finders would blast the entire list the day they return. The salon's
own gap is not the customers' churn. This is the highest-value fixture in the suite because its
blast radius is the whole customer list.

---

### D-037 — Birthday keeps its `HAS_FUTURE_BOOKING` exemption, with a comment saying why
**2026-08-07** · ACTIVE · Owner doc: [01-birthday §5](opportunities/01-birthday.md)

**Decision.** Shared eligibility skips `HAS_FUTURE_BOOKING` when `finder_code = 'birthday'`.

**Why.** A greeting to someone who already has an appointment is *good* — it is hospitality,
not marketing, and it is the one case where an already-booked customer should still hear from
the salon. The comment exists because this reads exactly like a bug, and a future refactor
tidying up "inconsistent" eligibility handling would silently delete it.

---

### D-038 — Only `regular_due` is gated by Phase 0; the other four ship first
**2026-08-07** · ACTIVE · Owner doc: [opportunities README §1](opportunities/README.md)

**Why.** Four of the five finders trigger on **facts** — a date on a calendar, a date a human
wrote down, a date on a birth record, an absence of invoices. Only `regular_due` triggers on a
statistical **inference**, so only it needs validating before it can be trusted. Gating all five
behind Phase 0 would delay every deterministic finder for a reason that applies to one of them,
and it would mean the architecture's first end-to-end proof depends on an unvalidated model.

---

# 6 · Feedback and prompts

### D-039 — Owner rejections are a fixed enum mapped to *proposed rulebook edits*; never appended to a prompt
**2026-08-07** · ACTIVE · Owner doc: [08 §11](08-opportunity-finder.md#11-s11--attribution), [09 §6](09-data-contracts.md)

**Decision.** Seven codes. Repeated signals produce a rulebook edit the owner must **accept**,
which increments a version and is attributable to a human with a timestamp.

**Alternative.** `plan.md` §4.3: a rejection "updates the salon's local AI context prompt."

**Why.** Implemented literally, that is three defects at once: unbounded prompt growth (which
also destroys the cache prefix), one bad rejection permanently skewing behaviour, and a
**memory-poisoning vector nobody reviews**. The only free-text channel into the model stays
`salon_rulebook.owner_notes`, capped at 1000 characters, owner-authored, in the semi-stable
block.

---

### D-040 — Realised compression feeds back into `α(s)` — feedback edge 3
**2026-08-07** · ACTIVE · Owner doc: [05-regular-due §7](opportunities/05-regular-due.md)

**Decision.** Monthly: compare achieved gap against `target_gap` and correct `α(s)`.

**Why.** In no source spec, and it matters most. You targeted a 28-day customer for a 24-day
return — did they come at 24, or at 27? If systematically 27, `α` is too aggressive,
`annual_gain` is overstated, and **every `NET` in the system is inflated.** Nothing else catches
this: you would keep believing an uplift you are not getting while every other metric looked
fine.

---

### D-041 — Prompt block order is STABLE → SEMI → VOLATILE; the system prompt is a module constant
**2026-08-07** · ACTIVE · Owner doc: [05](05-master-agent.md)

**Decision.** Block 1 is a module-level constant string, never an f-string. Per-user memory
goes in Block 2. Nothing volatile — no timestamp, `run_id`, or `period_key` — above Block 3.
Asserted by `test_system_prompt_is_constant` plus a byte-identity check across two users.

**Why.** Gemini implicit caching keys on a **stable prefix** and cached input bills at roughly a
tenth. `agent.py:129-163` currently interpolates per-user memory into the system instruction,
so the discount is not being earned at all. Task F3 fixes it. The test exists because this
regresses the moment someone adds "just one" dynamic field near the top.

---

### D-042 — Structured payloads reach the UI through a side channel; the model sees ≤200 chars and a handle
**2026-08-07** · ACTIVE · Owner doc: [03](03-state-management.md), [09 §1](09-data-contracts.md)

**Decision.** The `ui_card` bypass (already implemented at `main.py:149-156`) is the general
mechanism for every card kind.

**Why.** Three things at once: cost (a 200-row table never enters the context), fidelity (no
transcription errors, because the model never retypes a number), and invariant I1 (the model
cannot restate a figure it never saw). It is also the reason no scratchpad is needed — D-003.

---

### D-043 — An unknown card `kind` must render as a graceful fallback, never crash
**2026-08-07** · ACTIVE · Owner doc: [09 §3](09-data-contracts.md)

**Why.** `salon-erp-base` is a **cached service-worker PWA**. A user can be running last
month's bundle against today's orchestrator for days. If a new card kind throws, the owner's
entire chat surface is broken by a backend deploy they never opted into and cannot roll back.

---

# 7 · Dispatch and attribution

### D-044 — Dispatch happens inside the owner's approve request, using their JWT
**2026-08-07** · ACTIVE · Owner doc: [08 §10](08-opportunity-finder.md#10-s10--approve-and-dispatch)

**Decision.** No service-key path is added to the WhatsApp bridge.

**Why.** The bridge returns **403 for SERVICE_KEY** on `POST /api/whatsapp/campaign/send`
(`whatsappController.js:449-451`) and takes `branchId` from `req.user`, never the body. That is
the correct posture and Phase 1 conforms to it rather than weakening it. A consequence worth
stating: a background worker with no JWT **cannot dispatch**, which is a feature — it means
nothing reaches a customer without a human request behind it, enforced by the transport rather
than by policy.

---

### D-045 — `/o/{token}` per-recipient links, mirroring `resolve_receipt_token`
**2026-08-07** · ACTIVE · Owner doc: [08 §11](08-opportunity-finder.md#11-s11--attribution)

**Decision.** `SECURITY DEFINER` resolver granted to `anon`; generator revoked from
`PUBLIC, anon, authenticated`. Crockford base32 minus `I/L/O/U`.

**Why.** T9's button suffix is the **salon slug**, identical for every recipient — so today it
is impossible to know who clicked, and the OPENED stage of the funnel does not exist. `/m/` and
`/r/` are already established in this codebase (`whatsappController.js:150-161`); `/o/` is the
third instance of a working pattern, not a new one. The excluded letters matter because tokens
get read aloud and typed from WhatsApp.

---

### D-046 — The billing screen gets an "Apply to this bill" control
**2026-08-07** · ACTIVE · Owner doc: [08 §11](08-opportunity-finder.md#11-s11--attribution)

**Decision.** One tap sets `invoices.applied_campaign_offer_id`. `[ Not using it ]` is recorded
too.

**Why.** Most Indian salon customers will not book online. Booking-only attribution discards
the majority case **and biases every learned prior toward the online-booking subset** — the
worst kind of measurement error, because it is invisible and self-reinforcing. It also fixes an
existing problem: `discount_amount > 0 AND applied_campaign_offer_id IS NULL` (manual counter
discounts) makes discount presence useless as an attribution signal. And `[ Not using it ]`
distinguishes "wrong offer" from "never noticed", which are different fixes.

---

### D-047 — Drafts are written to `ai.proposals`, never `public.active_campaigns`
**2026-08-07** · ACTIVE · REVERSED · Owner doc: [08 §9](08-opportunity-finder.md#9-s9--the-draft-and-where-it-must-not-be-written)

**Reversed from.** An earlier design that wrote proposals straight into
`public.active_campaigns`.

**Why reversed.** `get_public_offers` (`009:289`) reads `active_campaigns`, so **a row there is
customer-visible** — writing a draft to it violates invariant I2 the moment it is inserted.
Approval is the only thing that promotes `ai` → `public`, and it does so through two narrow
INSERT paths. A test asserts zero AI-created rows in `public.active_campaigns` before approval.

---

### D-048 — `NOT_PERMITTED` and `NO_DATA` are separate error codes
**2026-08-07** · ACTIVE · Owner doc: [09 §2](09-data-contracts.md)

**Why.** Collapsing them is how a permissions bug spends a week disguised as an empty
database — the owner sees "no customers found", nobody looks at RLS. The ambiguity documented at
`app/tools/customers.py:1-15` is exactly this failure, already present in shipped code.

---

### D-049 — `ai` tables are OWNER-only via RLS **and** an explicit handler check
**2026-08-07** · ACTIVE · Owner doc: [09 §7](09-data-contracts.md), [02](02-identity-and-data-access.md)

**Decision.** Every `/api/ai/*` handler checks `role == 'OWNER'` in the body of the handler.
RLS policies also require it.

**Why.** Two controls because they fail differently: a policy typo, a table created without
`ENABLE ROW LEVEL SECURITY` (**not automatic** for SQL-created tables), or a future
`GRANT ... ON ALL TABLES` each defeat exactly one of them. The handler check also produces a
clean 403 instead of a confusing empty result, which is D-048's point applied to authorisation.

---

### D-050 — Audience scope is one org-level setting; branch attribution derives from `invoices`
**2026-08-07** · ACTIVE · Owner doc: [09 §8](09-data-contracts.md), [08 §5](08-opportunity-finder.md)

**Decision.** `ai.salon_rulebook.audience_scope` — `'BRANCH_ONLY'` (default) or
`'ORG_WIDE'`. Under `BRANCH_ONLY`, S2 keeps only customers whose **most recent COMPLETED
invoice** was at the scanning branch. **No new column on `customers`.**

**Why a switch.** `customers` is unique on `(org_id, phone_number)` — the customer belongs
to the org. Unfiltered, a two-branch org targets every org customer from every branch, so
someone who has gone to Kothrud for a year gets a "we miss you" from Baner, twice in one
week.

**Why org-level, not per branch.** If A set `ORG_WIDE` and B set `BRANCH_ONLY`, A would
target B's customers while B did not reciprocate — a one-way raid from two settings that
each look reasonable alone. Whether branches share an audience is a property of the
business: one decision, once.

**Why `BRANCH_ONLY` by default.** Asymmetric errors. Not contacting someone is a missed
opportunity; being contacted by the wrong branch of the same salon is something the owner
hears about.

**Why not `customers.branch_id`.** Three independent reasons: (a) it is written only in the
INSERT arm of `upsert_walkin_customer` (`018:156-166`), appears in no `ON CONFLICT DO
UPDATE SET` arm, and no `UPDATE customers … branch_id` exists in the repo — a frozen
first-seen-at stamp, not current membership; (b) nullable with no default
(`salonos_schema.sql:307-308`), so every pre-migration row is `NULL` and
`WHERE branch_id = $1` silently drops them; (c) it misattributes exactly the cross-branch
case D-028's sibling rule already warns about. `invoices.branch_id` is `NOT NULL`
(`salonos_schema.sql:103`) and records where the customer was actually served.

**Single-valued, most-recent, deterministic ties.** Not "any branch ever visited" — two
branches each claiming the same person and each sending the same week is the complaint
itself. Most-recent also follows a customer who switches branches, which most-visits does
not. Ties break on visit count then `branch_id`, so a re-run picks the same people.

**Not a security boundary.** `customers` RLS is org-scoped
(`salonos_rls.sql:351-355`), so an OWNER already reads every customer in their org by
design. This changes who is *messaged*, not who can be *read*. Cite `org_id` + RLS for
isolation, never `audience_scope`.

**Alternative rejected.** A `customers.current_branch_id` column, or a
`customer_branch_memberships` table. Both add a `public` write path that must be
maintained by every walk-in and billing flow forever, to store something two joins already
answer correctly. The user's constraint was "a filter, nothing more."

---

### D-051 — Specialists attach via `sub_agents` + `mode='single_turn'`, never `AgentTool`
**2026-08-07** · ACTIVE · Owner doc: [03 §T1](03-state-management.md), [10](10-file-layout.md)

**Decision.** The analyst and the opportunity finder are attached to the master as
`sub_agents=[...]` with `mode='single_turn'`. **`AgentTool` is banned**, asserted by
`tests/test_architecture.py`.

**Why.** Gate G3 (`tests/spikes/g3_agent_tool_state.py`, google-adk 2.6.2) measured it: a
bare `AgentTool` **does not propagate `temp:` state**. Keys reaching the sub-agent:
`['user:display_name']` — no identity, no write-back. Under `single_turn`, all four
identity keys arrive and the sub-agent's writes are visible to the master later in the
same turn.

Two layers, each correct alone: `agent_tool.py:279-283` copies parent state filtering only
`_adk` keys (so `temp:` **is** in the copy), then `:284-288` hands that copy to
`create_session()`, where `_session_util.extract_state_delta:54` drops every `temp:` key.
`_SingleTurnAgentTool` instead calls `tool_context.run_node(...)` (`:369-400`), running
inline in the parent's session, so nothing is stripped.

**Why a test and not a comment.** The failure is **silent**: identity reads as `None`, then
surfaces as a `PermissionError` from `client_from_state` in a different file, looking like
an auth bug. Nothing fails at wiring time.

**Corollary, same spike.** `temp:` cannot be seeded via `create_session(state=...)` either
— it is dropped there too. `before_agent_callback` is the only valid seeding point.

**Correction.** An earlier reading of `agent_tool.py:279-288` alone concluded G3 passed for
`AgentTool`. It does not. That is why G3 was specified as a spike.

---

## Reversal index

The entries most likely to be re-litigated, and the one-line reason not to:

| # | Do not go back to | Because |
|---|---|---|
| D-009 | LLM retry on validation failure | unbounded latency, and it teaches the model to negotiate with a hard veto |
| D-011 | LLM-judged salon type | no ground truth → uncalibratable, and it drifts between runs on identical data |
| D-012 | 5–10% holdback | 4 controls produce a CI of ~0–70% that *looks* like evidence |
| D-015 | percentage discounts at Stage 1 | reintroduces the `NET` ⇄ `P(redeem)` circularity |
| D-019 | sizing capacity against this period | systematically over-sends |
| D-020 | embeddings + clustering for services | `catalog_item_id` is already a FK; clusters would reshuffle monthly |
| D-021 | 29 Feb → 1 Mar | needs a second branch and can roll into the next window; `make_date` raises |
| D-022 | T−17 halt | wrong shape: the redemption window collides, not the send date |
| D-039 | appending rejections to a prompt | unbounded growth + memory poisoning + cache-prefix destruction |
| D-047 | drafting into `public.active_campaigns` | `get_public_offers` makes that row customer-visible immediately |
| D-050 | filtering on `customers.branch_id` | nullable first-seen-at stamp; no writer updates it, so it silently drops legacy rows and misattributes switchers |
| D-051 | `AgentTool` for specialists | strips `temp:` identity **silently** — reads as `None`, surfaces as an auth error elsewhere |
