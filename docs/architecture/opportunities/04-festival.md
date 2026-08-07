# 04 — Festival

`app/opportunities/finders/festival.py` · code `festival` · priority **70** ·
`requires_maturity = 1`

---

## 1. What it finds

Customers worth contacting **because a specific festival is approaching**, when the festival
is one this salon's clientele actually cares about.

This finder is unusual in two ways, and both shape everything below:

1. **It is the only finder triggered by the calendar rather than by a customer.** Most weeks
   it returns nothing. Roughly 8–12 weeks a year it returns a lot.
2. **It is the only finder whose correctness depends on seed data a human authored.** Wrong
   dates or wrong importance ratings produce confident nonsense, and a stale calendar fails
   *open* — no future rows means every gate passes and the system discounts straight through
   Diwali. §7 handles that.

---

## 2. Trigger definition

Two gates: is a festival relevant to **this branch**, then who at that branch is worth
contacting for it.

### Gate 1 — festival relevance

```
festival_instance IN ai.festival_calendar
  WHERE date BETWEEN today_ist AND today_ist + festival_lead_days   -- MAJOR 14, MINOR 7
AND branch_importance(branch_id, festival_code) IN ('MAJOR','MINOR')
AND festival_decision(branch_id, festival_code, date) <> 'SKIP'
```

### Gate 2 — customer selection

```
lifecycle_state IN ('ACTIVE','DUE','OVERDUE','AT_RISK','LAPSED')
   OR (importance = 'MAJOR' AND lifecycle_state = 'DORMANT')
AND service history intersects the festival's relevant categories
```

The `DORMANT` clause is the answer to *"after churn, only major festivals."* A customer
gone 14 months won't respond to a win-back, but *"Diwali bookings are open"* is a socially
plausible reason to reappear. It is the **only** path by which a `DORMANT` customer is ever
contacted, and it is capped by the shared 8-per-365-day budget.

### Four tables, because four things change at different rates

This separation is the single most important design decision in this finder — it is what
makes the annual calendar update safe rather than a migration.

| Table | Key | Changes | Who owns it |
|---|---|---|---|
| `ai.festivals` | `festival_code` | never | us |
| `ai.festival_calendar` | `(festival_code, date)` | **yearly** | us, one insert per year |
| `ai.branch_festival_importance` | **`(branch_id, festival_code)` — no date** | rarely | the owner, asked once |
| `ai.festival_decisions` | `(branch_id, festival_code, date)` | per instance | the owner, per year |

**Row 3 is load-bearing.** *"Does my clientele care about Karwa Chauth?"* is a property of
the salon, not of 2026. So inserting Diwali 2027 automatically inherits every branch's
importance rating — nothing to migrate, nothing to re-ask. And decisions carry forward as
*defaults*: *"Last Diwali you chose add-on only. Same again?"* That is learning across years
without hardcoding a date.

Importance defaults from `branches.salon_type` (`'MENS' | 'WOMENS' | 'UNISEX'`) — a men's
grooming salon does not care about Karwa Chauth; a women's salon cares enormously — then the
owner overrides once, and the override outlives every calendar update.

### Seed the calendar manually. Do not connect an API.

Four reasons, in order:

1. **No API knows the question.** The needed fact is *"does grooming demand spike for a
   women's salon in Pune"*, not *"is 20 October a public holiday"*. The importance rating is
   the entire value, and it's ours to author.
2. **The salon-critical dates are the ones APIs handle worst** — Karwa Chauth, Gudi Padwa,
   Ganesh visarjan, and **wedding muhurat season**: lunar, regional, often absent or wrong
   in free tiers. Muhurat is not a holiday at all; it's a per-panchang date range.
3. ~40 rows a year. Two hours, once.
4. Git-versioned SQL is auditable; an API response is not.

---

## 3. Score within class

```
in_class_score = 0.35 · affinity_term
               + 0.25 · timing_term
               + 0.25 · value_term
               + 0.15 · recency_term
```

| Term | Definition | Why |
|---|---|---|
| `affinity_term` | 1.0 if they booked in this festival's window in a **previous year**, else 0.6 if their service mix matches the festival's categories, else 0.3 | last year's behaviour is the best available predictor, and it needs no model — one `EXISTS` over historical invoices |
| `timing_term` | peaks at T−7 to T−10, decays either side | salon festival demand lifts close to the event; people groom near the date, not a fortnight before |
| `value_term` | AOV percentile within the branch | festival bookings are larger tickets; prioritise where capacity converts to the most revenue |
| `recency_term` | 1.0 within 90 days, 0.7 within 180, 0.4 within 365, 0.15 for `DORMANT` | a festival greeting to someone recent is a nudge; to someone long gone it's a reintroduction |

`affinity_term` is why this finder beats a broadcast. A men's salon has customers who come
before Diwali every year and customers who don't; the difference is in the invoices already.

---

## 4. Targetable lifecycle states

`ACTIVE` · `DUE` · `OVERDUE` · `AT_RISK` · `LAPSED` · **`DORMANT` (MAJOR only)** · never
`DEAD`.

Widest state list of any finder, deliberately: a festival is an *external* reason to visit,
so it does not depend on where the customer sits in their own cycle. `ACTIVE` is included
because pre-Diwali booking is genuinely useful information to a regular — *"slots are
filling"* is a service, not marketing.

**Which is exactly why the shared contact budget must not be relaxed for this class.** The
widest state list plus the strongest social pretext is how a festival finder becomes a
broadcast. The 21-day floor, 2-per-60-days and 8-per-365 caps apply unchanged.

---

## 5. Offer bias

**Direction depends on which side of the festival you are on, and this is the part most
implementations get backwards.**

| Window | Mode | Mechanism | Why |
|---|---|---|---|
| T−14 to T−8 | `EARLY_BIRD` | `REBOOKING_INCENTIVE`, `ADDON_FREE` | demand is coming anyway. Sell **certainty of a slot**, not a discount |
| T−7 to T+2 | `PEAK` | `ADDON_FREE`, `BUNDLE`, `UPGRADE`, `THRESHOLD` — **no price cuts** | **you are about to be full.** A discount here is pure margin donation |
| T+3 to T+10 | `POST_FESTIVAL_RECOVERY` | anything, including `DISCOUNT_PCT` | the highest-value discount window of the year — see below |

### Peak: a discount is a mistake

Cutting prices into festival demand discounts traffic you would have received at full price.
The salon is capacity-constrained, not demand-constrained, and the S0 occupancy gate will
often independently force `MARGIN_PROTECT` in this window — two mechanisms agreeing, which
is the design working.

### Post-festival recovery: the best week of the year, and easily missed

The documents' own figure is a **40–60% footfall drop for 7–10 days** after a major
festival. That combination — low organic demand, free capacity, chemically damaged hair, and
margin-rich repair services — makes T+3 to T+10 the strongest discount window in the
calendar. `plan.md` treats it as an ordinary week, which is a genuine miss.

**Post-festival recovery is a `context_mode`, not a separate workflow.** `regular_due` owns
`DUE`/`OVERDUE` in every season; the season changes only the mechanism and the cap. This
finder's job in that window is narrower: customers whose *festival* service implies a
follow-up (colour → toner, keratin → aftercare, bridal → repair).

Two consequences, both required:

- This finder must expose `context_mode` on its candidates so S4's menu construction can
  read it (`../08 §6`).
- `regular_due` must be allowed a wider cap in the recovery window. That is a rulebook
  value, not code.

### Validity must clear the festival

```
validity_days such that offer_window does NOT extend past festival_date + 2, unless mode = POST_FESTIVAL_RECOVERY
```

A festival offer still redeemable a week after the festival is a generic discount with a
festival name on it, and it competes with your own recovery campaign.

---

## 6. Overlap with other classes — the T−17 correction

The old rule was *"halt regular offers 17 days before a festival."* **Directionally right,
numerically wrong, and wrong in shape** — it bundles two different concerns:

(a) don't discount traffic you'd get anyway, and (b) don't collide with your own festival
marketing.

It is **too wide for (a)**: salon festival demand lifts around T−7 to T−10, so at T−17 the
salon is having an ordinary week and halting throws away a good revenue week — meaningful at
~8 festivals a year. And **too narrow for (b)**: early-bird festival marketing starts at
T−14, so a regular offer *sent* at T−16 with 7-day validity is still live during early-bird.

**Send date doesn't collide; the redemption window does.**

```
offer_window     = [today, today + validity_days]
festival_window  = [festival_date − 7, festival_date + 2]        -- MAJOR
earlybird_window = [festival_date − 14, festival_date − 8]

offer_window ∩ festival_window ≠ ∅
  → mechanism must be ADDON_FREE | BUNDLE | UPGRADE (no price cut),
    or shorten validity to clear the window
offer_window ∩ earlybird_window ≠ ∅  AND  a festival campaign is scheduled
  → defer those customers to this finder (S7 arbitration)
```

A 3-day flash at T−14 is fine under overlap and forbidden by T−17. A 30-day voucher at T−25
is forbidden by overlap and waved through by T−17. Overlap is right in both cases.

**Keep 17 days as the *notification* threshold** — far enough ahead for an owner to plan
staffing and stock. Two jobs, two numbers, and conflating them is what produced the original
rule.

This logic lives in `app/services/rules/festival_overlap.py` — a pure function over two date
ranges — because `regular_due` and every future finder consult it. It is **not** private to
this finder.

---

## 7. Two guards, because a stale calendar fails OPEN

If the calendar runs out, there are no future festival rows, so every overlap check passes
and the system cheerfully discounts through Diwali. The failure is silent, which is what
makes it dangerous.

1. **Runway alarm** — monthly pg_cron: if `max(date) < CURRENT_DATE + 120`, notify.
2. **Staleness check inside the gate itself** — if `max(date) < CURRENT_DATE + 60`, set
   `FESTIVAL_CALENDAR_STALE` in `context_flags` and show it on the proposal as a visible
   warning.

**Guard 2 matters more.** Any system where forgetting a data update produces confident wrong
answers needs the check *inside the consuming code*, not just an alarm beside it — alarms
get muted, and the consuming code is where the wrong answer is produced.

---

## 8. The owner advisory — flag, never halt

An approaching festival produces a proposal **with an advisory**, not a blocked run:

> **Diwali is 12 days away.** A price cut now discounts traffic you'd likely get anyway.
> Recommended: add-on offers only, 3-day validity.
> `[ Skip this cycle ]` `[ Run add-on only ]` `[ Run as proposed ]`

Asked **once per festival instance** — the `ai.festival_decisions` primary key
`(branch_id, festival_code, date)` guarantees it — and for MINOR festivals too, with a
weaker recommendation. Nothing stops on its own; the owner decides, and their answer becomes
next year's default.

This is invariant I2 in its most concrete form: the system's opinion is visible and the
decision is the owner's.

---

## 9. Class-specific suppressions

| Condition | Reason |
|---|---|
| `festival_decisions.decision = 'SKIP'` for this instance | `FESTIVAL_SKIPPED_BY_OWNER` |
| `branch_festival_importance` is `'NONE'` or absent and `salon_type` default says no | `FESTIVAL_NOT_RELEVANT` |
| Already messaged for this `(customer, festival_code, festival_date)` | `ALREADY_SENT_FOR_FESTIVAL` — key on the **instance**, not the period; the lead window spans two ISO weeks |
| Service history intersects none of the festival's categories | `NO_SERVICE_AFFINITY` |
| `DORMANT` and importance is MINOR | `LIFECYCLE_DORMANT` |
| `festival_lead_days` not yet reached | not a candidate (not a suppression — it's simply not time) |

---

## 10. Edge cases

| Case | Handling |
|---|---|
| **Two festivals inside one lead window** (common — Dhanteras, Diwali, Bhai Dooj cluster) | treat the cluster as **one instance** via `festival_group_code`. Without this, three consecutive weekly runs each fire "a festival is coming" for the same ten days and one customer receives three messages |
| Calendar empty for this branch's region | finder returns nothing; `FESTIVAL_CALENDAR_STALE` if within 60 days of the end |
| Festival falls on a day the branch is closed | candidate; copy targets the surrounding days. `is_branch_closed_on` already answers this |
| **Muhurat season** (a range, not a day) | model as an instance per date range with `is_range = TRUE`; `timing_term` uses distance to the *nearest* date in the range |
| Owner changes importance mid-window | re-evaluated each run; already-sent messages are not recalled. Acceptable |
| Festival and birthday in the same window | birthday wins (100) |
| Festival and an overdue callback | festival wins (70 vs 90 → **callback wins**). Correct: a human's clinical recall outranks a calendar |
| `DORMANT` customer, MAJOR festival, no phone | shared `NO_VALID_PHONE` |
| Branch in a different state with different festivals | `ai.festivals` carries a region tag; branch region from `salon_profiles`. Seed Maharashtra-weighted first and say so — a wrong regional festival is worse than a missing one |
| Post-festival recovery collides with the next festival's early-bird | overlap function resolves it; the nearer festival wins, recovery yields |

The clustered-festival case is the one to build first. India's festival calendar clusters
hard, and the naive implementation triple-sends during exactly the busiest week of the year.

---

## 11. Testable properties

1. **Clustered festivals produce one instance** — Dhanteras/Diwali/Bhai Dooj in one lead
   window → one candidate set, one send per customer.
2. **Dedupe keyed on the instance** — two runs in consecutive weeks inside one 14-day lead
   → one send.
3. **Importance inheritance** — insert Diwali 2027; a branch that rated Diwali MAJOR in 2026
   is MAJOR in 2027 with **no** new row in `branch_festival_importance`.
4. **Overlap function** — a 3-day offer at T−14 is permitted; a 30-day offer at T−25
   overlaps the festival window and is restricted. Both asserted directly against the pure
   function.
5. **Staleness** — a calendar ending in 30 days sets `FESTIVAL_CALENDAR_STALE` on the
   proposal, and **the run still completes**.
6. **`SKIP` is honoured** for that instance and **not** for the next year's instance.
7. **`salon_type` defaults** — a `MENS` branch does not select for Karwa Chauth absent an
   explicit MAJOR override.
8. **Peak mode forbids price cuts** — no `DISCOUNT_PCT` candidate survives S5 inside
   `[T−7, T+2]`.
9. **`DORMANT` only on MAJOR** — a MINOR festival yields `LIFECYCLE_DORMANT`.
10. **Affinity** — a customer who booked pre-Diwali last year scores strictly above an
    equal-value customer who did not.

---

## 12. Change budget

| File | Change |
|---|---|
| `app/opportunities/finders/festival.py` | the finder |
| `app/opportunities/registry.py` | one line |
| `app/services/rules/festival_overlap.py` | the pure overlap function (shared) |
| `salon-erp-base/docs/migrations/ai/ai_07_festivals.sql` | four tables |
| `salon-erp-base/docs/migrations/ai/ai_10_seed_festivals.sql` | 18 months of instances |
| this document | any behaviour change |

**Blocking dependency:** the seeded calendar with dates and MAJOR/MINOR ratings. Lunar dates
must be **cited per date**, not guessed — a wrong Diwali date is a wrong campaign in front
of every customer of every salon at once. This is the open question tracked as (1) in the
implementation plan.
