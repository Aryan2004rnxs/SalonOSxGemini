# 03 — Churned

`app/opportunities/finders/churned.py` · code `churned` · priority **50** ·
`requires_maturity = 1`

---

## 1. What it finds

Customers who have stopped coming — far enough past their own rhythm that they are not
"late", they are **gone** — and who were worth enough while they were coming to justify one
attempt at getting them back.

The word doing the work is **one**. A win-back is a single, well-aimed attempt, not a
campaign. Repeated attempts on the same person are how a customer list becomes a spam list
and how a shared WhatsApp number loses its quality rating.

---

## 2. Trigger definition

```
lifecycle_state = 'LAPSED'                       -- 180–365 days since last visit
AND visit_count >= churn_min_visits              -- rulebook, default 2
AND winback_attempts < 2
AND days_since_last_visit >= 180
```

### `LAPSED` is derived from invoices, never from `last_visit_date`

`customers.last_visit_date` is a **cache**, written only by `upsert_walkin_customer` (018)
and only when `p_stamp_visit = TRUE` (`018:185-188`). Any invoice path that doesn't route
through that RPC leaves it stale. A customer who visited last month with a stale cache
would be classified `LAPSED` and receive *"we miss you — it's been a while"* — which is
both false and embarrassing in front of a customer standing at the counter next week.

Recency is derived once, in `app/data/recency.py`:

```sql
SELECT max((i.created_at AT TIME ZONE tz)::date)
  FROM public.invoices i
 WHERE i.customer_id = $1 AND i.org_id = $2 AND i.status = 'COMPLETED'
```

This mirrors the `visit_days` CTE in `get_recall_context` (`020:194-205`) exactly — same
`AT TIME ZONE`, same `status = 'COMPLETED'`, same distinct-days grouping. **It must stay
numerically identical**, because the recall UI and this finder will otherwise show
different "last seen" dates for the same customer in front of the same owner. That single
inconsistency destroys more trust than a wrong offer does.

The same defect exists today in `get_customer_insights(focus="lapsed")`
(`app/tools/customers.py:71-80`), documented in
[../06 §6](../06-fast-path-tools.md#6-known-defect-to-fix). Fix it in `data/recency.py` and
point both at it.

### `churn_min_visits = 2` — why one-visit customers are excluded

A single-visit customer who never returned is not churned; **they were never acquired.**
Nothing was established to win back, the message has no shared history to reference
(`hivance_we_miss_you_v1` needs a "usual service" variable), and the observed conversion on
one-visit win-backs is low enough everywhere that spending a shared-number message slot on
them costs the platform more than it returns.

Their genuine play is a **first-visit follow-up within days**, which is a different finder
nobody has built (see [README §6](README.md#6-adding-a-sixth-finder)).

### `winback_attempts < 2` — and what happens at 2

Counted from `ai.contact_ledger` where `workflow_code = 'churned'`, all time, no window.
Two failed attempts → the nightly lifecycle job sets the customer `DEAD`.

`DEAD` is **budget protection expressed as a state**, which is the point: no future finder,
however it is written, can accidentally message them, because the state list gates it. A
rule written as a filter inside one finder protects only that finder.

`DEAD` is not permanent in the real world — if they walk in and get billed, the nightly
recompute returns them to `ACTIVE` and `winback_attempts` resets. They came back on their
own, which is the outcome we wanted.

---

## 3. Score within class

```
in_class_score = 0.40 · value_term
               + 0.30 · loyalty_term
               + 0.20 · recoverability_term
               + 0.10 · breadth_term
```

| Term | Definition | Why |
|---|---|---|
| `value_term` | percentile of the customer's **lifetime** COMPLETED revenue within the branch | on a win-back, lifetime value beats AOV — a modest spender over 14 visits is worth more than one big-ticket visit |
| `loyalty_term` | `min(visit_count / 6, 1.0)` | someone who came 8 times had a real relationship; something specific broke, and specific things can be fixed |
| `recoverability_term` | `1 − min(days_since_last / 365, 1.0)` | 190 days is far more recoverable than 350. Falls to 0 exactly where `DORMANT` begins |
| `breadth_term` | 1.0 if they used ≥3 distinct services, else 0.5 | breadth of use signals they valued the salon, not one stylist who has since left |

**Deliberately absent: any "reason they left" estimate.** The schema cannot support it.
Attempting it would produce a confident guess with no ground truth — exactly the class of
output invariant I1 exists to prevent. What *can* help is `customer_notes` free text, and
that is read by the LLM at S4, not scored here.

---

## 4. Targetable lifecycle states

`LAPSED` only.

| State | Why not |
|---|---|
| `AT_RISK` (≥2× gap, or 100–180d) | belongs to [02-final-callback](02-final-callback.md) and to `regular_due`. Reaching in here would mean two classes competing for the same person with different messages, and the `AT_RISK` register (*"time for your next visit"*) is right while *"we miss you"* is premature and slightly insulting |
| `DORMANT` (>365d) | **major festivals only** ([04-festival](04-festival.md)). Past a year, a win-back offer converts at near zero; a Diwali greeting is a plausible reason to reappear |
| `DEAD` | never, by design |

The state boundaries are what make this finder cheap: it does not need to decide whether
someone is "really" churned. `ai.customer_lifecycle`, recomputed nightly by pure SQL,
already decided.

### Salon-adaptivity: the measured index, applied here

`regularity_index(branch) = median over customers of ( IQR(own gaps) / median(own gaps) )`.

| Index | Clientele | Effect on this finder |
|---|---|---|
| Low (< 0.35) | clockwork — barbershop | 180 days is *far* past their rhythm; nearly all `LAPSED` are genuinely gone. **Select more**, up to the class cap |
| High (> 0.70) | drifters — walk-in unisex | a 200-day gap may be their normal. **Filter harder**: raise the floor to `max(180, 2.5 × branch_median_gap)` and cut the class cap |

This is the requirement *"churny clientele → filter harder; loyal clientele → select more"*,
implemented as one measured number rather than a model's opinion. It is measured, testable,
explainable to the owner, and it is literally the axis the archetypes in
`SELECTION_VALIDATION.md` vary along — so Phase 0 validates it without extra work.

---

## 5. Offer bias

This is the **one class where a real discount is the right instrument.** The customer has
already stopped paying full price — they've stopped paying anything. There is no price
integrity left to protect on a relationship that has ended, and no habituation risk from a
single terminal attempt.

| Mechanism | Fit | Reason |
|---|---|---|
`WINBACK_LAPSED` | **best** | purpose-built primitive (`plans/offers.md` #14, rated High across all four tiers) |
`DISCOUNT_PCT` | good | genuinely appropriate here, and nowhere else in this system |
`BUNDLE` | good | rebuilds a multi-service habit rather than a single transaction |
`ADDON_FREE` | ok | weaker pull for someone who has disengaged entirely |
`THRESHOLD` / `SUBSCRIPTION` | **wrong** | asks for commitment from someone who has demonstrated none |

The margin floor and `max_discount_pct` still apply as hard vetoes in S5. "A discount is
appropriate" does not mean "any depth is appropriate", and the depth non-escalation rule in
S6 still holds against their previous offer if they had one.

`validity_days = min(rulebook_default, 21)` — long enough to plan a visit around, short
enough to be a reason to act.

**Register.** `hivance_we_miss_you_v1` (header `We miss you`) carries a *usual service*
variable so the message can reference what they actually used to book. T9's `Special offer`
header is the wrong register — a lapsed customer reading "Special offer" learns they're on
a list. Until that template is approved, this finder still runs on T9, and the warmth has
to live in `{{3}}`.

---

## 6. Class-specific suppressions

| Condition | Reason | Why |
|---|---|---|
| `winback_attempts >= 2` | `WINBACK_EXHAUSTED` | and the nightly job promotes them to `DEAD` |
| `visit_count < churn_min_visits` | `NEVER_ACQUIRED` | §2 |
| Any `churned` send in the last 180 days | `WINBACK_COOLDOWN` | a second attempt a month later is not a new idea, it's nagging |
| `days_since_last_visit > 365` | `LIFECYCLE_DORMANT` | shared state gate |
| Selected by a higher-priority finder | `DEFERRED_TO_<code>` | S7 |

`WINBACK_COOLDOWN` at 180 days is much wider than the shared 21-day contact floor, and
deliberately so. The shared floor stops over-messaging; this one encodes that **a win-back
is a distinct event, not a cadence.** Two attempts spaced six months apart are a strategy;
two spaced three weeks apart are noise.

---

## 7. Edge cases

| Case | Handling |
|---|---|
| Stale `last_visit_date` says lapsed, invoices say last week | derived recency wins. **Never** read the cache for this decision |
| Zero COMPLETED invoices but `visit_count > 0` in some other counter | not a candidate — COMPLETED invoices are the only definition of a visit |
| Customer visited **another branch** of the same org | `customers` is unique on `(org_id, phone_number)` with `branch_id` separate. Derive recency **org-wide**, target **per branch**. Otherwise branch A wins back someone who has simply been going to branch B — visible to the customer and mildly insulting |
| Refunded or cancelled last visit | excluded by `status = 'COMPLETED'`. A refunded final visit is a churn *signal*, but reading it as a visit would delay `LAPSED` by months |
| `LAPSED` and birthday in the window | birthday wins (100). Better message, better moment |
| Whole branch dormant (owner stopped using Hivance for 6 months) | every customer floods into `LAPSED` at once. **`INSUFFICIENT_RECENT_ACTIVITY` preflight**: if the branch has fewer than 5 COMPLETED invoices in the last 30 days, `NO_ACTION`. The salon's own gap is not the customers' churn, and blasting the entire list on the owner's return is the single worst thing this system could do |
| `accepts_marketing = FALSE` | shared `OPTED_OUT`. Frequently true for older rows; expect a large funnel exclusion here and show it |
| Phone number reassigned to a different person | unknowable. The 180-day cooldown and the 2-attempt cap bound the damage |

The dormant-branch case is the one to build a fixture for. It is rare, entirely plausible,
and its blast radius is the whole customer list.

---

## 8. Testable properties

1. **Derived recency, not the cache** — set `last_visit_date` to 400 days ago and a
   COMPLETED invoice to 10 days ago; assert **not** a candidate.
2. **Cross-branch** — last visit at branch B 20 days ago; branch A's run does not select
   them.
3. **`churn_min_visits`** — a 1-visit customer 200 days out gets `NEVER_ACQUIRED`.
4. **Attempt cap** — after 2 ledger rows, `WINBACK_EXHAUSTED`, and the nightly job sets
   `DEAD`.
5. **Return resets** — a `DEAD` customer with a new COMPLETED invoice becomes `ACTIVE` and
   `winback_attempts` resets to 0.
6. **180-day cooldown** — one attempt 90 days ago blocks a second.
7. **Dormant branch** — a branch with 2 invoices in 30 days returns
   `INSUFFICIENT_RECENT_ACTIVITY`, not 200 candidates. **The highest-value test here.**
8. **`regularity_index` adaptivity** — the `CHAOTIC` archetype selects strictly fewer than
   `BARBER_TIGHT` at equal population and equal lapse count.
9. **Boundary** — exactly 180 days → candidate; 366 days → `LIFECYCLE_DORMANT`.
10. **Refunded last visit** does not count as a visit.

---

## 9. Change budget

| File | Change |
|---|---|
| `app/opportunities/finders/churned.py` | the finder |
| `app/opportunities/registry.py` | one line |
| `app/data/recency.py` | derived last-visit + `days_since` (shared) |
| `app/opportunities/finders/regular_due/lifecycle.py` | `LAPSED`/`DORMANT`/`DEAD` assignment (shared) |
| this document | any behaviour change |

`lifecycle.py` lives under `regular_due/` because that finder is its heaviest consumer, but
it is **shared state, not that finder's private code.** If a third consumer appears, move it
to `app/data/lifecycle.py` and update [../10](../10-file-layout.md). Do not copy it.
