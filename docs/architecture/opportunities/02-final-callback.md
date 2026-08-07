# 02 — Final callback

`app/opportunities/finders/final_callback.py` · code `final_callback` · priority **90** ·
`requires_maturity = 1`

---

## 1. What it finds

Customers a **human at the salon** put a recall date on, where that date has arrived or
passed and they have not come back.

This is the highest-signal finder in the system and the cheapest to build, because a
stylist standing in front of the customer already made the judgment. Nothing the gap model
infers is as good as *"come back in four weeks for your touch-up"* said out loud.

---

## 2. Trigger definition

```
customers.next_callback_date IS NOT NULL
AND next_callback_date <= today_ist + callback_lead_days       -- rulebook, default 0
AND no COMPLETED invoice on or after next_callback_date
AND today_ist − next_callback_date <= callback_stale_days      -- rulebook, default 45
```

Four clauses, each load-bearing:

**`no COMPLETED invoice on or after next_callback_date`** — the reason they're a candidate
is that they *didn't come*. `next_callback_date` is **not cleared when the customer
visits**: `upsert_walkin_customer` (018) only changes it when `p_recall_date` is supplied
or `p_clear_recall` is TRUE (`018:179-184`). So a stale date sits on the row indefinitely
after a visit. Filtering on the date alone would message people who already came back —
the single most damaging mistake this finder can make, because it proves to the owner the
system isn't reading their books.

**`callback_stale_days` (45)** — a recall date six months overdue is not a callback, it's a
churned customer. It belongs to [03-churned](03-churned.md), which has the right register
and the right mechanism. Without this bound, `final_callback` at priority 90 would
permanently outrank `churned` at 50 for the same people and the churn workflow would never
fire.

**`callback_lead_days` default 0** — fire on or after the date, never before. The stylist
picked that date; arriving early second-guesses them, and a "time for your touch-up"
message sent a week early is simply wrong.

`today_ist` from `org_timezone`, as everywhere.

### Who set the date, and can they be trusted

`upsert_walkin_customer` ignores recall input from `APPRENTICE` (`018:141`,
`v_may_recall := (v_role <> 'APPRENTICE')`) — silently, not as an error. So every
`next_callback_date` in the table was set by an OWNER, MANAGER, or STAFF member. **No
provenance check is needed here**; the write path already enforced it. Do not add one — it
would duplicate a guarantee that exists, and duplicated guarantees drift.

---

## 3. Score within class

```
in_class_score = 0.45 · overdue_term + 0.35 · value_term + 0.20 · service_term
```

| Term | Definition | Why |
|---|---|---|
| `overdue_term` | `min(days_overdue / 21, 1.0)` | ramps for three weeks then flattens. Day 3 overdue may just be a busy week; day 20 is drift |
| `value_term` | percentile of the customer's AOV within the branch | a ₹4,000 colour client's missed touch-up costs more than a ₹200 trim |
| `service_term` | 1.0 if the last visit included a service in a `CHEMICAL_HEAVY` or `LONG` cadence class, else 0.6 | a colour or keratin recall has a **real deadline** — roots show, and after a point the correction costs more than the touch-up would have |

`service_term` is the term that makes this finder better than a generic overdue list, and
it's why the recall date matters more for some services than others.

---

## 4. Targetable lifecycle states

`ACTIVE` · `DUE` · `OVERDUE` · `AT_RISK`

Excluded: `NEW` (no recall pattern yet — a single-visit customer's recall belongs to the
stylist's own follow-up, not automation), `LAPSED` · `DORMANT` · `DEAD` (the
`callback_stale_days` bound already makes these nearly impossible; the state list is the
belt to that braces).

**`ACTIVE` is deliberately included.** A customer inside their normal cycle can still have
missed a specific recall — they came for a haircut but skipped the colour touch-up the
stylist flagged. The recall is about a *service*, not about the person's overall rhythm.
This is one of only two classes that may contact `ACTIVE` (the other is birthday).

---

## 5. Offer bias

| Mechanism | Fit | Reason |
|---|---|---|
`ADDON_FREE` | **best** | the recall service at full price plus a free add-on. Preserves price integrity on the service that has a deadline |
`REBOOKING_INCENTIVE` | best | the entire point is getting the next appointment on the calendar |
`UPGRADE` | good | "your touch-up, with a gloss finish included" |
`DISCOUNT_PCT` | **discouraged** | discounting a service the customer already agreed to have teaches them that waiting produces a discount. That is a permanent, compounding loss on the salon's highest-value recurring service |

The `DISCOUNT_PCT` line is the most important sentence in this document. A colour client on
a 6-week cycle who learns that ignoring the recall yields 15% off will ignore it every
time, forever. **The cost of getting this wrong is not one campaign; it's the margin on
that client's entire remaining lifetime.**

**Register matters more than mechanism here.** `WHATSAPP_MESSAGE_DESIGN.md:381` argues that
at final-call stage *"a stylist ringing from the salon's own number beats any template,
especially in tier-2"*. So:

- If `ai.branch_ai_state` shows the salon has staff capacity, this finder's default output
  is the **call list**, not a send — a `needs_your_call` row rather than a message target.
- The message is the fallback for salons that won't call, and it should be signed by the
  stylist (`hivance_personal_checkin_v1`, which carries a **staff name** variable, per the
  plan's §5.8).

`validity_days = min(rulebook_default, 14)`. A recall that stays open a month isn't a
recall.

---

## 6. Class-specific suppressions

| Condition | Reason | Why |
|---|---|---|
| Any COMPLETED invoice on or after `next_callback_date` | `CALLBACK_FULFILLED` | already handled in §2's predicate; recorded as a suppression reason so the funnel shows how many were correctly skipped — this number is how you know the finder is reading the books |
| `days_overdue > callback_stale_days` | `CALLBACK_STALE` | hands them to `churned` |
| Already messaged for this same `next_callback_date` value | `ALREADY_SENT_FOR_CALLBACK` | the natural key is `(customer_id, next_callback_date)`, not the period. The date doesn't move, so a period key would allow a weekly re-send forever |
| Future appointment `SCHEDULED`/`ARRIVED` | `HAS_FUTURE_BOOKING` (shared) | they've rebooked; the callback did its job |

Row 3's key is subtle and worth stating: because `next_callback_date` is a static column, a
period-keyed dedupe would let this finder message the same person every single week until
`callback_stale_days` expired. **Key the dedupe on the trigger value, not on the run.**

---

## 7. Edge cases

| Case | Handling |
|---|---|
| `next_callback_date` in the future | not a candidate. Not an error — this is the normal, healthy state for most rows |
| Customer visited, and staff set a **new** recall | old candidacy dies (new date is future); the new date becomes a fresh trigger with a fresh dedupe key. Correct with no special code |
| Recall cleared (`p_clear_recall`) | `next_callback_date IS NULL` → not a candidate. The owner's explicit "don't chase this person" is respected automatically |
| Recall set by staff who has since left | still valid. The date was a clinical judgment about hair, not a relationship claim |
| Recall date on a day the branch is closed | candidate; copy invites them across the following days |
| **Same customer flagged by `regular_due` too** | `final_callback` wins on priority 90 vs 30, `regular_due` defers and logs it. Expected and frequent — the recall date and the gap model usually agree, which is a good sign, not a collision to engineer around |
| Customer has a recall **and** a birthday in the window | birthday wins (100). The callback defers one week; `callback_stale_days` gives it 45 days of room, so nothing is lost |
| `next_callback_date` set but the customer has **zero** COMPLETED invoices | possible: staff created the customer and set a recall without billing. Candidate, but `value_term = 0` and `service_term = 0.6`, so it sorts last. Do **not** exclude — a booked-but-not-yet-billed client is a real callback |

---

## 8. Testable properties

1. **Fulfilled callback is suppressed** — set `next_callback_date` = 10 days ago, insert a
   COMPLETED invoice 5 days ago, assert `CALLBACK_FULFILLED` and no target. This is the
   test that protects against the worst failure mode.
2. **Boundary: invoice exactly ON `next_callback_date`** counts as fulfilled.
3. **Stale handoff** — 60 days overdue → `CALLBACK_STALE`, and the same customer is a
   candidate for `churned` in the same run.
4. **Dedupe keyed on the date, not the period** — two runs in consecutive weeks with an
   unchanged `next_callback_date` produce one send.
5. **New recall after a visit** resets candidacy cleanly.
6. **Future date** → not a candidate.
7. **`ACTIVE` customer with an overdue recall IS a candidate** — asserted separately,
   because it contradicts the default lifecycle intuition.
8. **Zero-invoice customer with a recall** is a candidate, ranked last.
9. **Timezone** — a recall dated today is not triggered at 23:00 UTC the previous IST day.

---

## 9. Change budget

| File | Change |
|---|---|
| `app/opportunities/finders/final_callback.py` | the finder |
| `app/opportunities/registry.py` | one line |
| `app/data/recency.py` | "has a COMPLETED invoice since date X" (shared with `churned`) |
| this document | any behaviour change |

**Related existing code:** `get_customer_insights(focus="callbacks")`
(`app/tools/customers.py:145`) already lists due callbacks for the chat path. This finder
does **not** replace it — that tool answers *"who do I need to call?"*, this finder answers
*"who should get an offer?"*. They share `data/recency.py` and must not each grow their own
copy of the fulfilment check (rule R2).
