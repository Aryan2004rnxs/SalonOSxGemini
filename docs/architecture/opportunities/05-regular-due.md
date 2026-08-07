# 05 — Regular due

`app/opportunities/finders/regular_due/` · code `regular_due` · priority **30** ·
`requires_maturity = 1`

> **GATED.** This is the only finder whose trigger is an *inference* rather than a fact. It
> must not ship until Phase 0 in
> [`plans/workflow/regular_offer_planning/SELECTION_VALIDATION.md`](../../../plans/workflow/regular_offer_planning/SELECTION_VALIDATION.md)
> has run and its acceptance criteria are met or consciously waived. The other four finders
> ship without it.

This document is the architecture. The statistical design is the existing plan
(`plans/workflow/regular_offer_planning/IMPLEMENTATION_PLAN.md` §4 L0–L5), reused verbatim —
**not re-derived here.** Where the two disagree, the plan wins on formulas and this file wins
on module boundaries.

---

## 1. What it finds

Customers who are drifting past **their own** normal interval for **a specific service**, and
whose return can plausibly be pulled forward at a profit.

Everything hard about this system lives here: "their own normal interval" is a statistical
estimate from very little data, "drifting" is a judgment about a distribution, and
"plausibly pulled forward at a profit" needs an incrementality estimate nobody has yet.

It is priority 30 — lowest — for exactly that reason. **The one class whose trigger we
inferred should yield to every class whose trigger is a fact.**

---

## 2. Why it is a sub-package, not a module

```
finders/regular_due/
  __init__.py        the Finder implementation; thin
  lifecycle.py       state assignment (SHARED — see below)
  shrinkage.py       hierarchical gap estimation           L2
  uplift.py          target gap, annual gain               L3
  incrementality.py  dispersion, window position, Weibull  L4
  ranker.py          light rank, per-service dedup, cap    L5
```

Every other finder is one file. This one is five, because it has five *independently
testable* stages, each with its own failure mode, and Phase 0 tests them individually. A
single 600-line module would make "gap bias failed but discrimination passed" impossible to
localise.

`lifecycle.py` is **shared state, not this finder's private code** — `churned` and
`festival` both read `ai.customer_lifecycle`. It sits here because this finder is its
heaviest consumer. **If a third consumer needs to change it, move it to
`app/data/lifecycle.py`** and update [../10](../10-file-layout.md). Do not copy it.

---

## 3. Trigger definition

Per **(customer × service)**, not per customer. This is the correction that matters most.

```
current_gap(c,s)    = shrunk median inter-visit gap for this customer and service
position_in_window  = days_since_last(c,s) / current_gap(c,s)
lifecycle_state     = f(position_in_window, absolute days)
candidate when      lifecycle_state IN ('DUE','OVERDUE') AND NET(c,s) > 0
```

### Per-service scoping

A woman with a 5-week haircut cycle and a 10-week colour cycle is **two rhythms in one
person**. A per-customer median describes neither. She can legitimately be a target for
colour and a skip for haircut in the same week, and a per-customer model cannot express
that.

This is also why `WOMENS_PREMIUM` is one of the six archetypes in `SELECTION_VALIDATION.md`:
multi-clock customers are the case where a per-customer median is most confidently wrong.

### Lifecycle states — the routing gate

| State | Definition | This finder |
|---|---|---|
| `NEW` | 1 visit, < 45 days | no (Phase 2) |
| `ACTIVE` | inside their own cycle | **no — they're coming.** Discounting here is pure margin donation |
| `DUE` | 1.0–1.3 × median gap | yes, only if `NET > 0` |
| `OVERDUE` | 1.3–2.0 × | yes |
| `AT_RISK` | ≥ 2.0 × or 100–180 days | no — [02-final-callback](02-final-callback.md) |
| `LAPSED` / `DORMANT` / `DEAD` | | no — [03-churned](03-churned.md) / [04-festival](04-festival.md) |

**The states are the routing gate; the Weibull is a soft multiplier inside targetable
states.** The explainable mechanism is load-bearing: *"she's OVERDUE"* beats *"her survival
probability was 0.31"* when an owner asks why someone wasn't targeted, and the owner asking
that question is the moment the product is won or lost.

### The median-gap computation must match the shipped UI

`get_recall_context` (`020_recall_context.sql:194-215`) already computes a customer's median
gap for the recall prefill. **This finder must produce the same number for the same
customer** — group COMPLETED invoices by branch-local date, `LEAD(visit_date) OVER (ORDER BY
visit_date DESC)`, discard NULL and ≤ 0 gaps, `percentile_cont(0.5)`.

Two notes:

- **MEDIAN, matching shipped code.** `AI_CAMPAIGN_ENGINE.md` specifies mean + stddev; that
  file is out of scope. A divergence here means the AI and the recall UI show different
  numbers for the same customer, side by side, in front of the owner.
- `get_recall_context` **cannot be called from the service path** — it raises
  `insufficient_privilege` when `current_org_id()` is NULL (`020:151-155`). Under Mode A
  (claims injection) it works; under Mode B it does not. So the logic is **reimplemented in
  `data/gaps.py`** and used by both paths, and a test asserts the two agree on fixtures.
  See [../02 §2](../02-identity-and-data-access.md).

---

## 4. The five stages

Formulas are the plan's; this section fixes ownership and the specific corrections that must
survive into code.

### L2 — Hierarchical shrinkage · `shrinkage.py`

```
current_gap(c,s) = w · median(c,s) + (1 − w) · prior(s, level)
w    = n(c,s) / (n(c,s) + k(s))
k(s) = σ²_within_customer(s) / σ²_between_customers(s)
```

Cascade: **customer → branch → segment (pricing_tier + salon_type) → platform →
`ai.service_cadence.typical_cycle_days`**.

Empirical Bayes rather than a hard rule ("customer median if ≥3 gaps, else branch median")
because the hard rule has a **discontinuity**: a customer's estimate jumps the moment their
third visit lands, and with it their lifecycle state. Shrinkage fades smoothly with no
threshold.

`k(s)` is **derived, not tuned.** Services where customers are individually consistent but
differ from each other (haircuts) get low `k` → trust the individual quickly. High
internal-variance services (facials, seasonal) get high `k` → stay near the prior.

**Required correction, carried from the plan:** every level needs a **minimum-support floor
of ≥30 gap observations** before it may serve as a prior; skip to the parent otherwise.
Without it, a segment with 4 customers becomes a "prior" noisier than the data it smooths,
while appearing authoritative. **Cross-archetype prior contamination is the single largest
statistical risk at 5 salons** and is a named test axis in `SELECTION_VALIDATION.md`.

Every estimate carries `interval_basis` (`CUSTOMER_MEDIAN` / `SINGLE_GAP` / `BRANCH` /
`SEGMENT` / `PLATFORM` / `CADENCE_SEED`) — the same honesty label `get_recall_context`
already returns. It is not decoration: it is what the owner-facing "how sure are we" reduces
to, and it is what makes a Phase 0 failure diagnosable.

The hierarchy does double duty: pooling across branches is also the **statistical power**
mechanism for calibration. At 10 salons it is not a fallback — it is how the platform learns
anything at all.

### L3 — Uplift · `uplift.py`

```
target_gap   = max(service_floor_days(s), α(s) × current_gap(c,s))
annual_gain  = 365/target_gap − 365/current_gap
gross_uplift = annual_gain × AOV(c,s) × margin_pct(s)
```

`service_floor_days` is **per cadence class, not global.** The plan's "a 35-day haircut
cannot compress below 25" is right for haircuts and wrong for facials (21) and keratin (90).
A global floor is the kind of constant that looks harmless and silently breaks one service
category.

`α(s)` (compression aggressiveness) seeds by cadence class: RAPID 0.92 → RARE 0.80. Compress
low-frequency services harder — 60→48 days is worth far more than 28→25. **`α` is the
parameter feedback edge 3 corrects** (§7).

### L4 — Incrementality · `incrementality.py`

```
position_in_window = days_since_last(c,s) / current_gap(c,s)
dispersion         = IQR of the customer's own gaps, shrunk toward segment IQR (same L2 machinery)
P(active|Δt)       = exp(−(position_in_window / η)^β)        Weibull; seeds η = 2.2, β = 2.5
incrementality     = f(dispersion, position_in_window) × P(active|Δt)
NET(c,s)           = gross_uplift × incrementality − discount_cost
```

`f()`: tight IQR **and** inside the normal window → low (they're coming Tuesday regardless;
a discount is pure margin donation). Wide IQR **or** well past normal → high.

#### The bootstrap circularity, and its resolution

`NET` needs `discount_cost = visits × discount × P(redeem)`. `P(redeem)` comes from holdback
data. Holdback data needs sends. Sends need `NET > 0`. **This cannot bootstrap.**

Resolution: **maturity Stage 1 permits only mechanisms where `discount_cost ≈ 0`** — a free
add-on consuming idle stylist labour already paid for. So `NET > 0` nearly automatically,
sends happen on day one, and every send produces a `P(redeem)` label.

**Stage 1 being add-on-only is arithmetic necessity, not caution.** Anyone who "simplifies"
it later by enabling percentage discounts at Stage 1 reintroduces a circular dependency that
will look like a tuning problem for months.

#### Feature logging now, model later

40 sends × 10 branches × 12% redemption ≈ 48 positive labels/month. Logistic regression on 5
features wants ~250 positives (≈5 months); gradient boosting several thousand rows (12–18
months). **Build `ai.ranking_features` now** — features cannot be retroactively reconstructed
as they were at send time, and that is the one thing a later model cannot recover. **Do not
build the model.**

### L5 — Light ranker · `ranker.py`

```
NET'(c,s) = NET(c,s) + λ · annual_gain(c,s)        λ from business_goal
s*(c)     = argmax_s NET'(c,s)                     ONE message per customer per period
keep NET' > 0, rank desc, cap at capacity across the REDEMPTION WINDOW
```

**Required correction, carried from the plan:** the original knapsack sizes
`N = available_slots × conversion_factor` against *this period's* capacity. But compressed
visits land across `~target_gap`, not this week. Sizing against this week's empty slots
**systematically over-sends.** Size against capacity across the **redemption window**, minus
already-booked load.

Output: top ~8 for the per-class cap. Everything past this line is expensive.

---

## 5. Salon adaptivity — the measured coefficient

The requirement was an internal agent that adapts to salon type: churny → filter harder;
loyal → select more. **Correct goal, wrong mechanism.** Here it is one query:

```
regularity_index(branch) = median over customers of ( IQR(own gaps) / median(own gaps) )
```

| Index | Clientele | Effect |
|---|---|---|
| < 0.35 | clockwork (barbershop) | most customers have a real rhythm; `DUE` means something. Higher cap, tighter window |
| 0.35–0.70 | mixed | defaults |
| > 0.70 | drifters (walk-in unisex) | few customers have a rhythm to compress. **Lower cap, require `OVERDUE`+, raise the `NET` floor** |

Why not an LLM: there is **no ground truth for "loyal"**, so a model's answer can never be
calibrated, and it will vary across runs on identical data. Coefficients that drift silently
between runs are unfalsifiable and undebuggable.

The measured index is explainable to the owner (*"your customers vary a lot in when they come
back, so we're being selective"*), testable, and it is **literally the axis the six
archetypes in `SELECTION_VALIDATION.md` vary along** — so Phase 0 validates it at no extra
cost.

What the LLM *should* do here: **draft** the initial rulebook for owner approval, **explain**
why a coefficient moved, and **read** `customer_notes` free text at S4. That last one is
genuinely irreplaceable and the only qualitative data in the schema.

---

## 6. Class-specific suppressions

| Condition | Reason |
|---|---|
| `lifecycle_state = 'ACTIVE'` | `LIFECYCLE_ACTIVE` — the largest exclusion by count, and correct |
| `NET'(c,s) <= 0` | `NET_NON_POSITIVE` |
| `interval_basis = 'NO_HISTORY'` | `NO_INTERVAL_BASIS` — one visit gives nothing to compress |
| `interval_basis IN ('SEGMENT','PLATFORM','CADENCE_SEED')` **and** `regularity_index > 0.70` | `INTERVAL_TOO_UNCERTAIN` — a platform prior applied to a chaotic salon is a guess about a guess |
| Offered in the previous period and `NET` has not risen materially | `HYSTERESIS` — see below |
| Higher-priority finder took them | `DEFERRED_TO_<code>` |

**Hysteresis** exists because ranking near the cap boundary is noise-dominated: a customer
just below the line one week and just above it the next produces a selection set that churns
without new information. A customer selected last period needs a **materially higher** `NET`
to be reselected. `SELECTION_VALIDATION.md` sets the trigger for adding it: stability
(week-over-week Jaccard) below 0.30.

---

## 7. Feedback edges this finder owns

| # | Signal | Updates | Cadence |
|---|---|---|---|
| 1 | redemption rate | `P(redeem)` prior → L4 | weekly, platform-pooled |
| 2 | holdback vs treated | incrementality prior → L4 | quarterly, pooled |
| **3** | **realised compression** | **`α(s)` → L3** | monthly |
| 4 | realised margin | cost confidence | monthly |

**Edge 3 is in no prior spec and matters most.** You targeted a 28-day customer for a 24-day
return — did they come at 24, or at 27? If systematically 27, then `α = 0.85` is too
aggressive, `annual_gain` is overstated, and **every** `NET` in the system is inflated.
Nothing else catches this. You would keep believing an uplift you are not getting, and every
other metric would look fine.

Edge 2 is the revenue story, and only the holdback produces it:

```
incremental_revenue = revenue(treated) − revenue(control) × (n_treated / n_control)
NET_CONTRIBUTION    = incremental_revenue × margin_pct − discount_given − message_cost
```

Without a control the honest statement is only *"23 people who got an offer came in"*, which
says nothing about causation.

---

## 8. Edge cases

| Case | Handling |
|---|---|
| **Zero customers** | S0 `INSUFFICIENT_HISTORY`. **The algorithm must not run.** V0 in the volume ladder; a mandatory assertion, not a nicety |
| **12 customers, 1–2 visits each** | zero gap observations exist *anywhere*, so no level of the cascade has support. Every candidate gets `NO_INTERVAL_BASIS`. **V1 is the sharpest test in Phase 0** |
| Customer with exactly 1 gap | `interval_basis = 'SINGLE_GAP'`, heavily shrunk toward the prior. A data point, not a pattern — the same honesty `get_recall_context` already applies |
| Customer with 2 services, one DUE one ACTIVE | `argmax` picks the DUE service. Correct, and the reason for per-service scoping |
| Two services both DUE | one message; the higher `NET'` wins. The other is **not** deferred to next week — re-evaluated fresh, since `position_in_window` will have moved |
| `AOV(c,s)` NULL (service never billed to them) | not a candidate for that service. Do not substitute the branch average — that manufactures an uplift estimate for a service they have never bought |
| All `cost_price` NULL | `assumed_service_margin_pct` by margin band, `used_assumed_cogs = TRUE`, **surfaced in the UI**. Every projection built on an assumption must look different from one built on data |
| `median_gap = 0` | impossible after distinct-day grouping, but guard with `NULLIF` anyway. A zero here divides into `position_in_window` and produces infinity |
| Salon changed its service menu (item deactivated) | gap history keyed on `catalog_item_id`; an inactive item cannot be scoped by S5's take-step filter, so it drops out mechanically |
| Salon closed for 3 weeks | every customer's `position_in_window` inflates simultaneously; the whole list reads `OVERDUE`. **Same `INSUFFICIENT_RECENT_ACTIVITY` preflight as [03](03-churned.md)** — fewer than 5 COMPLETED invoices in 30 days → `NO_ACTION`. The salon's gap is not the customers' drift |
| Seasonal salon (bridal) | `SEASONAL_BRIDAL` archetype; **the algorithm is expected to abstain.** Abstention is the correct output, and Phase 0 asserts it |
| Price changed since their last visit | `AOV(c,s)` is historical; the offer is priced from the current rate card. Note the basis in the projection, as the analyst does |

---

## 9. Testable properties

Beyond the shared engine properties in [../08 §13](../08-opportunity-finder.md#13-testable-properties):

1. **V0 refusal** — zero customers → `NO_ACTION / INSUFFICIENT_HISTORY`, and **zero**
   candidates. Non-negotiable.
2. **V1–V2 refusal** — 12 and 40 customers with 1–2 visits → zero selections.
3. **Median matches the UI** — for 20 fixture customers, `data/gaps.py` and
   `get_recall_context` return the same `suggested_days`. **The test that prevents the
   worst-looking bug in this system.**
4. **Support floor** — a segment with 12 observations is skipped as a prior; the cascade
   reaches platform.
5. **Shrinkage continuity** — adding a third gap moves `current_gap` smoothly; no jump
     beyond a stated tolerance.
6. **Per-service independence** — a customer DUE for colour and ACTIVE for haircut yields
   exactly one colour candidate.
7. **`ACTIVE` is never selected**, at any `NET`.
8. **Redemption-window capacity** — a branch fully booked this week but open across the
   window is **not** capped to zero.
9. **`regularity_index` adaptivity** — `UNISEX_CHAOTIC` selects strictly fewer than
   `BARBER_TIGHT` at equal population.
10. **Dormant branch** — 2 invoices in 30 days → `INSUFFICIENT_RECENT_ACTIVITY`, not a
    whole-list blast.
11. **Hysteresis** — the same customer at the cap boundary in consecutive periods is not
    reselected without a material `NET` rise.
12. **`NULLIF` guards** — `median_gap = 0`, `dwell = 0`, `capacity = 0` do not raise.

---

## 10. Relationship to Phase 0

`SELECTION_VALIDATION.md` is the gate; this file is the destination. The mapping:

| Phase 0 artefact | Becomes |
|---|---|
| `scripts/offer_lab/pipeline.py` | `finders/regular_due/*` — a **move**, not a rewrite |
| `gen.py`, `simulate.py`, `load_real.py` | stay in `scripts/offer_lab/`, never shipped |
| the archetype fixtures | `tests/fixtures/archetypes/` |
| the metric definitions | the regression suite |

Phase 0's harness reuses these formulas verbatim **so that promoting the code is a move.**
That is why the two hard rules exist there: `pipeline.py` may not import `gen.py` or
`simulate.py` (enforced by test), and `load_real.py` asserts read-only by attempting a write.

**What Phase 0 can prove:** cold-start refusal, gap calibration, discrimination, donation
rate, stability, non-degeneracy, sensitivity, prior contamination.

**What it cannot prove:** uplift, `P(redeem)`, which mechanism suits whom. Those need the
holdback, which is why it ships with the first send.

So Phase 0's honest verdict is *"the model correctly identifies who is drifting, and mostly
avoids people who were coming anyway."* It cannot say *"offers work."*

---

## 11. Change budget

| File | Change |
|---|---|
| `app/opportunities/finders/regular_due/*` | five modules |
| `app/opportunities/registry.py` | one line |
| `app/data/gaps.py` | gap derivation (shared with the analyst and the recall parity test) |
| `app/data/recency.py` | derived last-visit (shared) |
| `app/opportunities/finders/regular_due/lifecycle.py` | shared state; see §2 |
| `salon-erp-base/docs/migrations/ai/ai_02_*.sql` | `service_cadence` |
| `salon-erp-base/docs/migrations/ai/ai_04_*.sql` | `customer_lifecycle`, `customer_features` |
| this document | any behaviour change |

The largest budget of the five finders, and the reason it ships last.
