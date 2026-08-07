# 01 — Birthday

`app/opportunities/finders/birthday.py` · code `birthday` · priority **100** ·
`requires_maturity = 1`

---

## 1. What it finds

Customers whose birthday falls inside the send window, so the salon can send a warm
message that happens to carry a treat.

This is the **first finder to ship**. The trigger is a date a human entered, so it cannot
be wrong in the way an inference can. It also has the highest emotional return of the five
and the lowest annoyance risk — nobody blocks a business for wishing them a happy
birthday.

---

## 2. Trigger definition

```
window = [today_ist, today_ist + birthday_lead_days]      -- rulebook, default 7
match when (birth_month, birth_day) falls inside window, wrapping the year end
```

### Read both storage shapes

`customers` carries **two** birthday representations, and both are populated in production:

| Column | Source | Notes |
|---|---|---|
| `birth_day` `SMALLINT`, `birth_month` `SMALLINT`, `birth_year` `SMALLINT` | `upsert_walkin_customer` (018) | the path staff actually use; `birth_year` usually NULL |
| `dob DATE` | original schema | older rows and any importer |

```sql
COALESCE(c.birth_month, EXTRACT(MONTH FROM c.dob)::smallint) AS bmonth,
COALESCE(c.birth_day,   EXTRACT(DAY   FROM c.dob)::smallint) AS bday
```

Reading only the split columns silently misses every legacy row, and the miss looks
identical to "that customer has no birthday on file". Owned by one module
(`data/customers.py`) so the two shapes are reconciled in exactly one place.

### Compare on `(month, day)` — never on a constructed date

```sql
-- day-of-year distance with year wraparound
WITH b AS (SELECT bmonth, bday, ...)
SELECT ...
WHERE (
  -- normal case: birthday later this year
  make_date(EXTRACT(YEAR FROM $today)::int, bmonth, LEAST(bday, days_in_month))
      BETWEEN $today AND $today + $lead
  OR
  -- wraparound: birthday early next year
  make_date(EXTRACT(YEAR FROM $today)::int + 1, bmonth, LEAST(bday, days_in_month))
      BETWEEN $today AND $today + $lead
)
```

Two traps this closes:

- **Year end.** On 28 December with a 7-day lead, a 2 January birthday must match.
  `make_date(this_year, 1, 2)` is in the past; the second branch catches it. A naive
  `BETWEEN` on a single constructed date silently drops every early-January birthday —
  which is invisible in testing unless you test in late December.
- **29 February.** `birth_day = 29 AND birth_month = 2` in a non-leap year has no valid
  date. `make_date` **raises**, so the whole query fails, not just that row. Clamp with
  `LEAST(bday, days_in_month)` → treated as 28 Feb. (The plan's earlier note said Mar 1;
  either is defensible, but **28 Feb is chosen** because clamping inside the month is one
  expression and cannot roll into the next month's window.)
- **`birth_day = 31` in a 30-day month** — same clamp, same reason. `CHECK (birth_day <= 31)`
  permits 31 February, so invalid pairs do exist.

### Timezone

`today_ist` from `org_timezone(org_id, branch_id)`. Cloud Run runs UTC; at 23:30 UTC the
IST date is already tomorrow, so a naked `CURRENT_DATE` sends a day late for anyone
whose birthday is tomorrow — the one case where a day matters most.

---

## 3. Score within class

```
in_class_score = 0.5 · recency_term + 0.3 · value_term + 0.2 · proximity_term
```

| Term | Definition | Why |
|---|---|---|
| `recency_term` | 1.0 if seen in the last 90 days, 0.6 within 180, 0.3 within 365, 0.1 beyond | a birthday wish to someone who visited last month lands as thoughtful; to someone gone two years it lands as marketing |
| `value_term` | percentile of the customer's own AOV within this branch | ties broken toward customers whose return is worth more |
| `proximity_term` | `1 − days_until_birthday / lead_days` | send closer to the day, not at the edge of the window |

Used only to order within the class when the per-class cap (~8) binds. **Never compared
against another finder's score** — see [README §4](README.md#4-cross-class-priority-and-why-it-isnt-a-score).

---

## 4. Targetable lifecycle states

**Every state except `DEAD`.** Birthday is deliberately orthogonal to the lifecycle: it is
the only class where contacting an `ACTIVE` customer (someone already coming) is correct,
because the message's primary purpose is relationship, not traffic.

`DEAD` (two failed win-backs, or >540 days) is excluded for budget protection, and because
a birthday message to someone who has not visited in two years is indistinguishable from
spam.

---

## 5. Offer bias

| Mechanism | Fit | Reason |
|---|---|---|
`ADDON_FREE` | **best** | costs idle labour already paid for; reads as a gift, not a discount |
`UPGRADE` | good | "your usual haircut, upgraded to include a head massage" |
`BUNDLE` | ok | works when their history shows two services together |
`DISCOUNT_PCT` / `DISCOUNT_CASH` | **discouraged** | a percentage off on a birthday reads as a coupon; it also trains the customer to expect a discount every year, permanently |

The rulebook default sets `birthday_forbidden_mechanisms = ['DISCOUNT_CASH']`. This is a
**bias passed to S4**, not a hard filter — the menu construction in
[../08 §6](../08-opportunity-finder.md#6-s4--offer-assignment-the-one-llm-pass) still owns
what is actually available, and the owner's rulebook still wins.

**Validity must not outlive the occasion.** `validity_days = min(rulebook_default, 10)`. A
birthday offer valid for 30 days is just a discount with a greeting attached.

---

## 6. Class-specific suppressions

Beyond the shared S2 filters:

| Condition | Reason | Why |
|---|---|---|
| Birthday message already sent for this `(customer, birth_year_of_occasion)` | `ALREADY_SENT_THIS_YEAR` | the natural key is the *occasion*, not the period — a 7-day window straddling two ISO weeks would otherwise send twice |
| `birth_year` present and implied age < 13 | `MINOR` | do not market to children; the data exists so the check must |
| Customer has a booking already inside the window | **not suppressed** | unlike every other class — a birthday greeting to someone with a booking on Thursday is good, and the offer applies to that visit |

Row 3 is the one place this finder deliberately diverges from `HAS_FUTURE_BOOKING`
suppression. It must be an explicit exemption in `eligibility.py` keyed on
`finder_code = 'birthday'`, with a comment, or a future refactor will "fix" it.

Note also that shared S2 exempts birthday from contact-budget **counts** but not from
**spacing** — a birthday message still consumes the 21-day floor, so a regular-due offer
cannot land three days after it.

---

## 7. Edge cases

| Case | Handling |
|---|---|
| No birthday on file (both shapes NULL) | not a candidate. Common — most walk-in rows have no birthday. Surface `n customers have no birthday on file` as a data-quality nudge, not an error |
| `birth_day` set, `birth_month` NULL (or vice versa) | not a candidate; count as malformed for the nudge above |
| Two customers, same person, two phone numbers | out of scope here — dedupe is a `customers` concern. Both may receive one message each; note it in the funnel |
| Birthday today, run happens today | valid; `proximity_term = 1.0`, ranked first |
| Birthday yesterday | **not a candidate.** A late birthday message is worse than none |
| Salon closed on the birthday (`is_branch_closed_on`) | still a candidate; the offer's validity window covers the surrounding days. Mention the closure in the copy brief so the message doesn't invite them on a closed day |
| `full_name` blank | suppressed `NO_NAME` — the template's `{{1}}` may never be empty, and "Hello ," on a birthday message is worse than silence |
| **No approved birthday template** | at launch only `hivance_salon_offer_v1` (T9) is approved, and its header reads `Special offer` — wrong register for a birthday. Until `hivance_birthday_treat_v1` is approved, the finder still runs but S8 must compose within T9 and the copy must carry the warmth in `{{3}}`. **Do not invent a template** (../08 §7). Track the approval as a blocker on this finder's quality, not its existence |

---

## 8. Testable properties

1. **Year wraparound** — on 28 Dec with lead 7, a customer with `(1, 2)` is found.
2. **29 Feb in a non-leap year** — the query does not raise, and the customer is found in
   the window containing 28 Feb.
3. **`birth_day = 31, birth_month = 2`** — does not raise.
4. **Legacy `dob` only** — found. Split columns only — found. Both set and disagreeing —
   split columns win, and the disagreement is logged once.
5. **Once per occasion** — two runs in adjacent ISO weeks inside one 7-day window produce
   one send.
6. **Timezone** — a branch in IST, run at 23:45 UTC, uses tomorrow's IST date.
7. **`ACTIVE` customer with a future booking is a candidate** — the exemption holds, and
   this is asserted separately from the other finders' suppression.
8. **`DEAD` customer is never a candidate**, at any score.
9. **Minor is suppressed** when `birth_year` implies age < 13.

Tests 1–3 are the ones that matter: all three are date-arithmetic bugs that pass every
casual test and fail in production on a specific calendar day.

---

## 9. Change budget

| File | Change |
|---|---|
| `app/opportunities/finders/birthday.py` | the finder |
| `app/opportunities/registry.py` | one line |
| `app/data/customers.py` | the `COALESCE` birthday reconciliation (shared) |
| this document | any behaviour change |

Nothing in `engine.py`, `eligibility.py` (except the one commented exemption), or
`takestep.py`.
