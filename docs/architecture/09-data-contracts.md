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

Closed enum. Every kind has a React renderer in
`salon-erp-base/src/components/ai/cards/`.

| Kind | Producer | Payload |
|---|---|---|
| `financial_summary` | `get_financial_summary` | period, revenue, bills, avg, payment mix |
| `service_table` | `get_service_analytics` | rows of service, count, revenue |
| `staff_breakdown` | `get_staff_service_breakdown` | staff, rows of service+count |
| `stylist_metrics` | `get_stylist_metrics` | ranked rows |
| `commission_table` | `calculate_commissions` | per-stylist payout |
| `customer_list` | `get_customer_insights` | focus, rows |
| `catalog_table` | `get_catalog_pricing` | items with price, duration, margin |
| `derivation` | analyst | answer, steps[], assumptions[], exclusions[] |
| `comparison` | analyst | two periods, deltas |
| `opportunity_list` | opportunity finder | proposal_id, rows, funnel, priority note |
| `proposal_detail` | opportunity finder | plays, targets, message previews |

**An unknown `kind` must render as a graceful fallback, never crash.** The PWA is a
cached service-worker app, so an old client will receive new kinds for some time after
deploy. Untested fallback = white screen for users mid-rollout.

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
