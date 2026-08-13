# 09 — Data contracts

The wire formats. Anything crossing a boundary — tool→server, server→client,
finder→engine — is specified here. **This file is the single owner of these shapes**; a
component that invents its own is a defect.

---

## 1. Tool envelope

Every tool — fast-path FunctionTool or specialist sub-agent — returns exactly this.

```python
# success
{
  "ok": True,
  "summary": str,               # ≤ ~200 chars. The ONLY part the model sees.
  "ui_card": dict | None,       # bypasses the model → UI
  "ui_image": dict | None,      # bypasses the model → UI
  "state": dict,                # merged into T2 session state
}

# failure
{
  "ok": False,
  "error": {"code": ErrorCode, "message": str, "hint": str | None},
}
```

Rules: `summary` is prose and may name 2–3 salient figures, all computed server-side
(I1). `ui_card`/`ui_image` never enter model context (I6). A tool never raises (I7).
`hint` is the owner-facing next action for `NEEDS_SETUP`.

Backward-compatible reading: the current server plucks `ui_card` / `ui_image` from any
tool response dict (`main.py:149-156`), so tools not yet returning `ok` keep working.
New tools set it.

---

## 2. Error codes

Closed enum. Adding one is a change to this file.

| Code | Class | Owner sees |
|---|---|---|
| `NOT_AUTHENTICATED` | F1 | "Please sign in again" |
| `NOT_PERMITTED` | F2 | "This needs owner access" |
| `NO_DATA` | F3 | "No data for that period" |
| `NEEDS_SETUP` | F4 | setup prompt + `hint` |
| `INVALID_INPUT` | F4 | what was wrong |
| `TRUNCATED` | F3 | "showing first N of M" |
| `UPSTREAM_UNAVAILABLE` | F5 | "try again in a moment" |
| `TIMEOUT` | F5 | "took too long — narrower range?" |
| `INTERNAL` | F6 | generic apology + `request_id` |

`NOT_PERMITTED` and `NO_DATA` are **different codes on purpose**. Conflating them is the
existing ambiguity documented at `app/tools/customers.py:1-15`.

---

## 3. Card kinds

Closed enum. Every kind is rendered by
`salon-erp-base/src/components/chat/messages/MessageRenderer.tsx`, which dispatches by
**shape** rather than by the `kind` string itself — `derivation` needs
`answer`+`steps[]`+`assumptions[]`+`groups[]`, `comparison` needs `periods[2]`+`delta`,
and everything else that has at least `title`+`rows` (including `staff_pay` below) falls
through to the generic title/rows `CardMessage.tsx`. Dispatching by shape rather than by
tag is deliberate — see `derivation`'s note below.

| Kind | Producer | Payload |
|---|---|---|
| `financial_summary` | `get_financial_summary` | period, revenue, bills, avg, payment mix |
| `service_table` | `get_service_analytics` | rows of service, count, revenue |
| `staff_breakdown` | `get_staff_service_breakdown` | staff, rows of service+count |
| `stylist_metrics` | `get_stylist_metrics` | ranked rows |
| `staff_pay` | `get_my_salary`, `get_staff_salary` | title/rows — see below |
| `customer_list` | `get_customer_insights` | focus, rows |
| `catalog_table` | `get_catalog_pricing` | items with price, duration, margin |
| `derivation` | analyst | answer, steps[], assumptions[], exclusions[] |
| `comparison` | analyst | two periods, deltas |
| `opportunity_list` | opportunity finder | proposal_id, rows, funnel, priority note |
| `proposal_detail` | opportunity finder | plays, targets, message previews |

`commission_table` (`calculate_commissions`) is **not reachable from the chat UI** —
that tool was removed from the chat router (`app/tools/__init__.py`; superseded by
`get_staff_salary`'s `rules_override`, which also handles a base and a percentage and
shows the derivation) and is kept importable only for the voice bridge (`app/live.py`).
Listed here for completeness, not as something the chat client will ever actually
receive.

**An unknown `kind` must render as a graceful fallback, never crash.** The PWA is a
cached service-worker app, so an old client will receive new kinds for some time after
deploy. Untested fallback = white screen for users mid-rollout.

### `staff_pay` — a person's own pay, or a named colleague's/the team's

```json
{
  "kind": "staff_pay",
  "title": "Your pay · August 2026",
  "rows": [
    {"label": "Base", "value": "₹2,000", "detail": "flat 2000"},
    {"label": "haircut", "value": "₹280", "detail": "20 × 14 (haircut)"},
    {"label": "facial", "value": "₹3,200", "detail": "50% × 6400 (facial)"},
    {"label": "Total · August 2026", "value": "₹5,480", "emphasis": true}
  ],
  "footer": "Set by the owner on 2026-08-01."
}
```

One row per STEP when reporting on the caller's own pay, or on exactly one named
colleague (`get_staff_salary` with a single match) — `label`/`detail`/`value` come
straight from a `ComputeResult`, never composed by the model. Reporting on the whole
team is a different shape: one row per PERSON (a table of totals), because a
multi-person answer is not a derivation of one sum — forcing it into per-step rows
would misname per-person totals as steps. A rule gap or unmatched work (below) appears
as its own row, so the caveat is visible in the card itself, not only in the model's
prose.

### `derivation` — the analyst's core card

```json
{
  "kind": "derivation",
  "answer": {"label": "Estimated payout", "value": 5480, "currency": "INR"},
  "steps": [
    {"label": "Base",                  "formula": "flat",                "value": 2000},
    {"label": "Haircuts (14 × ₹20)",   "formula": "per_item_rate",       "value": 280},
    {"label": "Facials (50% of 6,400)","formula": "percent_of_value",    "value": 3200}
  ],
  "assumptions": ["Rate-card prices (4 of 23 bills had counter discounts, ignored)",
                  "Completed bills only", "2–15 August 2026"],
  "groups": [{"label": "facial", "included": ["Clean-up","Fruit Facial","Gold Facial"],
              "excluded": ["Face Threading","Bleach"]}],
  "disclaimer": "Estimate for planning, not a payroll document."
}
```

`steps[].value` are `compute` outputs. `groups[].excluded` is where owner disagreement
usually surfaces, so it is required, not optional.

### `opportunity_list`

```json
{
  "kind": "opportunity_list",
  "proposal_id": "uuid",
  "period_key": "2026-W33",
  "priority_note": "Ordered by opportunity class priority, not predicted return — we don't have enough send history to compare classes yet.",
  "funnel": {"eligible": 248, "excluded": 241, "selected": 7,
             "reasons": {"OPTED_OUT": 31, "HAS_FUTURE_BOOKING": 12, "CONTACT_BUDGET": 40}},
  "rows": [
    {"customer_id": "uuid", "name": "Priya S.", "finder": "birthday",
     "offer": "Free hair spa add-on", "reason": "Birthday on 12 Aug; last visit 5 weeks ago",
     "projected_value": 1250, "included": true, "flags": ["used_assumed_cogs"]}
  ],
  "needs_your_call": [{"name": "Ravi K.", "why": "Redeemed 4 of 5 offers — habituated"}]
}
```

`priority_note` is required while cross-class scoring is priority-based. **Stating the
basis honestly is a product requirement**: fabricated precision destroys trust faster
than admitting you don't know yet.

`flags` surfaces `used_assumed_cogs` so a margin computed from an assumption looks
different from one computed from data.

---

## 4. SSE frames

```
event: progress   data: {"step":"finders","message":"Checking birthdays… 3 found"}
event: token      data: {"text":"You have "}
event: card       data: {<ui_card>}
event: image      data: {"storagePath":"...","caption":"..."}
event: error      data: {"code":"TIMEOUT","message":"..."}
event: done       data: {"session_id":"...","request_id":"..."}
```

`progress` is emitted by the layer doing the work, never by the model. Cards stream as
they arrive. `done` is always the last frame, including after `error`, so the client
always has a terminal signal.

---

## 5. Engine DTOs

```python
@dataclass(frozen=True)
class Candidate:
    customer_id: str
    finder_code: str
    in_class_score: float          # comparable WITHIN a class only
    trigger_reason: str            # owner-facing, e.g. "Birthday on 12 Aug"
    service_scope: list[str]
    facts: dict                    # prose bands for S4; never raw floats to the model
    suppression_reasons: list[str]

@dataclass(frozen=True)
class Play:
    offer_code: str
    mechanism_class: str
    discount_type: Literal["PERCENTAGE","FLAT","NONE"]
    discount_value: Decimal
    service_ids: list[str]
    validity_days: int
    projected_margin: Decimal
    used_assumed_cogs: bool

@dataclass(frozen=True)
class ProposalDraft:
    period_key: str
    branch_id: str
    plays: list[Play]
    targets: list[Target]
    funnel: dict
    no_action_reason: str | None    # set ⇒ plays is empty
    context_snapshot: dict          # rulebook + briefing at decision time
    run_steps: list[RunStep]
```

Two deliberate properties. `in_class_score` is named to make it obvious it is **not**
comparable across finders — the naming is the guard against a future agent summing them.
`context_snapshot` freezes the rulebook and briefing so *"why did it propose that?"* is
answerable months later, after the rulebook has been edited.

---

## 6. Reason codes

**Run-level `NO_ACTION`:** `INSUFFICIENT_HISTORY` · `STAGE_0_MANUAL_ONLY` ·
`RULEBOOK_INCOMPLETE` · `TENANT_INACTIVE` · `MESSAGING_DISABLED` · `WALLET_LOW` ·
`PROPOSAL_PENDING` · `COOLDOWN_ACTIVE` · `NO_CAPACITY` · `OCCUPANCY_HIGH` ·
`NO_VALID_PLAY` · `MODEL_RECOMMENDS_NO_ACTION` · `FESTIVAL_CALENDAR_STALE`

**Per-customer suppression:** `OPTED_OUT` · `NO_VALID_PHONE` · `NO_NAME` ·
`LIFECYCLE_<STATE>` · `HAS_FUTURE_BOOKING` · `BIRTHDAY_WINDOW` · `CONTACT_BUDGET` ·
`HABITUATED` · `HELD_BACK` · `OTHER_BRANCH_CUSTOMER` · `NO_BRANCH_ATTRIBUTION` (§8)

**Take-step rejection:** `UNKNOWN_CODE` · `SCOPE_EMPTY` · `DISCOUNT_CAP` ·
`MARGIN_FLOOR` · `COMMISSION_FRICTION` · `WALLET_LIMIT` · `TEMPLATE_UNFIT`

**Owner rejection (fixed enum — feeds the feedback loop):** `TOO_DISCOUNTED` ·
`WRONG_SERVICE` · `WRONG_CUSTOMERS` · `BAD_TIMING` · `MESSAGE_TONE` ·
`TOO_MANY_RECIPIENTS` · `OTHER`

The owner-rejection enum is **fixed on purpose**. Free text appended to a policy prompt
would be unbounded growth plus an unreviewed memory-poisoning vector. Repeated enum
signals map deterministically to *proposed* rulebook edits the owner approves explicitly.

---

## 7. HTTP surface

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/api/ai/chat` | JWT | existing buffered chat |
| POST | `/api/ai/chat/stream` | JWT | SSE chat |
| GET | `/api/ai/sessions` | JWT | thread list |
| GET/DELETE | `/api/ai/sessions/{id}` | JWT | thread detail |
| POST | `/api/ai/opportunities/run` | JWT + **OWNER** | manual run |
| GET | `/api/ai/opportunities/proposal` | JWT + **OWNER** | current proposal |
| POST | `/api/ai/opportunities/proposal/{id}/approve` | JWT + **OWNER** | promote + dispatch |
| POST | `/api/ai/opportunities/proposal/{id}/reject` | JWT + **OWNER** | verdict + reason enum |
| GET/PUT | `/api/ai/rulebook` | JWT + **OWNER** | policy |
| POST | `/internal/ai/scan` | **OIDC** | scheduled scan, **no tenant in body** |

Every `/api/ai/opportunities/*` and `/api/ai/rulebook` route carries an **explicit
`role == 'OWNER'` check in the handler.** Do not rely on RLS alone: RLS returning zero
rows is not the same as a clear 403, and the difference is what the owner sees.

---

## 8. Audience scope — org-wide vs branch-only

> `audience_scope` is one column of `ai.salon_rulebook`. The **full** rulebook column set
> — every field an owner sets, and every field they deliberately cannot — is §10.

`customers` is unique on `(org_id, phone_number)`: **a customer belongs to the org, not
to a branch.** Without a filter, a two-branch org's weekly scan targets every org
customer from every branch — so someone who has gone to Kothrud for a year gets a "we
miss you" from Baner, and gets it twice in one week.

One org-level setting on `ai.salon_rulebook`:

| Column | Type | Default | Meaning |
|---|---|---|---|
| `audience_scope` | `TEXT CHECK (audience_scope IN ('BRANCH_ONLY','ORG_WIDE'))` | **`'BRANCH_ONLY'`** | which of the org's customers a branch's campaigns may reach |

**Org-level, not branch-level, deliberately.** If branch A set `ORG_WIDE` and branch B
set `BRANCH_ONLY`, A would target B's customers while B did not reciprocate — a one-way
raid produced by two settings that each look reasonable alone. Whether branches share an
audience is a property of how the business is run: one decision, made once.

`BRANCH_ONLY` is the default because the errors are asymmetric. A customer not contacted
is a missed opportunity. A customer contacted by the wrong branch of the same salon is an
experience the owner hears about.

### Attribution is derived from `invoices`, never from `customers.branch_id`

```
attributed_branch(customer) = branch_id of their most recent COMPLETED invoice
```

`customers.branch_id` exists and is the obvious candidate. It is the wrong column:

1. **It is a first-seen-at stamp, not current membership.** Written only in the INSERT
   arm of `upsert_walkin_customer` (`018:156-166`); it appears in **no**
   `ON CONFLICT DO UPDATE SET` arm in any writer, and no `UPDATE customers … branch_id`
   exists anywhere in the repo. It records where someone was first billed and never moves.
2. **It is nullable with no default** (`salonos_schema.sql:307-308`, added by
   `ALTER TABLE`), so every pre-migration row is `NULL` and `WHERE branch_id = $1`
   silently drops them. Silent under-targeting is indistinguishable from a quiet week.
3. It misattributes exactly the cross-branch case
   [03-churned §7](opportunities/03-churned.md) already documents.

`invoices.branch_id` is **`NOT NULL`** (`salonos_schema.sql:103`) and records where the
customer was actually served — the same rule as D-028 (recency from `invoices`, not from
the `last_visit_date` cache). Query: `app/data/queries/branch_attribution.sql`.

**Single-valued by construction.** Exactly one branch per customer — the most recent, not
"any branch ever visited". Two branches each claiming the same person and each sending in
the same week is the actual complaint. Most-recent also follows a customer who switches
branches, which "branch with the most visits" does not. Ties break on visit count, then
`branch_id`, so a re-run selects the same people.

### Suppression codes (add to §6)

| Code | When |
|---|---|
| `NO_BRANCH_ATTRIBUTION` | no COMPLETED invoice anywhere in the org — cannot be attributed |
| `OTHER_BRANCH_CUSTOMER` | last served at a different branch of this org |

Both are **suppressions with a visible reason, never a silent drop** — the funnel shows
the owner *"12 excluded: last served at your other branch"*, which is also how they learn
the setting exists. Under `ORG_WIDE` neither fires, **including `NO_BRANCH_ATTRIBUTION`**:
the owner has said the branches share an audience, so "we don't know where they were
served" is not a reason to skip them.

**No new column on `customers`, and no migration to `public`.** One column on a table the
`ai` schema already owns.

### This is a filter, not a security boundary

The `customers` SELECT policy is **org-scoped, not branch-scoped**
(`salonos_rls.sql:351-355`: `org_id = auth.jwt()->'app_metadata'->>'org_id'` AND role in
`('OWNER','MANAGER')`). Every OWNER can already read every customer in their org, by
design. This filter decides who it is *appropriate to message*; it removes no leak and
creates no tenancy boundary. Tenant isolation remains `org_id` + RLS, unchanged. Do not
cite `audience_scope` as an access control.

`/internal/*` accepts no tenant identifier. Work is enumerated server-side (I4).

---

## 9. `ai.offer_catalog` — the mechanism table

**24 rows. Global — no `org_id`, no `branch_id`, one row per mechanism for the whole
platform.** This is the outermost of five rings; it answers exactly one question: *which
of the 24 mechanisms may this salon use **at all**?* See [08 §6](08-opportunity-finder.md)
for the four inner rings.

### Why global and not per salon — D-053

The alternative is 24 rows per branch. At 1500 branches that is 36,000 rows, and **no way
to fix a mistake once**: discovering that `MYSTERY_OFFER` damages luxury brands would mean
1500 `UPDATE`s. Worse, a new salon has no rows, so something must generate them — and
whatever generates them *is* the global rubric, now written implicitly instead of
explicitly.

**The catalog holds physics; the rulebook holds policy.** *"A percentage discount erodes
price perception"* is a fact about percentage discounts — true in Pune and in Nashik. *"This
salon will not use them"* is a fact about the salon, and it lives in `ai.salon_rulebook`.

Per-salon behaviour is produced by the **join**, not by per-salon rows:

```
4 business_goal × 3 brand_posture × 3 pricing_tier × 3 context_mode = 108 behaviours
```

…from 24 global rows, plus `forbidden_offer_codes` per branch, which is free-form and
makes the space effectively unbounded. One code path, parameterised — never forked per
salon type. Forking is how this becomes unmaintainable at 1500 branches.

### Columns

```sql
code                        TEXT PRIMARY KEY
display_name                TEXT        NOT NULL
mechanism_class             TEXT        NOT NULL   -- diversity key (08 §8): last class sent is forbidden
requires_salon_capabilities TEXT[]      NOT NULL DEFAULT '{}'
requires_customer_traits    TEXT[]      NOT NULL DEFAULT '{}'
forbidden_customer_traits   TEXT[]      NOT NULL DEFAULT '{}'
min_data_maturity           SMALLINT    NOT NULL DEFAULT 1
margin_risk                 TEXT        NOT NULL CHECK (margin_risk IN ('MINIMAL','VERY_LOW','LOW','MEDIUM','HIGH'))
brand_risk                  TEXT        NOT NULL CHECK (brand_risk  IN ('VERY_LOW','LOW','MEDIUM','HIGH'))
erodes_price_perception     BOOLEAN     NOT NULL
requires_price_cut          BOOLEAN     NOT NULL
tier_viability              JSONB       NOT NULL   -- {"BUDGET":"HIGH","MID":"MEDIUM","LUXURY":"LOW"}
owned_by_workflow           TEXT                   -- 'birthday' | 'churned' | NULL; NULL = regular_due may use it
template_code               TEXT        NOT NULL   -- which APPROVED template expresses it
is_enabled_globally         BOOLEAN     NOT NULL DEFAULT TRUE
disabled_reason             TEXT                   -- required when is_enabled_globally = FALSE
```

**There is no discount value anywhere in this table, and that is the point.** The catalog
says *whether* a mechanism cuts price (`requires_price_cut`) and whether doing so damages
the brand (`erodes_price_perception`). The *number* is computed per customer per run by
four independent constraints, and the **minimum wins**:

```
1. rulebook ceiling      value ≤ max_discount_pct
2. margin veto           (price − disc − cogs) / (price − disc) ≥ min_margin_floor_pct
                         cogs = trusted cost_price, else assumed → sets used_assumed_cogs
3. depth non-escalation  value ≤ previous depth sent to THIS customer
4. NET > 0               gross_uplift × incrementality − discount_cost > 0
final = min(1, 2, 3, 4)
```

So one `DISCOUNT_PCT` row yields **20% at a budget salon with a 15% floor and 8% at a
luxury salon with a 55% floor** — and never appears at all where `brand_posture =
'PREMIUM_PROTECTED'`. Same row, different answer, no per-salon table.

### The two new gates — D-054

Added to the menu query in [08 §6](08-opportunity-finder.md):

```sql
-- tier gate
AND (tier_viability ->> branch.pricing_tier) <> 'UNVIABLE'

-- brand gate: a VETO, not a weight
AND NOT (rulebook.brand_posture = 'PREMIUM_PROTECTED' AND erodes_price_perception)
AND brand_risk_rank(brand_risk) <= brand_risk_rank(rulebook.max_brand_risk)
```

**Margin and brand are two different vetoes, and conflating them is why luxury salons get
bad suggestions.** Margin asks *can I afford this?* — arithmetic, already enforced in
[08 §7](08-opportunity-finder.md). Brand asks *should I be seen doing this?* — perception.
A 20%-off at a luxury salon can clear a 55% margin floor comfortably and still be the
wrong move. Neither is a scoring weight: put either inside `NET` and a high-uplift
customer can carry a brand-destroying discount to a positive total.

`tier_viability` maps `plans/offers.md`'s T1–T4 onto the schema's actual axis. That doc
conflates *price band* with *chain size*; `pricing_tier` (`BUDGET`/`MID`/`LUXURY`,
inferred) is the real axis, and `subscription_tier` is **Hivance billing, not the salon's
price band**. Collapse: T1→`BUDGET`, T2+T4→`MID`, T3→`LUXURY`. Chain size is dropped — it
is not a property of an offer.

### Phase 1 live menu

`is_enabled_globally = FALSE` rows still exist, so the catalog stays a complete
description of the mechanism space and the menu query needs no special cases. **Every
disabled row carries `disabled_reason`** — a future session must be able to tell
"deliberately off" from "forgotten".

| Live at Stage 1 (7) | Stage 2 (+3) | Owner-triggered | Off — no data | Off — another workflow owns |
|---|---|---|---|---|
| `ADDON_FREE` `BUNDLE_SUITE` `REBOOKING_INCENTIVE` `SPEND_THRESHOLD` `VOLUME_PACKAGE` `UPGRADE_DIFFERENTIAL` `BOUNCEBACK_VOUCHER` | `DISCOUNT_CASH` `DISCOUNT_PCT` `OFFPEAK_YIELD` | `FLASH_LASTMIN` | `SUBSCRIPTION` `REFERRAL_TWO_SIDED` `REFERRAL_ONE_SIDED` `RETAIL_GWP` `MINI_SAMPLE` `GROUP_PARTY` `LOYALTY_POINTS` `PREPAID_PASS` `GIFT_CARD_BONUS` `MYSTERY_OFFER` | `BIRTHDAY_MILESTONE` `WINBACK_LAPSED` `FIRST_TIME_DISCOUNT` |

**All 7 Stage-1 offers run on derived capabilities alone** — `HAS_ADDON_CANDIDATE`,
`HAS_MULTI_CATEGORY_CATALOG`, `HAS_TIERED_CATALOG`, `HAS_APPOINTMENTS`, all pure SQL over
`catalog_items` / `appointments` / `invoices`. **The engine works before the owner answers
anything.** That is a deliberate property, not a coincidence.

`LOYALTY_POINTS`, `PREPAID_PASS`, `GIFT_CARD_BONUS` are off with
`disabled_reason = 'no balance storage exists; flip when the wallet ships'` — **D-055**.
`branches.enable_wallets BOOLEAN DEFAULT FALSE` exists (`salonos_schema.sql:304`) and is
read in `AuthContext.tsx:107`, but **no points or credit storage exists in migrations
001–024** — no ledger, no balance column, no redemption path. The flag gates an onboarding
toggle and nothing downstream. So these offers are undeliverable *even where the flag is
on*: they would promise points that cannot be issued or spent.

> **Naming trap, one letter apart in speech.** `enable_wallets` is customer credit
> (**unbuilt**). `message_wallet_balance` is WhatsApp send credit (**built, and debited on
> every campaign** — `010_wallet_and_unread_rpcs.sql:49`). `HAS_LOYALTY` has **no resolver
> in Phase 1** precisely so nothing can read one for the other: gating offers on messaging
> credit would be a silent, plausible-looking bug.

`GROUP_PARTY` is off because guest count was **searched for and is absent** — no
`guest`/`party_size`/`num_guests` column anywhere in migrations 001–024.

---

## 10. `ai.salon_rulebook` — what the owner sets

Every field below needs a UI path, or it never gets filled. The full column set, split by
**when it is asked** — because a thirty-field form on day one is a form nobody finishes.

### Tier 1 — blocking. Six fields, one screen, ~2 minutes.

`RULEBOOK_INCOMPLETE` halts every run until these exist.
UI: **`OfferRulesScreen.tsx`**, Settings → AI Offers.

| Column | Type | Default | Control |
|---|---|---|---|
| `business_goal` | `TEXT CHECK IN ('FILL_CHAIRS','PROTECT_MARGIN','GROW_REGULARS','REVIVE_LAPSED')` | `'GROW_REGULARS'` | 4 radio cards |
| `brand_posture` | `TEXT CHECK IN ('VOLUME_LED','BALANCED','PREMIUM_PROTECTED')` | derived from `pricing_tier` | 3 radio cards, **shown as a suggestion with its evidence** |
| `max_discount_pct` | `SMALLINT CHECK (0–40)` | `20` | slider |
| `max_recipients_per_run` | `SMALLINT CHECK (1–100)` | `40` | stepper |
| `festival_greeting_opt_in` | `BOOLEAN` | `TRUE` | toggle |
| `audience_scope` | `TEXT CHECK IN ('BRANCH_ONLY','ORG_WIDE')` | `'BRANCH_ONLY'` | 2 radio — **multi-branch orgs only** (§8) |

`brand_posture` defaults from the inferred `pricing_tier` (`LUXURY` →
`PREMIUM_PROTECTED`), but is presented as a **suggestion carrying its evidence** — *"We
estimated LUXURY from your ₹2,400 median ticket."* A wrong inference then becomes
*visibly* wrong, which is the only correction mechanism that reliably fires. Silent
defaults get lived with; wrong ones shown with their reasoning get fixed.

### Tier 2 — policy with safe defaults. Same screen, "Advanced".

`min_days_between_campaigns` `7` · `validity_days` `7` · `proposal_ttl_hours` `72` ·
`min_total_targets` `5` · `default_uptake_pct` `12` · `max_brand_risk` `'MEDIUM'` ·
`forbidden_offer_codes TEXT[]` `'{}'` · `never_discount_categories TEXT[]` `'{}'` ·
`owner_notes TEXT` **capped 1000 chars** — the only free-text channel into any prompt
(D-039), and it sits in the semi-stable block, never appended to the constant.

### NOT owner-editable — deliberately

| Field | Why not |
|---|---|
| `min_margin_floor_pct` (55) | **Platform safety floor, not a preference.** Letting an owner lower their own margin veto defeats the veto. |
| `occupancy_halt_pct` (80) / `occupancy_restrict_pct` (60) | Arithmetic thresholds, not policy. |
| contact caps — `max(21, 0.5 × current_gap)`, 2/60d, 8/365d | **Platform integrity.** One WhatsApp number is shared across all tenants: one salon over-messaging degrades Meta quality rating and throttles delivery **for every other salon**. Enforced in SQL where no prompt and no owner setting can override it. |
| `maturity_stage`, `pricing_tier`, `regularity_index` | Measured nightly. An owner-editable maturity stage is a self-granted permission. |

### Tier 3 — capabilities. Never a form.

**`CapabilityInbox.tsx`, 2–3 cards maximum**, rendered on the proposal page the owner
already opens weekly. Each card shows its **evidence** and **what it unlocks**:

> **Do you sell retail products at the counter?**
> We see no product sales in your last 90 days.
> `[ Yes ]` `[ No, services only ]`
> *Unlocks gift-with-purchase — protects margin better than a discount.*

Three properties make this work where a settings form fails: it appears **where the owner
already is**; it **shows its evidence**, so a wrong guess is obviously wrong; it **names
the payoff**, so answering feels like buying rather than admin. ~1 card/month — a
deliberate trickle. Twenty at once is abandoned.

### Tier 4 — `cost_price`, via `stage_blockers`

**Verified: `catalog_items.cost_price` exists in the schema and has zero references
anywhere in `salon-erp-base/src` — no write path at all.** So every margin check today
runs on `assumed_service_margin_pct` and sets `used_assumed_cogs = TRUE`, which the
proposal must surface as a visible warning.

Do not build a COGS form. Surface it as a blocker on the proposal they already opened:

> *"Add cost prices for 6 more services to unlock percentage discounts."* → tap →
> `ServicesScreen.tsx`

**The blocker is the acquisition mechanism.** Owners fill it because it unlocks something,
not because they were asked. This is also the general pattern: **stop asking for data,
start asking for permission.** *"What is your COGS on a keratin treatment?"* is homework
nobody does; *"We estimated 50% margin — right?"* is one tap, and a wrong answer is
obvious on sight.

**Total blocking owner input: six fields, once.** Everything else arrives progressively,
or is derived and never asked.
