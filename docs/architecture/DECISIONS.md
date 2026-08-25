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

### D-052 — The `ai_gateway` membership grant needs `WITH SET TRUE, INHERIT FALSE` (PG16+)
**2026-08-07** · ACTIVE · Owner doc: [02 §6](02-identity-and-data-access.md), S1

**Decision.** `ai_01_schema_and_roles.sql` must grant the gateway role with both options
explicit:

```sql
GRANT ai_gateway TO <connecting_role> WITH SET TRUE, INHERIT FALSE;
```

**Why `SET TRUE`.** PostgreSQL 16 split role membership into three independent options —
ADMIN (may grant onwards), SET (may `SET ROLE` to it), INHERIT (privileges apply
ambiently) — and **`CREATE ROLE` grants its creator ADMIN only.** Measured on the live
database (PG 17.6): immediately after `CREATE ROLE`, `pg_auth_members` held
`{admin_option: True, set_option: False, inherit_option: False}`. Without `SET TRUE` the
gateway raises `permission denied to set role "ai_gateway"` on its first request.

**Why `INHERIT FALSE`.** This is the security half, not a formality. With inheritance, the
gateway would carry `authenticated`'s privileges *ambiently* — so a code path that forgot
to inject claims would still read rows, under whatever identity the pool happened to hold.
With `INHERIT FALSE` it reads **0 rows** until it has explicitly switched and injected
claims: the G2 spike asserts exactly this. Fail-closed by construction rather than by
remembering.

**Why this is recorded.** The first G2 run failed and looked like a managed-Supabase
platform restriction — the kind of result that would have triggered the Mode B fallback in
[02 §9](02-identity-and-data-access.md#9-stop-gates-before-implementation) and reshaped F1
for no reason. It was a missing clause in the spike. **A gate failure is a claim about the
platform; verify the claim before acting on it.** This bites identically on any
self-hosted PG16+, so it is not Supabase-specific.

---

### D-053 — Festival sensitivity is handled by three gates and a copy variant; **no religion field anywhere**
**2026-08-08** · ACTIVE · Owner doc: [opportunities/04-festival §2.5](opportunities/04-festival.md)

**Decision.** A festival message must never assert that its recipient observes the
festival unless there is behavioural evidence. Enforced by three gates — **scope**
(`region_scope` × `salon_profiles.state`, plus owner-set `branch_festival_importance`),
**register** (`ai.festivals.sensitivity_class`), and **evidence** (prior-year booking in
the festival window) — resolving to `copy_variant ∈ ('GREETING','CAPACITY')` in SQL before
the copywriter runs.

**No `religion` column is added to `customers`, or anywhere else.** Three reasons, each
sufficient: name-based inference is unreliable in India specifically, where surnames cross
communities and religions; religion is sensitive personal data under the DPDP Act 2023, and
inferring it without consent into a multi-tenant table staff can read is a real liability;
and **it does not solve the problem anyway.** The failure is not the timing of the message
but the **assertion** in it. *"Happy Raksha Bandhan"* claims the recipient has a sibling and
observes the ritual; *"we're fully booked Friday — book early"* claims nothing and is a
perfectly good festival-week campaign.

So an `IDENTITY_BOUND` festival still runs — at `CAPACITY`, with no greeting. **The festival
is not suppressed; the claim about the person is.** Year 1 greets nobody, the campaign
generates the bookings that become the evidence, and year 2 the greeting variant has a real
list. It bootstraps out of its own cold start without ever asking anyone their religion.

**Diwali and Holi are `IDENTITY_BOUND` by owner decision (2026-08-08)**, not by default
reasoning — both are commonly argued to be `CULTURAL_BROAD`. Recorded because a later
session will otherwise "correct" it.

**Locality needs no new column — but it does need a normaliser.**
`salon_profiles.state`/`city`/`pincode` already exist (`001_booking_portal.sql:339`), so no
migration to `public` is required. However `state` is **free text**: `ProfileTab.tsx:226` is a
plain 100-char input with the placeholder `"Maharashtra"`, saved as `state.trim() || null`. No
dropdown, no CHECK, optional. So `salon_profiles.state = ANY(region_scope)` against `{'MH'}`
matches **nothing**, and `REGIONAL_ONLY` festivals would never fire — silently, looking like a
data-entry problem rather than a join that cannot match.

Gate A therefore compares **`ai.state_code(salon_profiles.state)`**, emitted by
`scripts/build_festival_seed.mjs` alongside the data whose codes it resolves: lowercase, strip
non-letters, map 34 states/UTs plus real-world aliases (`Orissa`→`OD`, `Pondicherry`→`PY`,
`Uttaranchal`→`UK`). **Unrecognised or NULL returns NULL, which fails the region test** — an
address-less salon gets capacity copy, never a regional greeting. Fail closed. `region_scope`
holds `ALL` or ISO-3166-2 codes only; **never a zone name like `NORTH`**, because there is no
zone column to compare against.

---

### D-054 — The brand veto is separate from the margin veto, and neither is a scoring weight
**2026-08-08** · ACTIVE · Owner doc: [09 §9](09-data-contracts.md), [08 §6](08-opportunity-finder.md)

**Decision.** `ai.offer_catalog` carries `brand_risk`, `erodes_price_perception` and
`tier_viability`; `ai.salon_rulebook` carries `brand_posture` and `max_brand_risk`. Two new
clauses gate the menu, both vetoes:

```sql
AND (tier_viability ->> branch.pricing_tier) <> 'UNVIABLE'
AND NOT (rulebook.brand_posture = 'PREMIUM_PROTECTED' AND erodes_price_perception)
AND brand_risk_rank(brand_risk) <= brand_risk_rank(rulebook.max_brand_risk)
```

**Why separate from margin.** Margin asks *can I afford this?* — arithmetic, already a hard
veto in [08 §7](08-opportunity-finder.md). Brand asks *should I be seen doing this?* —
perception. A 20%-off at a luxury salon can clear a 55% margin floor comfortably and still
be the wrong move. Conflating them is why luxury salons receive plausible-looking bad
suggestions.

**Why never a weight.** Put either inside `NET` and a sufficiently high-uplift customer
carries a brand-destroying discount to a positive total. The same argument as D-013 for
margin, and it holds identically here.

**`tier_viability` uses `pricing_tier`, not `plans/offers.md`'s T1–T4**, which conflates
price band with chain size. Collapse T1→`BUDGET`, T2+T4→`MID`, T3→`LUXURY`; chain size is
dropped — it is not a property of an offer. `subscription_tier` is **Hivance billing** and
must never be read as a price band.

**The catalog stays global — 24 rows, no `org_id`.** Per-salon rows would mean 36,000 rows
at 1500 branches and no way to fix a mistake once. Per-salon *behaviour* comes from the join
(`4 business_goal × 3 brand_posture × 3 pricing_tier × 3 context_mode` = 108, plus
free-form `forbidden_offer_codes`). **The catalog holds physics; the rulebook holds policy.**
And the catalog holds **no discount numbers at all** — the value is `min()` of four
constraints computed per customer per run.

---

### D-055 — `LOYALTY_POINTS`, `PREPAID_PASS` and `GIFT_CARD_BONUS` ship disabled; `HAS_LOYALTY` gets no resolver
**2026-08-08** · ACTIVE · Owner doc: [09 §9](09-data-contracts.md)

**Decision.** Seed all three rows with `is_enabled_globally = FALSE` and
`disabled_reason = 'no balance storage exists; flip when the wallet ships'`. Implement **no**
`HAS_LOYALTY` resolver in Phase 1.

**Why.** `branches.enable_wallets BOOLEAN DEFAULT FALSE` exists
(`salonos_schema.sql:304`) and is read in `AuthContext.tsx:107` — so the flag is real. But
**no points or credit storage exists in migrations 001–024**: no ledger, no balance column,
no redemption path. The flag gates an onboarding toggle and nothing downstream. These offers
are therefore undeliverable *even at salons where the flag is on* — they would promise
points that cannot be issued or spent. Gating on the flag would have looked correct and
shipped a broken promise.

**Why no resolver, rather than a resolver returning false.** `enable_wallets` (customer
credit, unbuilt) and `message_wallet_balance` (WhatsApp send credit, built and debited on
every campaign — `010_wallet_and_unread_rpcs.sql:49`) are one letter apart in conversation.
With no resolver there is nothing to mis-wire; a resolver reading the wrong column would
gate offers on messaging credit, which is plausible enough to survive review.

The rows exist so the catalog remains a complete description of the mechanism space and the
menu query needs no special case. `disabled_reason` is what distinguishes "deliberately off"
from "forgotten".

---

### D-056 — The festival seed is generated from cited CSVs by a script that refuses to emit
**2026-08-08** · ACTIVE · Owner doc: [opportunities/04-festival §2](opportunities/04-festival.md)

**Decision.** `ai_10_seed_festivals.sql` is a **generated artefact**, built by
`scripts/build_festival_seed.mjs` from `docs/data/festivals.csv` and
`docs/data/festival_calendar_<year>.csv`. It is never hand-edited. The script exits non-zero
and writes nothing when any row has a blank `source_url`, an unknown `festival_code`, a past
date, an impossible date, a duplicate `(code, date)`, an `end_date`/`is_range` mismatch, an
unknown `sensitivity_class`, a `service_categories` value outside `catalog_items.category`, an
unmapped `region_scope` code, or when the runway is under 18 months.

**Why a script and not a STOP GATE.** A gate depends on a session *choosing* to stop, and the
documented failure mode of a capable model on a large plan is filling a gap plausibly instead
of asking. Dhanteras is the concrete case: it is conventionally two days before Lakshmi Puja,
which would give 2026-11-06, and every reachable source page 404s. That inference is exactly
what a hurried session would write down. The script makes it impossible — an uncited row cannot
become SQL. **Prefer a mechanical refusal to a documented gate wherever the check can be
automated**; a wrong Diwali date is a wrong campaign in front of every customer of every salon
simultaneously, in the busiest week of the salon year.

**The runway refusal is the load-bearing one, because a stale calendar fails OPEN.** With no
future rows, every festival gate passes and the engine discounts straight through Diwali. An
alarm *beside* the data is not enough — the refusal has to sit in the path of the person who
has to fix it. It proved itself during the initial build: 2026+2027 satisfied the original
"through 2027-05" reading but not 18 months measured from 2026-08, so the script refused and
forced `festival_calendar_2028.csv`. That is the 2028-in-a-hurry scenario, caught in 2026.

**CSV is the interface, SQL is the artefact** — a spreadsheet is what someone will actually
edit next year. The parser is a real RFC4180-ish state machine rather than a split on commas,
because `source_note` is free text that will eventually contain one, and a silently misaligned
row is the single failure this whole mechanism exists to prevent.

**Four dates are deliberately absent** (Dhanteras ×2, Navratri start 2026, Anant Chaturdashi
2027) and `MUHURAT_SEASON` has zero instances. The builder reports the orphan on every run so
its absence never reads as "no festivals coming".

---

### D-057 — Track U's card renderers belong to A6, and Phase 0 is synthetic-only
**2026-08-08** · ACTIVE · Owner doc: [IMPLEMENTATION_PLAN §8b](IMPLEMENTATION_PLAN.md)

**Decision.** Two ownership corrections found while writing the wave plan, recorded because both
were duplications that would have surfaced as merge conflicts rather than as errors.

**U1 and U2 are task A6, owned by session S6 — not new work in S8.** §6 has always listed A6 as
"`derivation` + `comparison` card renderers", which is precisely what track U named U1 and U2
when it was added earlier the same day. Listed twice, either S8 rebuilds what S6 shipped, or —
worse, because S6 was already in flight — both sessions edit
`salon-erp-base/src/components/chat/MessageRenderer.tsx` in parallel. **S8's real scope is U3 and
U4 only**, and S8 therefore moves behind S6 in the wave order rather than beside it. The general
rule this makes explicit: a new track must be reconciled against the existing task list before it
gets session assignments, because tracks are cross-cutting and tasks are not.

**Phase 0's real-data arm is cancelled, not deferred.** Measured against the live database:
23 customers, 71 COMPLETED invoices, six weeks of history, best branch 16 customers. The bar is
≥40 repeat customers and ≥6 months **per branch** — roughly 20× short, and every branch is
`STAGE_0_MANUAL_ONLY` by the engine's own maturity rules. So P1 and P11 are struck, no dump is
produced, and no `load_real.py` is written. **The honest cost:** gap-bias calibration and
donation rate become *not measurable*, not *passed* — synthetic data validates non-degeneracy and
robustness only, since recovering your own generator's parameters is circular. This puts the
whole evidential weight on the live holdback (D-015, D15) and on P13's blind panel, which is now
the strongest external check available. Revisit when any single branch reaches ~6 months and ~40
repeat customers.

**Why this is evidence for the design rather than against it.** The engine refuses to run on this
much data, which is exactly what Stage 0 is for. The failure mode worth naming is the opposite
one: a harness that reports a synthetic pass as a real one, and a session that then builds on it.

---

### D-058 — Phase 0 returned `REVISE`: `regular_due` ships as B2, and the pipeline is not promoted
**2026-08-25** · ACTIVE · Owner doc: [opportunities/05-regular-due](opportunities/05-regular-due.md) · Supersedes the R1 instruction in [IMPLEMENTATION_PLAN §8](IMPLEMENTATION_PLAN.md)

**Decision.** `scripts/offer_lab/out/phase0_verdict.md` (seed 42, 42-dataset synthetic matrix)
recommends **REVISE**. Acting on it:

- **R1 is cancelled.** `scripts/offer_lab/pipeline.py` is **not** promoted into
  `app/opportunities/finders/regular_due/`. The verdict's own recommendation (c) says so.
- **R1′ ships B2** — `days_since > 1.3 × the customer's own median gap` — plus three gates whose
  absence the verdict measured: `INTERVAL_TOO_UNCERTAIN` (dispersion), `NO_NATURAL_CADENCE`
  (acyclic clientele), and **no platform-level prior borrowing at all**.
- **R5 (hysteresis) is cancelled.** It was conditional on stability < 0.30, and there is no case
  for complexity in the ranking path of a one-liner.
- **R3 survives unchanged and becomes the justification for the whole track.**

**Why, in the numbers.** B3 — the twelve-layer L0–L5 pipeline — cleared the pass bar in **0 of 6
archetypes**. Precision moved *backwards* in four of them (WOMENS_PREMIUM −9.4pp, BIMODAL_MIXED
−8.4pp). Cross-archetype prior contamination measured a **−19.7% gap bias and a 6.0× selected
ratio**, classified `UNSAFE_AT_CURRENT_SCALE`. `regularity_index` adaptivity ran **backwards**:
UNISEX_CHAOTIC selected 26 against BARBER_TIGHT's 17 at equal population, when the requirement is
fewer. SEASONAL_BRIDAL selected 21 at V5 instead of abstaining.

**Why ship B2 rather than nothing.** The verdict is explicit that the substrate — contact ledger,
lifecycle, holdback, attribution — is the durable value regardless of this result, and B2 is the
thing the pipeline failed to beat. Shipping the loser of a bake-off it lost 0/6 would be building
the complexity and inheriting none of the benefit.

**Why B2 still needs the three gates.** B2 alone reproduces two of the four failures: it has no
dispersion test, so a chaotic clientele gets over-selected, and no cadence test, so a bridal
salon gets a gap model that does not apply to it. The gates are the part of the pipeline that was
*measured to be missing*, as distinct from the part that was measured not to help.

**Why no platform borrowing at all, rather than a smaller weight.** Contamination is not a
tuning problem at this scale. A cold-started `WOMENS_PREMIUM` primed from `BARBER_TIGHT` mis-set
its clock by 19.7% and selected six times as many people as the control. With ten branches on the
platform there is no segment large enough to borrow from safely, so the honest setting is off.
Revisit per `salon_type` when there are materially more salons.

**R3 is now the point.** `ai.ranking_features` must be populated from run one even though the
model shipping is a one-liner, because **features cannot be reconstructed later as they were at
send time.** A month not logged is a month of training data that does not exist. That log is the
only route back to B3, which makes "build the table, not the model" the entire argument for
shipping B2 rather than waiting.

**What this does not change.** The four fact-triggered finders were never gated on Phase 0
(D-038) and are untouched. The cold-start ladder and the read-only proof both passed cleanly,
which is real evidence the mechanical safety rails work.

---

### D-059 — The engine's collaborators are injected through `Protocol` ports; stages are data
**2026-08-25** · ACTIVE · Owner doc: [11 §1–§2](11-engine-runtime.md)

**Decision.** `run(ctx, opts, deps)` takes an `EngineDeps` bundle of six narrow `Protocol` ports
— `Repo, Llm, Meter, Clock, Progress, Events` — and constructs nothing itself. Four adapter sets
satisfy them (live, service, fake, recording). The twelve stages become a module-level `PIPELINE`
tuple of `Stage` records, and one driver owns timing, `ai.run_steps`, progress, and `NO_ACTION`
short-circuiting.

**Why import purity was not enough.** `test_architecture.py` asserted `app/opportunities/` imports
no `fastapi` and no `google.adk`, and that test passes while the module still constructs a
`DbGateway`, a model client and a `date.today()`. Which means:

- **Path equivalence (I9) — the property the "library, not endpoint" design exists to
  guarantee — was untestable.** With a `fake` LLM it is a two-line assertion.
- Holdback determinism ("same `(customer_id, period_key)` → same assignment, forever") could not
  be asserted at two different times, because the clock was hidden.
- Metering had no seam, which is how the scheduled path ended up billing nothing (D-061).

So the allowlist tightens from *"no `fastapi`"* to *"only `typing`, `dataclasses`, `decimal`,
`datetime`, `enum`, `uuid`, `hashlib`, and its own package"*, and a second assertion bans
constructing collaborators. **Import purity is necessary and nowhere near sufficient.**

**Why `Protocol` and not a base class.** Structural typing means an adapter needs no import from
the engine to satisfy a port, so the dependency arrow points only inward — I10 made mechanical
rather than aspirational. Zero runtime cost, nothing to register, nothing to forget to wire.

**Why stages as data.** Doc 08 §2 states four obligations that apply to all twelve stages
("every stage writes an `ai.run_steps` row"; "a silent no-op is a bug"). As twelve sequential
blocks that is twelve chances to forget one, and the stage that forgets its row is invisible
**exactly when the funnel is being debugged, which is the only time anyone looks** — a missing
row reads as "that stage dropped nobody".

`Stage.reasons` declares every reason code a stage may terminate with, and the driver asserts
membership. That turns three of doc 08 §13's properties into generated tests: reason codes must
equal the doc 09 §6 enum in both directions, and every declared reason needs a fixture. Adding a
gate without a fixture fails CI instead of shipping a gate nobody has watched fire.

**Why the paid boundary is derived.** `LLM_STAGES` comes from `stage.kind == "llm"`, so the meter
reservation brackets the expensive stages automatically. Hardcoding "reserve before S4" means
inserting a stage silently moves the billing line.

**The `recording` adapter is the one that pays for the design.** Capture each prompt's real
exchange once under `dry_run`; every later test replays it at zero tokens and zero variance.
Without it, testing S12's copy costs money per CI run, which in practice means it is not tested.

---

### D-060 — Authorization is a deny-by-default capability registry; the engine is OWNER-only
**2026-08-25** · ACTIVE · Owner doc: [11 §3](11-engine-runtime.md#3-capabilities)

**Decision.** Three concentric gates, not one:

```
Gate 1  SURFACE     may this identity use AI at all?      OWNER, MANAGER   (main.py:148, unchanged)
Gate 2  CAPABILITY  may it use THIS capability?           app/authz/capabilities.py
Gate 3  RLS         may it see these rows?                Postgres, always
```

`CAPABILITY_ROLES` is a table. `ASK_ANALYST` and `READ_CUSTOMERS` are `{OWNER, MANAGER}`.
`RUN_OPPORTUNITIES`, `VIEW_PROPOSAL`, `APPROVE_PROPOSAL`, `DISPATCH_CAMPAIGN` and
`EDIT_RULEBOOK` are `{OWNER}`. `require()` raises on an unregistered capability.

**Why a MANAGER may chat but not run the engine.** The copilot answers questions. The engine
**spends the salon's message wallet and sends to its customers** — an irreversible, outward-facing
action against the salon's own brand. That is an owner's decision, and it is the same line the
database already draws: `ai.approve_and_promote` and `ai.record_decision` both raise
`insufficient_privilege` unless `current_role_name() = 'OWNER'`, and all 19 `ai` tables are
OWNER-read. The registry does not invent a policy; it makes three existing agreements one
declaration.

**Why a registry rather than `if role != "OWNER"` per handler.** Doc 08 §9 specified it as prose,
which means it is re-implemented at each of the four places the engine is reachable, and the
fourth is where it gets forgotten. As a table, the control becomes a test:

```python
for cap in {RUN_OPPORTUNITIES, APPROVE_PROPOSAL, DISPATCH_CAMPAIGN, EDIT_RULEBOOK}:
    assert CAPABILITY_ROLES[cap] == frozenset({"OWNER"})
```

A reviewer catches a scattered check once. That test catches it forever.

**Why positive enumeration is non-negotiable.**
`041_role_enumeration_hardening.sql` exists because two functions decided authorization with
`IF v_role IN ('MANAGER','STAFF','APPRENTICE') THEN <check> END IF` — which reads as a security
control and **executes** as "if one of these three, check; otherwise don't". Adding
`RECEPTIONIST` to `public.user_role` therefore turned `ALTER TYPE ... ADD VALUE` into a privilege
escalation inside the function that exists to *be* the branch authorization boundary. `role not
in allowed` inherits that lesson at zero cost: RECEPTIONIST is denied today, and a sixth role is
denied the day it is added, with no code change and no migration.

**Why an unregistered capability raises.** A new `Capability` member with no role set fails
closed *and* fails a test — the two failure modes a security default should have.

**Why the refusal must be `NOT_PERMITTED` and not an empty result** (D-048). A MANAGER who asks
for offers and gets an empty list cannot distinguish "not your call" from "you have no customers
worth contacting" or from a broken engine. Silence is the worst available answer.

**The route guard is courtesy, not control.** `/ai/offers` gets an OWNER guard so a MANAGER does
not see a nav item that 403s — but the API refuses independently, because a hidden route is not
access control.

---

### D-061 — The engine gets its own meter: reserve-then-commit, on a ceiling separate from chat
**2026-08-25** · ACTIVE · Owner doc: [11 §4](11-engine-runtime.md#4-metering)

**Decision.** A `Meter` port with two adapters — `UserMeter` (interactive, the owner's chat
quota) and `ServiceMeter` (scheduled, an org-level engine budget, `user_id NULL`). The engine
**reserves** an estimated unit count immediately before the first `kind == "llm"` stage and
**commits** actuals after the last, refunding on failure. Refusal ends the run
`NO_ACTION / BUDGET_EXHAUSTED`. This needs a new migration, `ai_13`.

**Why not reuse `public.claim_ai_usage`.** Three blockers, each read off the snapshot rather than
assumed:

| Blocker | Evidence |
|---|---|
| It derives user and org **from the session** | `03-functions.md:224`. The scheduled path has no user by design — tenant comes from server-side enumeration, never request input (I4) |
| `release_ai_usage` is limited to "the calling user, the current org, a matching kind, and **the last 10 minutes**" | `03-functions.md:328`. An engine run can exceed 10 minutes, so a refund fails silently |
| `public.ai_usage_ledger` has RLS enabled and **no policy** | `11-security.md`. Correct and fail-closed — and it means the engine cannot INSERT directly |

**Why reserve-then-commit rather than claim-then-hope.** **Most runs correctly do nothing.** A
branch at `maturity_stage = 0`, inside `COOLDOWN_ACTIVE`, or at `OCCUPANCY_HIGH` ends at S0
having spent nothing. Charging a quota unit for that teaches the owner the feature is expensive
noise, and it destroys the one question the usage ledger exists to answer — *which salons are
unprofitable?* Deriving the bracket from `Stage.kind` (D-059) means the driver enforces this
rather than a stage remembering to.

**Why separate ceilings.** One pool means a weekly scan can eat the chat allowance — and chat is
the thing the owner notices and pays for. A scan that quietly consumes Monday's assistant is a
support ticket that never mentions the scan.

**The meter is a backstop, not the control.** Engine spend is already bounded structurally: S1–S3
narrow to ~30 candidates before anything expensive runs, which is ~4 batches of 8 plus one copy
pass. That architecture is what makes the engine affordable, and the same constraint is what
makes a 90-second interactive turn possible at all. The meter catches the case where a bug makes
that false — a finder returning 4,000 candidates. Which is why refusal is **hard** and terminal:
a partial send is the one outcome an owner cannot reason about.

**`prompt_version` is a recorded column, not a comment.** With it, a copy regression bisects to a
prompt change. Without it, the question "did last Tuesday's edit change the copy?" is
unanswerable after the fact.

---

### D-062 — `db-snapshot/` outranks every document, including this one, about schema state
**2026-08-25** · ACTIVE · Owner doc: [`db-snapshot/AI_PROTOCOL.md`](../../db-snapshot/AI_PROTOCOL.md)

**Decision.** Before any claim about the database, and before writing any migration, run
`python scripts/snapshot_db.py --check`. Quote `01-tables.md`, `02-policies.md` or
`03b-function-bodies.sql`, then reason about the quote. The 60+ files under
`salon-erp-base/docs/migrations/` are **history, not state**. Every migration commits together
with its snapshot diff, and that diff is the proof of what changed.

**Why this needed recording.** `AI_PROTOCOL.md` and the snapshot tooling landed 2026-08-22,
*after* all eleven architecture documents were written, so none of them referenced it and
`EXECUTION_GUIDE`'s session prompts said only "verify against the live database" — a weaker
instruction that a session satisfies by running one query.

**What one `--check` found on 2026-08-25**, none of it visible in any document:

- The committed snapshot said 74 tables and 869 columns. Live had **85 and 992**.
- An entire **inventory module** — 11 tables, 5 functions, 1 trigger — exists in production with
  **no migration file for any of it**. The drift verdict counts did not move, which is how you
  know: no tracked file claims those objects.
- `public.adjust_inventory_stock` is `SECURITY DEFINER` with `EXECUTE` granted to **`anon` and
  `PUBLIC`**, and its self-labelled "Security Check" verifies only that the product exists — no
  membership check, and no check that the caller-supplied `p_branch_id` belongs to the product's
  `organization_id`.

**Why the third item is the engine's problem.** `inventory_products.cost_price` is the best COGS
source in the schema, and the margin floor is the engine's hardest veto (D-054). **A veto
computed from anon-writable data is not a veto.**

**The general rule.** A plan document describes what someone intended. The snapshot describes
what is true. When they disagree the snapshot wins, and the plan is the thing that gets edited.

---

### D-063 — A zero cost price is MISSING, never a 100% margin
**2026-08-25** · ACTIVE · Owner doc: [08 §7](08-opportunity-finder.md#7-s5--take-step)

**Decision.** COGS of zero is treated as absent: set `used_assumed_cogs = TRUE`, use the
platform assumption, and surface the warning on the proposal screen. Zero is never taken at face
value in the margin formula.

**Why.** There are now two COGS sources and they fail differently.
`catalog_items.cost_price numeric(10,2)` is **nullable** — absence is honest and the existing
`used_assumed_cogs` path handles it. The inventory module's
`inventory_products.cost_price numeric(12,2)` is **`NOT NULL DEFAULT 0`** — so an unfilled cost
arrives as a *number*, and `(price − discount − 0) / (price − discount)` computes a **100%
margin**, which clears every floor.

**That is the worst possible failure of the most important veto**: it does not error, it does not
warn, and it does not merely admit a marginal discount — it admits *every* discount, on exactly
the products nobody has finished setting up. A veto that silently becomes a no-op is worse than
no veto, because the proposal screen will report that the margin floor was checked.

**Which source is authoritative is an open owner decision** (`EXECUTION_GUIDE` §6 item 6), and
S12 must stop and ask. This decision governs only the treatment of zero, which is settled
regardless of the answer.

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
| D-052 | granting `ai_gateway` without `INHERIT FALSE` | the gateway would read rows ambiently when claims injection was skipped, instead of failing closed |
| D-053 | a `religion` column, or name-based community inference | unreliable on Indian surnames, sensitive data under DPDP 2023, and it does not fix the actual failure — which is the *assertion* in the copy, not the timing |
| D-053 | suppressing `IDENTITY_BOUND` festivals entirely | throws away the busiest revenue week; `CAPACITY` copy carries no claim about the recipient |
| D-054 | per-salon `offer_catalog` rows | 36,000 rows at 1500 branches and no way to fix a mistake once; behaviour belongs in the join, not in forked data |
| D-054 | `brand_risk` or `margin_pct` as a scoring term | a high-uplift customer then carries a brand- or margin-destroying discount to a positive total |
| D-055 | gating loyalty offers on `enable_wallets` | the flag exists but no balance storage does — it would promise points that cannot be issued or spent |
| D-053 | comparing `salon_profiles.state` to `region_scope` directly | the column is free text (`ProfileTab.tsx:226`), so `"Maharashtra" = ANY('{MH}')` is false and `REGIONAL_ONLY` festivals never fire — **silently**. Go through `ai.state_code()` |
| D-053 | zone names (`NORTH`, `WEST`) in `region_scope` | there is no zone column to compare against; enumerate ISO-3166-2 state codes even when verbose |
| D-056 | hand-writing `ai_10_seed_festivals.sql` | a gate relies on a session choosing to stop; a build script that cannot emit an uncited date removes the choice |
| D-057 | assigning the card renderers to S8 | they are A6, already owned by S6; two sessions editing `MessageRenderer.tsx` in parallel |
| D-057 | waiting for a production dump before Phase 0 | 23 customers / 6 weeks is ~20× short of the bar; there is nothing to sanitise |
| D-057 | reporting a synthetic calibration result as a pass | recovering your own generator's parameters proves nothing about real customers |
| D-058 | promoting `offer_lab/pipeline.py` into `finders/regular_due/` | it cleared the bake-off bar in **0 of 6** archetypes and moved precision backwards in four; "a move, not a rewrite" is the wrong instruction for the loser of its own validation |
| D-058 | platform-level prior borrowing at current scale | measured −19.7% gap bias and a 6.0× selected ratio; with ten branches there is no segment large enough to borrow from safely |
| D-058 | hysteresis (R5) | conditional on stability < 0.30, and there is no case for complexity in the ranking path of a one-liner |
| D-059 | "no `fastapi`" as the purity test | it passes while the engine constructs a gateway, a model client and a clock — so path equivalence (I9) and holdback determinism stay unassertable |
| D-059 | twelve inline stage blocks in `run()` | twelve chances to forget the `run_steps` row, and the stage that forgets it is invisible in exactly the funnel being debugged |
| D-059 | hardcoding "reserve before S4" | inserting a stage then silently moves the billing boundary; derive it from `stage.kind` |
| D-060 | `if role != "OWNER"` per handler | four reachable entry points means four implementations, and the fourth is where it gets forgotten |
| D-060 | `role not in DENIED` | this is the 041 bug class: adding an enum value became a privilege escalation in the branch authorization boundary itself |
| D-060 | giving MANAGER any money-facing capability | the engine spends the message wallet and reaches the salon's customers; the database already draws the line at OWNER |
| D-060 | an empty result as the refusal | indistinguishable from "no customers worth contacting" and from a broken engine (D-048) |
| D-061 | `claim_ai_usage` for the scheduled path | it derives identity from the session, the engine has no user by design, and `release_ai_usage` expires after 10 minutes |
| D-061 | one quota pool for chat and the engine | a weekly scan eats the allowance for the thing the owner actually notices |
| D-061 | claim-then-hope metering | most runs correctly do nothing; billing them teaches the owner the feature is expensive noise |
| D-062 | reasoning about schema from a migration file or from memory | one `--check` found 11 undocumented tables, 123 columns and an anon-executable cross-tenant write that no document mentioned |
| D-063 | treating `cost_price = 0` as a real cost | it computes a 100% margin, so the hardest veto silently admits *every* discount on exactly the products nobody finished setting up |
