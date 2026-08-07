# Opportunity finders — index

Five finder modules. Each answers one question: *"who, right now, is worth contacting for
**this** reason?"*

The engine that runs them, the stages around them, and everything they share is
[../08-opportunity-finder.md](../08-opportunity-finder.md). **Read that first.** These
five documents specify only what differs per class.

---

## 1. The five

| # | Doc | Code | Trigger source | Deterministic? | Ship order |
|---|---|---|---|---|---|
| 01 | [Birthday](01-birthday.md) | `birthday` | `customers.birth_day` / `birth_month` | yes | **1st** |
| 02 | [Final callback](02-final-callback.md) | `final_callback` | `customers.next_callback_date` | yes | **2nd** |
| 03 | [Churned](03-churned.md) | `churned` | derived recency from `invoices` | yes | **3rd** |
| 04 | [Festival](04-festival.md) | `festival` | seeded `ai.festival_calendar` | yes + seed data | **4th** |
| 05 | [Regular due](05-regular-due.md) | `regular_due` | **statistical gap model** | **no** | **last — gated** |

Ship order is not arbitrary. 01 and 02 read a column a human already filled in, so they
are correct by construction — the salon told us the date. 03 needs one derived quantity.
04 needs seed data but no inference. 05 needs a validated model.

**Only 05 is gated by
[`plans/workflow/regular_offer_planning/SELECTION_VALIDATION.md`](../../../plans/workflow/regular_offer_planning/SELECTION_VALIDATION.md).**
That is the sequencing win: four finders can be in front of an owner while Phase 0 runs,
and if the gap model fails validation, four fifths of the feature still works.

---

## 2. What every finder must implement

```python
class Finder(Protocol):
    code: str                       # matches the module name and the doc
    priority: int                   # cross-class tiebreak; see §4
    requires_maturity: int          # minimum ai.branch_ai_state.maturity_stage
    targetable_states: set[str]     # lifecycle states this class may contact
    default_mechanisms: list[str]   # bias, not a constraint — S4 still chooses

    async def find(self, ctx: TenantContext, opts: RunOptions) -> list[Candidate]: ...
```

Hard rules, each with the failure it prevents:

1. **`find()` is pure read.** No writes, no LLM, no HTTP. A finder that calls a model
   cannot be unit-tested, and 5 finders × 1 call each blows the 90-second interactive
   budget before any offer exists.
2. **A finder never imports another finder.** Otherwise adding one changes the others, and
   the change budget is gone. Asserted by `tests/test_architecture.py`.
3. **A finder never applies shared eligibility.** Consent, **audience scope**, contact
   budget, future bookings and holdback are S2/S6, centrally. A finder duplicating them
   will drift out of sync with the others and the drift will be invisible.

   This includes the branch filter. A finder queries **org-wide** — recency, gaps and
   birthdays are properties of the person, and computing them per branch would give a
   two-branch customer two different histories, neither of them true. S2 then narrows to
   the branch that last served them. *Derive org-wide, target per branch* — the rule
   [03-churned §7](03-churned.md) states for one class, applied to all five.
   ([09 §8](../09-data-contracts.md#8-audience-scope--org-wide-vs-branch-only))
4. **`in_class_score` is comparable within the class only.** Never across classes —
   see §4.
5. **`trigger_reason` is owner-facing prose** produced by the finder, never by a model.
   *"Birthday on 12 Aug; last visit 5 weeks ago"* is a fact; the model's job comes later.
6. **Zero candidates is a normal return.** Empty list, no error, no exception. Most
   finders return nothing most weeks.
7. **All date arithmetic in branch-local time** via `org_timezone`. Cloud Run is UTC; a
   naked `CURRENT_DATE` is 5h30m wrong and silently shifts every window.

---

## 3. What every finder document specifies

Same nine sections, same order, so a reader (human or agent) can diff them:

1. What it finds, in one sentence
2. Trigger definition — the exact predicate
3. Score within class
4. Which lifecycle states it may target
5. Offer bias — mechanism classes that fit this moment
6. Suppressions specific to this class (beyond shared S2)
7. Edge cases
8. Testable properties
9. Change budget — the files touched

---

## 4. Cross-class priority, and why it isn't a score

```
BIRTHDAY(100) > FINAL_CALLBACK(90) > FESTIVAL(70) > CHURNED(50) > REGULAR_DUE(30)
```

Ranking classes against each other honestly requires **expected incremental margin**,
which needs `P(redeem)` and an incrementality estimate. Neither exists before holdback
data. A computed cross-class score today would be fiction wearing a decimal point.

The ordering above encodes three defensible judgments, not a measurement:

- **Birthday first** because the date is externally fixed. It cannot be deferred to next
  week without becoming worthless, and it's the one message a customer is pleased to get.
- **Final callback second** because a human at the salon wrote that date down. Overriding
  a staff member's explicit note with an algorithm's guess is both wrong and bad product.
- **Regular due last** because it is the only class where the trigger is our inference
  rather than a fact, so it should yield to anything factual.

The UI states this plainly as a priority order (`priority_note` in the
`opportunity_list` card, [../09-data-contracts.md](../09-data-contracts.md#3-card-kinds)).
When holdback data exists, priority becomes a tiebreak *under* expected incremental
margin, and that change touches `arbitration.py` and this section only.

**Show the top item from each class, not just the overall winner.** The owner knows things
the model cannot — *"she moved to Mumbai"* — and *"here are five things you could do this
week"* is a better product than *"do this"*. It also makes a rejection tell you **which
finder** was wrong, which is far richer feedback than a single verdict.

---

## 5. Collision handling

Two finders can nominate the same customer in the same period. That is expected, and it is
resolved once, in S7 (`arbitration.py`), never inside a finder:

1. Highest `priority` wins the customer.
2. Losers **defer**, logged with `deferred_to_finder`. Not dropped — a dropped candidate is
   invisible, and the pattern *"regular_due loses 40% of its candidates to festival every
   month"* is exactly the signal that cadence is too dense.
3. One customer receives **at most one message per period**, from at most one class.

Lifecycle states make most collisions impossible by construction: `churned` targets
`LAPSED`, `regular_due` targets `DUE`/`OVERDUE`, and no customer is in both. Birthday is
the deliberate exception — it is orthogonal to lifecycle and may target any state except
`DEAD`.

---

## 6. Adding a sixth finder

Three files, per [../00-principles.md](../00-principles.md) R3:

1. `app/opportunities/finders/<code>.py`
2. `app/opportunities/registry.py` — one line
3. `docs/architecture/opportunities/0N-<name>.md` — nine sections

If a new finder requires a change to `engine.py`, `eligibility.py`, or `takestep.py`, that
is a signal the finder abstraction is wrong for it. **Stop and reconsider rather than
widening the core** — widening the core to fit one caller is how this kind of system rots.

Candidates deliberately not built yet, with the reason:

| Candidate | Blocked on |
|---|---|
| Post-cancellation flash | needs a cancellation webhook and a same-day send path |
| Rebooking nudge at checkout | transactional, not a weekly scan — belongs in billing |
| Referral | `HAS_REFERRAL_TRACKING` is never true; no data |
| New-customer second visit | `NEW` lifecycle state exists but the play needs onboarding copy |
| Anniversary | **no anniversary column exists** — `customers` has birthday only |
