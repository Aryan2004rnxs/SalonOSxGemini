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
AND ('ALL' = ANY(festivals.region_scope)
     OR ai.state_code(salon_profiles.state) = ANY(festivals.region_scope))
```

`region_scope` is `TEXT[]`, so the `ALL` test is `= ANY(...)`, not `= 'ALL'`. And the state is
compared **through `ai.state_code()`** because `salon_profiles.state` is free text — see §2.5
Gate A, which is the difference between this gate working and silently never firing.

### Gate 1b — may the message *greet*? (§2.5)

Relevance is not permission to greet. A branch may run a festival campaign while being
forbidden from asserting that the recipient observes it. See §2.5 — this is the gate that
keeps Raksha Bandhan copy away from a Muslim client, and Eid copy away from a Hindu one.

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

| Table | Key | Scope | Changes | Who owns it |
|---|---|---|---|---|
| `ai.festivals` | `festival_code` | **global, no `org_id`** | never | us |
| `ai.festival_calendar` | `(festival_code, date)` | **global, no `org_id`** | **yearly** | us, one insert per year |
| `ai.branch_festival_importance` | **`(branch_id, festival_code)` — no date** | per branch | rarely | the owner, asked once |
| `ai.festival_decisions` | `(branch_id, festival_code, date)` | per branch, per instance | per instance | the owner, per year |

**The calendar is common to every salon; the decision to act on it is per salon.** Rows 1
and 2 are ours and are never touched by an owner; rows 3 and 4 are theirs and are never
touched by us. That split is why an annual calendar insert is not a migration.

**Row 3 is load-bearing.** *"Does my clientele care about Karwa Chauth?"* is a property of
the salon, not of 2026. So inserting Diwali 2027 automatically inherits every branch's
importance rating — nothing to migrate, nothing to re-ask. And decisions carry forward as
*defaults*: *"Last Diwali you chose add-on only. Same again?"* That is learning across years
without hardcoding a date.

Importance defaults from `branches.salon_type` (`'MENS' | 'WOMENS' | 'UNISEX'`) — a men's
grooming salon does not care about Karwa Chauth; a women's salon cares enormously — then the
owner overrides once, and the override outlives every calendar update.

---

## 2.5 Community sensitivity — three gates, and **no religion field anywhere**

**The requirement:** a Raksha Bandhan message must never reach a Muslim client, and an Eid
message must never reach a Hindu one. Neither must a Karwa Chauth greeting reach a man.

**The obvious implementation is a `religion` column on `customers`, inferred from names.
That is the wrong build — D-053.** Three reasons, each sufficient alone:

1. **Name inference is unreliable in India specifically.** Surnames cross communities,
   regions and religions constantly. The error rate is high enough that the feature
   manufactures exactly the embarrassment it exists to prevent.
2. **Religion is sensitive personal data under the DPDP Act 2023.** Storing it per
   customer, inferred without consent, in a multi-tenant database that salon staff can
   read, is a liability — and a poor look in a payments-KYC review.
3. **It does not even solve the problem.** The failure is not the *timing* of the message,
   it is the **assertion**. *"Happy Raksha Bandhan"* claims the recipient has a sibling and
   observes the ritual. *"We're fully booked Friday — book early this week"* claims nothing
   about anyone, and is a perfectly good festival-week campaign.

So the correctness lives at the **copy layer**, not in a demographic column. Three gates,
none of which record anyone's religion.

### Gate A — scope: does this festival apply to this branch?

`ai.branch_festival_importance (branch_id, festival_code)` — already in §2, no date, so a
new year inherits it. What is added: `ai.festivals.region_scope TEXT[]` (`{'ALL'}` or state
codes), matched against **`salon_profiles.state`** — a column that **already exists**
(`001_booking_portal.sql:339`). Locality is solved with data you already have; no new
column, no migration to `public`.

> **But not by comparing the column directly — that match would always fail.**
> `salon_profiles.state` is **free text**: `ProfileTab.tsx:226` is a plain 100-char input with
> the placeholder `"Maharashtra"`, stored as `state.trim() || null`. No dropdown, no CHECK, and
> optional. So the column holds `"Maharashtra"`, `"maharashtra"`, `"MH"`, or NULL — and
> `salon_profiles.state = ANY(region_scope)` against `{'MH'}` matches **no real row**.
>
> Gate A therefore compares **`ai.state_code(salon_profiles.state)`**, emitted by
> `build_festival_seed.mjs` alongside the data whose codes it resolves. It lowercases, strips
> non-letters (`"M.H. "` and `"MAHARASHTRA"` both resolve), and maps 34 states/UTs plus the
> aliases that appear in real address data (`Orissa`→`OD`, `Pondicherry`→`PY`,
> `Uttaranchal`→`UK`).
>
> **Unrecognised or NULL returns NULL, which fails the region test.** A salon that never
> filled in its address gets capacity-framed copy, never a regional greeting. That is the
> right direction to fail: the cost is a slightly duller message, not a wrong assertion about
> someone's community. Worth naming because the bug this replaces would have been silent —
> `REGIONAL_ONLY` festivals simply never firing, looking like a data problem rather than a
> join that cannot match.

So the gate is:

```sql
region_match = 'ALL' = ANY(f.region_scope)
            OR ai.state_code(sp.state) = ANY(f.region_scope)
```

### Gate B — register: may the copy greet, or must it be capacity-framed?

`ai.festivals.sensitivity_class`:

| Class | Meaning | Greeting allowed to |
|---|---|---|
| `SECULAR` | New Year, Valentine's, Mother's Day, **wedding muhurat season** | everyone |
| `CULTURAL_BROAD` | Dussehra, Makar Sankranti, Akshaya Tritiya — greetings exchanged broadly across communities | everyone in scope; owner may switch off |
| `REGIONAL_ONLY` | Gudi Padwa, Onam, Pongal, Bihu | region match **and** scope |
| `IDENTITY_BOUND` | **Diwali, Holi, Raksha Bandhan, Karwa Chauth, Ganesh Chaturthi, Navratri, Eid, Christmas** | **only customers with positive evidence — Gate C** |

**An `IDENTITY_BOUND` festival still runs — as capacity framing, with no greeting.** Same
slot pressure, same revenue, zero assertion about the recipient. This is the whole fix:
the festival is not suppressed, the *claim about the person* is.

> **Diwali and Holi are `IDENTITY_BOUND` by owner decision (2026-08-08), not by default
> reasoning.** Both are widely argued to be `CULTURAL_BROAD`. The owner chose the stricter
> class, which means year 1 sends greeting copy to **nobody** for them and capacity copy to
> everyone. Recorded here because a future session will otherwise "correct" it.

### Gate C — evidence: behavioural, never declared

The finder already computes `affinity_term = 1.0 if they booked in this festival's window
in a **previous year**`. For `IDENTITY_BOUND` festivals that is **promoted from a score
term to a hard requirement** for the greeting variant:

```sql
greeting_allowed(branch, customer, festival) =
  CASE sensitivity_class
    WHEN 'SECULAR'        THEN TRUE
    WHEN 'CULTURAL_BROAD' THEN rulebook.festival_greeting_opt_in
    WHEN 'REGIONAL_ONLY'  THEN rulebook.festival_greeting_opt_in AND region_match
    WHEN 'IDENTITY_BOUND' THEN booked_in_prior_year_window(customer, festival_code)
  END
```

**Year 1, this sends greetings to nobody** — correct, and cautious in the right direction.
The salon still runs the capacity campaign; the bookings it produces *become* the evidence;
year 2 the greeting variant has a real list. **It bootstraps out of its own cold start
without ever asking anyone their religion.**

`copy_variant ∈ ('GREETING','CAPACITY')` is therefore a property of the
`(customer, festival_instance)` pair, resolved deterministically in SQL **before** the
copywriter runs. The model never decides whether to greet — it receives the variant and
writes within it (I1: the model chooses among validated options, it does not create them).

**This maps onto the approved template with no new submission.**
`hivance_festive_slots_v1` `{{4}}` is already a pre-composed "offer line **or** nudge
line" (§5.8) — exactly the mechanism needed. `CAPACITY` fills it with
*"Book early to get your preferred time."*; `GREETING` fills it with the offer line. One
template, both registers, because a WhatsApp template has no conditionals.

One additive follow-up for whoever finishes the template cards: `{{2}}` needs a **second
sample value** — a neutral period label (`"this week"`) alongside a festival name — so the
`CAPACITY` variant never has to put a festival name in front of someone who may not
observe it. Additive to a card, not a re-submission.

### The salon-detail table you do not need to build

| What | Where it already lives |
|---|---|
| Region / locality | `salon_profiles.state` / `city` / `pincode` — **exists** |
| Gender segment | `branches.salon_type` — **exists**, drives the MAJOR/MINOR defaults |
| Clientele festival scope | `ai.branch_festival_importance` — owner-set, asked **once ever** per festival |
| Greeting posture | `ai.salon_rulebook.festival_greeting_opt_in` — one new boolean |

**No demographics table.** *"Do your clients celebrate Karwa Chauth?"* is a business
question an owner can answer accurately. *"What religion are your clients?"* is one they
cannot and should not. The first is stored; the second is never asked.

The owner's override always wins and is stored with their user ID and a timestamp. **The
default classifications above are ours, and we are not the authority on them** — they exist
so the system is safe on day one, not because they are correct for every clientele.

---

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

### The authoring format: two CSVs, not SQL

SQL is the *artefact*; **CSV is the interface.** Spreadsheet-editable, git-diffable, and
`scripts/build_festival_seed.mjs` generates `ai_10_seed_festivals.sql` from it.

**`docs/data/festivals.csv`** — authored once, **21 rows as built**, almost never changes:

```csv
festival_code,display_name,group_code,region_scope,sensitivity_class,def_mens,def_womens,def_unisex,service_categories,lead_days,is_range
DIWALI,Diwali,DIWALI_CLUSTER,ALL,IDENTITY_BOUND,MAJOR,MAJOR,MAJOR,HAIR|COLOUR|SKIN|GROOMING,14,false
KARWA_CHAUTH,Karwa Chauth,,DL|HR|PB|UP|RJ|MP|MH|UK|HP|CH,IDENTITY_BOUND,NONE,MAJOR,MINOR,HAIR|COLOUR|SKIN|NAILS,10,false
GUDI_PADWA,Gudi Padwa,,MH,REGIONAL_ONLY,MINOR,MINOR,MINOR,HAIR|GROOMING,7,false
```

**`region_scope` holds `ALL` or ISO-3166-2 state codes — never a zone name like `NORTH`.**
Karwa Chauth is enumerated as ten states rather than "north India" because the gate has to
compare against a real column, and there is no zone column to compare with. The build script
rejects any code without an entry in its alias map, so a zone name cannot be introduced later
by someone who finds the enumeration verbose.

`service_categories` is `|`-separated and constrained to the five real values —
`catalog_items.category CHECK (category IN ('HAIR','COLOUR','SKIN','NAILS','GROOMING'))`,
`009_portal_categories_offers.sql:105`.

**`docs/data/festival_calendar_<year>.csv`** — the yearly two-hour job. Only two columns
carry real work:

```csv
festival_code,date,end_date,source_url,source_note
DIWALI,2026-11-08,,https://drikpanchang.com/...,"Lakshmi Puja; retrieved 2026-08-08"
MUHURAT_NOV,2026-11-18,2026-11-27,https://drikpanchang.com/...,"vivah muhurat range"
```

`end_date` is blank except for ranges (`is_range = true`).

**`source_url` is `NOT NULL` and the build script refuses to emit without it.** A wrong
Diwali date is a wrong campaign in front of every customer of every salon simultaneously,
so every lunar date is cited, never inferred. The script also refuses when: a code is
missing from `festivals.csv`, any date is in the past, or runway is under 18 months.

**That validation is what keeps this correct in 2028**, when someone is in a hurry — more
than the file format does.

### Seeded dates — retrieved 2026-08-08, cited

Source: `drikpanchang.com`. **Diwali is cross-verified against a second independent source**
(Wikipedia infobox), both giving 2026-11-08 and 2027-10-29.

**37 instances across three files.** `—` means the date falls outside the seeded span, not
that it is missing. Every row in the CSVs carries its own `source_url`; the per-month
`indiancalendar.html?year=&month=` pages are the source except where noted.

Ordered by first seeded date, so the table reads as the engine will encounter it.

| `festival_code` | 2026 | 2027 | 2028 | `sensitivity_class` | `region_scope` |
|---|---|---|---|---|---|
| `RAKSHA_BANDHAN` | 08-28 | 08-17 | — | IDENTITY_BOUND | ALL |
| `GANESH_CHATURTHI` | 09-14 | 09-04 | — | IDENTITY_BOUND | MH GA KA TG AP |
| `ANANT_CHATURDASHI` | 09-25 ¹ | *(unresolved)* | — | IDENTITY_BOUND | MH GA KA |
| `DURGA_ASHTAMI` | 10-19 | 10-07 | — | IDENTITY_BOUND | ALL |
| `DUSSEHRA` | 10-20 | 10-09 | — | CULTURAL_BROAD | ALL |
| `KARWA_CHAUTH` | 10-29 | 10-18 | — | IDENTITY_BOUND | DL HR PB UP RJ MP MH UK HP CH |
| `NARAK_CHATURDASHI` | 11-08 | 10-28 | — | IDENTITY_BOUND | ALL |
| **`DIWALI`** | **11-08** | **10-29** | — | IDENTITY_BOUND | ALL |
| `GOVARDHAN_PUJA` | 11-10 | 10-30 | — | IDENTITY_BOUND | ALL |
| `BHAI_DOOJ` | 11-11 | 10-31 | — | IDENTITY_BOUND | ALL |
| `GURU_NANAK_JAYANTI` | 11-24 | 11-14 | — | IDENTITY_BOUND | PB DL HR CH |
| `CHRISTMAS` | 12-25 | 12-25 | — | IDENTITY_BOUND | ALL |
| `NEW_YEAR` | — | 01-01 | 01-01 | SECULAR | ALL |
| `MAKAR_SANKRANTI` | — | 01-15 | 01-15 | CULTURAL_BROAD | ALL |
| `VALENTINES_DAY` | — | 02-14 | 02-14 | SECULAR | ALL |
| `MAHA_SHIVRATRI` | — | 03-06 | 02-23 | IDENTITY_BOUND | ALL |
| `HOLI` | — | 03-22 | 03-11 | IDENTITY_BOUND | ALL |
| `GUDI_PADWA` | — | 04-07 | 03-27 | REGIONAL_ONLY | MH |
| `AKSHAYA_TRITIYA` | — | 05-09 ² | — | CULTURAL_BROAD | ALL |
| `MOTHERS_DAY` | — | 05-09 | — | SECULAR | ALL |
| `MUHURAT_SEASON` | *(no source)* | *(no source)* | *(no source)* | SECULAR | ALL |

**Five codes are state-scoped, and only one of them is `REGIONAL_ONLY`.** Scope and
sensitivity are independent axes: `KARWA_CHAUTH` is `IDENTITY_BOUND` *and* limited to ten
northern/western states, so a Bengaluru branch never sees it at all — Gate A drops it before
Gate B is consulted. Reading `sensitivity_class` as if it implied reach is the mistake this
column exists to prevent.

¹ from the dedicated `anant-chaturdashi-date-time.html?year=2026` page (chaturdashi tithi ends
23:06 on 25 Sep), because the September month page omits it.
² from `akshaya-tritiya-date-time.html?year=2027`; the May month page omits it. Note it shares
2027-05-09 with Mother's Day — two festivals, one date, different `sensitivity_class`, which is
a useful cluster fixture.

**`MOTHERS_DAY` and `VALENTINES_DAY` are `SECULAR`, so they greet everyone** — worth noticing
because they are the only rows that exercise the `GREETING` path in year 1. Without them every
single test of the copywriter would run at `CAPACITY`.

**The 2026 Diwali cluster is tighter than §10 assumed.** Narak Chaturdashi, Lakshmi Puja
and Diwali **all fall on 2026-11-08 — the same day**; Govardhan Puja 11-10; Bhai Dooj
11-11. **Five named festivals in four days, three on one date.** `festival_group_code =
'DIWALI_CLUSTER'` is therefore not an optimisation — it is the difference between one
message and five, during the busiest week of the salon year. Build it first.

### Four dates deliberately NOT seeded

Four dates across three codes, left out rather than inferred. Note the two different kinds of
absence, because they need different fixes:

| Absent | Kind | Status |
|---|---|---|
| **Dhanteras** | **no identity row** in `festivals.csv` | absent from every reachable drikpanchang page; its dedicated URL 404s in both years. Conventionally 2 days before Lakshmi Puja (→ 2026-11-06, consistent with Wikipedia's "five days from Nov 6"), but **that is inference, not a citation.** Adding the identity without a date would only produce a code that never fires |
| **Navratri start / Ghatasthapana** | **no identity row** | the listing gives Ashwin Shukla Pratipada as 2026-10-11 but never labels it Navratri, and matching a tithi to a festival name is exactly the inference this file forbids. `DURGA_ASHTAMI` already carries `NAVRATRI_CLUSTER`, so the cluster is reachable without it |
| `ANANT_CHATURDASHI` 2027 | identity exists, **instance missing** | the dedicated page 404s for `year=2027` and the September 2027 month page omits it. 2026 resolved from the same page at `year=2026` |

The distinction matters at build time. A calendar row for `DHANTERAS` is **refused** —
*"festival_code is not in festivals.csv"*. `ANANT_CHATURDASHI` is **not flagged at all**, and
that is a real gap in the builder worth stating plainly: the orphan advisory fires only for a
code with *zero* instances in any file (today, only `MUHURAT_SEASON`), and the runway check
compares the **global** maximum date against the floor, not each code's own coverage. So a
festival with one near-term instance and nothing after it passes silently.

It self-corrects rather than rotting, because past dates are themselves a refusal: once
2026-09-25 falls behind `CURRENT_DATE` the row must be pruned to build at all, at which point
`ANANT_CHATURDASHI` becomes a zero-instance orphan and *is* reported. The gap is therefore
bounded by one instance, not permanent — but per-code runway coverage is the obvious next
refusal to add if the calendar ever carries codes that matter more than this one.

`GURU_NANAK_JAYANTI` 2027 (11-14) and `AKSHAYA_TRITIYA` 2027 (05-09) were on this list in an
earlier draft and have since been resolved — the former from the November month page, the
latter from its dedicated page. Both are seeded and cited.

None of these is load-bearing, so nothing is blocked. Note that the runway is **not**
satisfied by 2026+2027 alone: 18 months from 2026-08 is 2028-02, so the build script refused
until `festival_calendar_2028.csv` was added. The calendar now runs to 2028-03-27.

**Wedding muhurat season appears on none of these calendars** — a per-panchang date range,
exactly as this document predicted, and the highest-revenue window in a salon's year. It
needs a separate source and is **not** seeded. Until it is, `MUHURAT_*` codes exist in
`festivals.csv` with no calendar rows, which the staleness guard (§7) reports honestly
rather than treating as "no festivals coming".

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
| `region_scope` does not include the branch's `salon_profiles.state` | `FESTIVAL_OUT_OF_REGION` |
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
11. **`IDENTITY_BOUND` never greets without evidence** — a customer with no prior-year
    booking in the window gets `copy_variant = 'CAPACITY'`. Assert on Raksha Bandhan
    specifically, since it is the case that motivated the design.
12. **Year 1 greets nobody, and still runs** — an empty prior-year history for an
    `IDENTITY_BOUND` festival yields a full candidate set at `CAPACITY`, **not**
    `NO_ACTION`. Suppressing the campaign would be the wrong fix.
13. **`region_scope` filters, through the normaliser** — a `MH` festival yields candidates for
    a branch whose `state` is `"Maharashtra"`, `"maharashtra"` or `"MH"` (all three must
    pass — this is the assertion that catches a regression to a direct column comparison),
    yields none for `"Karnataka"`, and yields **no candidates rather than an error** when
    `state` is `NULL` or unrecognised free text like `"Pune"`.
14. **The 2026 Diwali cluster collapses** — Narak Chaturdashi, Lakshmi Puja and Diwali all
    dated 2026-11-08, plus Govardhan Puja and Bhai Dooj, produce **one** instance and one
    send per customer. Seed this exact date set as the fixture; it is real data.
15. **The seed builder fails closed** — a calendar row with a blank `source_url` aborts the
    build. Assert the script exits non-zero and writes no SQL. **Already exercised** against
    a throwaway tree for all nine refusals (blank `source_url`, unknown code, past date, short
    runway, duplicate `(code,date)`, impossible date like `2027-02-31`, `end_date` on a
    non-range, unknown `sensitivity_class`, unmapped region code, category outside
    `catalog_items.category`); each printed the reason and wrote nothing.

---

## 12. Change budget

| File | Change |
|---|---|
| `app/opportunities/finders/festival.py` | the finder |
| `app/opportunities/registry.py` | one line |
| `app/services/rules/festival_overlap.py` | the pure overlap function (shared) |
| `salon-erp-base/docs/migrations/ai/ai_07_festivals.sql` | four tables, incl. `sensitivity_class`, `region_scope`, `festival_group_code` |
| `docs/data/festivals.csv` | **21 identity rows — written.** The authoring interface |
| `docs/data/festival_calendar_2026.csv`, `_2027.csv`, `_2028.csv` | **37 cited instances — written** |
| `scripts/build_festival_seed.mjs` | **written.** CSV → SQL; refuses to emit on a blank `source_url`, an unknown code, a past date, <18 months runway, or any structural problem. Also emits `ai.state_code()` |
| `salon-erp-base/docs/migrations/ai/ai_10_seed_festivals.sql` | **generated (272 lines) — never hand-edited** |
| `salon-erp-base/docs/migrations/ai/ai_07_festivals.sql` | must match the generated INSERT column lists exactly |
| this document | any behaviour change |

**Blocking dependency: cleared 2026-08-08.** 21 identities and 37 instances are retrieved and
cited (§2 above), Diwali cross-verified against a second source, and S10 is generated. The
calendar runs to **2028-03** rather than 2027-05 because the 18-month runway measured from
2026-08 lands in 2028-02 — the script's runway refusal fired during the build and forced the
extra year, which is the failure it exists to catch.

Four dates are deliberately unseeded rather than inferred. Remaining owner input is
*verification* of the 37 rows against a panchang, not authoring — plus a **panchang source for
wedding muhurat season**, which is on no festival calendar, is the highest-revenue window in a
salon's year, and is reported as missing on every build rather than passing silently.
