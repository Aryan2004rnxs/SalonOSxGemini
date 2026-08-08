# 08 — Opportunity finder

The offer engine. Finds customers worth contacting, assigns an offer to each, and writes
a **draft proposal** for the owner to approve.

Implementation: `app/opportunities/`.

**This component is a library, not an endpoint.** That is invariant I9 and the most
important structural decision in this document.

---

## 1. Standalone by construction

One public entry point. It does not know who called it.

```python
# app/opportunities/engine.py
async def run(ctx: TenantContext, options: RunOptions) -> ProposalDraft:
    """Find opportunities for one branch and return a draft proposal.

    Pure. No FastAPI, no ADK, no SSE, no HTTP. Persistence is the caller's job.
    Progress is reported through options.on_progress, which may be a no-op.
    """
```

```python
@dataclass(frozen=True)
class RunOptions:
    period_key: str                       # ISO week in IST
    finders: list[str] | None = None       # None = all enabled
    max_targets: int | None = None
    dry_run: bool = False                  # compute, persist nothing
    on_progress: Callable[[str, str], None] = _noop
    trigger: Literal["interactive","scheduled","manual","test"] = "manual"
```

### Four invocation paths, one core

| Path | Caller | Identity | Persists |
|---|---|---|---|
| **Interactive** | `find_opportunities` single-turn sub-agent | Mode A (owner's JWT) | yes |
| **Scheduled** | `POST /internal/ai/scan` (OIDC cron) | Mode B, enumerated | yes |
| **Manual/ops** | `POST /api/ai/opportunities/run` | Mode A | yes |
| **Test/lab** | `scripts/offer_lab/` | fixture | no (`dry_run`) |

Every path calls the same `run()`. **A behavioural difference between the interactive and
weekly results is therefore impossible** — which is what stops "the digest disagrees with
the chat", the failure mode that destroys trust in a system like this.

### The dependency rule, enforced

```
app/opportunities/  →  services/  →  data/  →  db/
```

`app/opportunities/` may **not** import `fastapi`, `google.adk`, `sse_starlette`, or
anything from `app/api/` or `app/tools/`. A test asserts this by inspecting imports. Get
this wrong and the engine becomes untestable and un-schedulable in one step.

### Scheduled path: tenant comes from enumeration

```python
@router.post("/internal/ai/scan")
async def scan(body: ScanRequest, _oidc = Depends(verify_oidc)):
    # body carries NO tenant. Ever. It says "run the weekly scan".
    branches = await enumerate_eligible_branches(limit=BATCH)
    for b in branches:
        ctx = TenantContext.service(org_id=b.org_id, branch_id=b.branch_id, ...)
        draft = await opportunities.run(ctx, RunOptions(..., trigger="scheduled"))
        if draft.has_plays:
            await persist(ctx, draft)
            await notify_owners(ctx, draft)
```

A trigger accepting `{"branch_id": ...}` would be a tenant-impersonation endpoint. The
bridge already enforces the same rule by resolving `branchId` from `req.user` rather than
the body (`whatsappController.js:544-547`).

Chunk the batch: Cloud Scheduler's `attemptDeadline` caps at 30 minutes, so the endpoint
processes a bounded set and returns; the scheduler runs every 5 minutes until the queue
drains.

---

## 2. Stage sequence

```
S0  PREFLIGHT          SQL     branch gates → NO_ACTION with a reason code
S1  FINDERS            SQL     5 classes in parallel → candidates + in-class score
S2  ELIGIBILITY        SQL     consent · booking · contact budget · lifecycle
S3  PER-CLASS CAP      SQL     top ~8 per class → ~30 total
──────────────── expensive below this line ────────────────
S4  OFFER ASSIGNMENT   LLM     one batched pass → 2–3 ranked candidates per customer
S5  TAKE STEP          Python  walk candidates; first passing ALL filters wins
S6  DIVERSITY          SQL     mechanism variety · depth cap · jitter · holdback
S7  ARBITRATION        SQL     cross-class priority; losers defer
S8  COPY               LLM     template variables → deterministic linter
S9  DRAFT              SQL     write ai.proposals; return {summary, ui_card}
─────────────── run ends. Owner acts later. ───────────────
S10 APPROVE → DISPATCH API     promote to public; send with the owner's JWT
S11 ATTRIBUTION        SQL     6-stage funnel; feedback edges
```

Every stage writes an `ai.run_steps` row. Any stage may end the run `NO_ACTION` with a
machine-readable reason — **that is a success, and a silent no-op is a bug.**

### Why offer assignment comes *after* the per-class cap

The order you might reach for — find customers, assign offers, then rank — has two
defects:

1. **250 customers × an LLM call cannot fit a 90-second interactive turn.** SQL must
   narrow to ~30 first. This is a hard constraint from
   [04](04-failure-and-observability.md#3-timeouts-at-every-layer), not an optimisation.
2. **You cannot rank across classes before the offer exists**, because the offer
   determines discount cost, and cost is most of the return value.

So: SQL scores *within* class (cheap, over everyone), LLM judges *fit* for the survivors
(expensive, over ~30). That split is what makes the engine viable at all.

---

## 3. S0 — Preflight gates

| Condition | Reason code |
|---|---|
| `maturity_stage = 0` | `STAGE_0_MANUAL_ONLY` |
| rulebook missing or incomplete | `RULEBOOK_INCOMPLETE` |
| branch or org inactive | `TENANT_INACTIVE` |
| `enable_whatsapp = FALSE` | `MESSAGING_DISABLED` |
| wallet < 10 | `WALLET_LOW` |
| open proposal exists | `PROPOSAL_PENDING` |
| last dispatch within `min_days_between_campaigns` | `COOLDOWN_ACTIVE` |
| 3-day capacity = 0 | `NO_CAPACITY` |
| zero COMPLETED invoices | `INSUFFICIENT_HISTORY` |
| occupancy ≥ 80% | `OCCUPANCY_HIGH` |

**Stage 0 is a real product recommendation, not a limitation.** A 30-customer salon
doesn't need an offer engine; it needs the recall call list — cheaper, converts better,
zero habituation risk, and it accumulates the data that unlocks Stage 1. Shipping an
engine there produces confident nonsense and burns the wallet.

Occupancy 60–80% → proceed in `MARGIN_PROTECT` mode: menu restricted to
`ADDON_FREE, BUNDLE, THRESHOLD, UPGRADE`; all cash and percentage discounts removed. If
`dow_index_ready = FALSE` (under 8 weeks of data), skip the occupancy gate entirely and
force `MARGIN_PROTECT`.

---

## 4. S1 — The five finders

Each is an independent module under `app/opportunities/finders/`, implementing:

```python
class Finder(Protocol):
    code: str
    priority: int                  # cross-class tiebreak
    requires_maturity: int         # minimum branch maturity stage
    async def find(self, ctx, opts) -> list[Candidate]: ...
```

| Finder | Nature | Doc | Gated by `SELECTION_VALIDATION.md`? |
|---|---|---|---|
| `birthday` | deterministic | [opportunities/01-birthday.md](opportunities/01-birthday.md) | No |
| `final_callback` | deterministic | [opportunities/02-final-callback.md](opportunities/02-final-callback.md) | No |
| `churned` | deterministic | [opportunities/03-churned.md](opportunities/03-churned.md) | No |
| `festival` | deterministic + seeded calendar | [opportunities/04-festival.md](opportunities/04-festival.md) | No |
| `regular_due` | **statistical (gap model)** | [opportunities/05-regular-due.md](opportunities/05-regular-due.md) | **Yes** |

**This is the sequencing win.** Only one finder depends on an unvalidated model. Ship
four; validate the fifth in parallel. Real value in front of an owner in weeks, and the
risky component is the only thing whose failure can be attributed to the risky component.

Registration is asserted against the filesystem, so a finder that exists but isn't
registered fails a test rather than silently doing nothing.

### The salon-adaptivity coefficient — measured, not judged

The requirement: churny clientele → filter harder; loyal clientele → select more.
**Correct goal. It must not be an LLM judgment.**

"Is this salon's customer base loyal?" is one query:

```
regularity_index(branch) = median over customers of ( IQR(own gaps) / median(own gaps) )
```

Low → clockwork clientele (barbershop). High → drifters. That single measured number sets
strictness, selection cap, and mechanism bias.

Why not the LLM: there is **no ground truth for "loyal"**, so a model's answer can never
be calibrated, and it will vary across runs on identical data. The measured index is
explainable to the owner, testable, and it is literally the axis the four archetypes in
`SELECTION_VALIDATION.md` vary along — meaning Phase 0 already validates it.

What the LLM *should* do here: **draft** the initial rulebook for owner approval,
**explain** why a coefficient moved, and **read** `customer_notes` free text — which is
genuinely irreplaceable and the only qualitative data in the schema.

### Cross-class ranking needs a common currency you don't have yet

A birthday offer has high response and low incrementality — they'd probably have come. A
churn win-back is the reverse. Ranking them together requires expected **incremental
margin**, which needs `P(redeem)` and an incrementality estimate. Neither exists before
holdback data.

**So at cold start: fixed priority order**, stated plainly in the UI as a priority rather
than dressed up as a computed comparison.

```
BIRTHDAY(100) > FINAL_CALLBACK(90) > FESTIVAL(70) > CHURNED(50) > REGULAR_DUE(30)
```

A computed cross-class score at this stage would be fiction. Fabricated precision
destroys owner trust faster than admitting you don't know yet.

**Show the top item from each class, not just the winner.** The owner knows things the
model cannot ("she moved to Mumbai"), and "here are five things you could do this week"
is a better product than "do this". A rejection then also tells you *which finder* was
wrong — much richer feedback.

---

## 5. S2 — Eligibility

Per candidate, every exclusion recorded in `suppression_reasons TEXT[]` so the funnel is
visible:

| Filter | Reason code |
|---|---|
| **audience scope — not this branch's customer** | `OTHER_BRANCH_CUSTOMER` / `NO_BRANCH_ATTRIBUTION` |
| `accepts_marketing = FALSE` | `OPTED_OUT` |
| phone fails normalisation | `NO_VALID_PHONE` |
| `full_name` blank | `NO_NAME` (a template variable may never be empty) |
| lifecycle state not targetable by this finder | `LIFECYCLE_<state>` |
| future appointment `SCHEDULED`/`ARRIVED` | `HAS_FUTURE_BOOKING` |
| contact budget violated | `CONTACT_BUDGET` |
| `is_habituated` | `HABITUATED` → **flagged, not excluded**; routed to a "needs your call" list |

**Audience scope runs first**, and the order is a cost decision, not a style one: in a
two-branch org it removes roughly half the candidates before anything expensive touches
them. Contract and rationale in [09 §8](09-data-contracts.md#8-audience-scope--org-wide-vs-branch-only);
implementation in `app/data/audience.py`.

`ai.salon_rulebook.audience_scope` is `BRANCH_ONLY` by default. Attribution is derived
from `invoices.branch_id` (`NOT NULL`) — **never from `customers.branch_id`**, which is a
nullable first-seen-at stamp that no writer ever updates. Under `ORG_WIDE` this filter is
a no-op and nothing is dropped.

**It is an audience filter, not a tenancy control.** `customers` RLS is org-scoped, so an
OWNER can already read every customer in the org; this decides who it is appropriate to
*message*.

Contact budget: `customer_cooldown_days = max(21, 0.5 × current_gap)`, max 2 per rolling
60 days, max 8 per rolling 365.

Why the 21-day floor, strongest reason first: **one WhatsApp number is shared across all
tenants.** Meta's quality rating responds to blocks and reports, and a low rating
throttles the shared tier — so one salon over-messaging degrades delivery for every other
salon. That makes "don't annoy customers" a **platform integrity constraint**, which is
why the cap lives in SQL where no prompt or owner setting can override it. (Also: T9
validity is 7 days, so 7 + 7 dead + 7 buffer ≈ 21; and two sends 21 days apart with
jitter look random, whereas 14 looks like a fortnightly programme.)

**Manual sends are never blocked, but must be written to `ai.contact_ledger`** with
`was_manual = TRUE`. Otherwise the ledger lies: a manual blast Monday plus a background
offer Tuesday, and the system believes it was careful. Manual sends must be *visible* to
the automation even though they aren't *governed* by it.

---

## 6. S4 — Offer assignment (the one LLM pass)

Batches of 8, ~4 concurrent, deterministic batching by score so re-runs match. A
malformed batch fails 8 customers, not the run.

**The payload is prose with labelled bands, never raw floats:**

```
Priya S. — 6 visits since Feb 2025
Usual: haircut every ~4 weeks (very regular). Now 5 weeks — slightly late.
Spends: ₹1,250/visit (above this salon's average)
Mix: haircut always, hair spa 3 times, never colour
Offers: 1 sent (Jun), not redeemed. Last visit came with no offer.
Note (staff, Mar): "prefers Anjali, always books evenings"
```

~40% fewer tokens than a numeric dump, and the model reasons about a person rather than
parsing a vector. Every number needed for a *decision* was already computed in S1–S3;
what's asked here is judgment about *fit*. The bands also structurally prevent arithmetic
(I1) — you cannot add labels.

Returns per customer **2–3 ranked candidates** plus an optional **veto with reason** —
e.g. *"note says they complained about pricing twice; a discount confirms their view that
you're overpriced."* Reading `customer_notes` is something only a model can do.

### Menu pre-filtering: the model can only pick from what it is given

**This is how "don't cross salon offer boundaries" is enforced — not by asking.**

```sql
eligible = ai.offer_catalog
  WHERE is_enabled_globally
    AND requires_salon_capabilities <@ branch_capabilities
    AND requires_customer_traits    <@ customer_traits
    AND NOT (forbidden_customer_traits && customer_traits)
    AND code NOT IN (rulebook.forbidden_offer_codes)
    AND (owned_by_workflow IS NULL OR owned_by_workflow = this_finder)
    AND (context_mode <> 'MARGIN_PROTECT'
         OR mechanism_class IN ('ADDON_FREE','BUNDLE','THRESHOLD','UPGRADE'))
    AND min_data_maturity <= branch_ai_state.maturity_stage
    -- tier gate
    AND (tier_viability ->> branch.pricing_tier) <> 'UNVIABLE'
    -- brand gate: a VETO, not a weight
    AND NOT (rulebook.brand_posture = 'PREMIUM_PROTECTED' AND erodes_price_perception)
    AND brand_risk_rank(brand_risk) <= brand_risk_rank(rulebook.max_brand_risk)
```

Full column set and the 24 seeded rows: [09 §9](09-data-contracts.md). The rulebook fields
this query reads, and where the owner sets each: [09 §10](09-data-contracts.md).

Two capability axes matter. `LOYALTY_POINTS` needs `HAS_LOYALTY` on the salon **and**
`HAS_WALLET_HISTORY` on the customer. `FIRST_TIME_DISCOUNT` needs `visit_count = 0`,
which this workflow never has — so it drops out **mechanically**, not by instruction.

**The tier and brand gates are separate from the margin veto in [§7](#7-s5--take-step), on
purpose.** Margin asks *can I afford this?*; brand asks *should I be seen doing this?* A
20%-off at a luxury salon can clear a 55% margin floor comfortably and still be the wrong
move. Neither is ever a scoring term — see D-054.

Because `HAS_RETAIL`/`HAS_NPS`/`HAS_LOYALTY`/`HAS_PREPAID`/`HAS_GIFT_CARDS`/
`HAS_REFERRAL_TRACKING`/`HAS_SUBSCRIPTION` are never true in Phase 1, the 24-primitive
catalog reduces to a **~11-code live menu** — 7 background-live at Stage 1, 10 at Stage 2,
plus 1 owner-triggered. Correct and intended: the action space is bounded by what the
product can actually deliver.

**All 7 Stage-1 offers run on derived capabilities only** — nothing the owner must answer
first. `HAS_LOYALTY` has **no resolver at all** in Phase 1 (D-055): `enable_wallets` exists
as a flag but no points or credit storage does, so those offers would promise balances that
cannot be issued or spent.

One naming trap: **`subscription_tier` is Hivance billing, not the salon's price band.**
Use `pricing_tier` (inferred), `business_goal`, and the measured `regularity_index`.

---

## 7. S5 — Take step

Per customer, walk the ranked candidates top-down. **First one passing every filter
wins.** None pass → that customer is dropped with a logged reason. All dropped →
`NO_ACTION / NO_VALID_PLAY`.

| Filter | Rule |
|---|---|
| Code in menu | else `UNKNOWN_CODE` |
| Service scope resolves | active, `(branch_id IS NULL OR = ctx.branch_id)`, non-empty |
| Discount cap | `PERCENTAGE`: ≤ `max_discount_pct`. `FLAT`: ≤ `max_discount_pct/100 × min(scoped price)` |
| **Margin floor — HARD VETO** | `(price − discount − cogs)/(price − discount) ≥ min_margin_floor_pct`. Record `used_assumed_cogs`. |
| Commission protection | `commission_model = 'GROSS_PERCENTAGE'` → cash and % discounts **forbidden** (`COMMISSION_FRICTION`) |
| Wallet | count ≤ balance, and ≤ `min(max_recipients_per_run, 100)` |
| Template fit | must express in T9's 5 variables; `{{3}}` ≤ 100 chars, non-empty |

**Margin is a veto, never a weight.** Put `margin_pct` inside a score and a high-uplift
customer can carry a margin-destroying discount to a positive total. Below a 60% margin
index, percentage discounts are *prohibited*, not merely disfavoured.

**No LLM retry loop.** Walking a ranked list is deterministic, cheap, debuggable, and
"nothing sent" is a first-class outcome. Re-invoking the model with a violation list is
the pattern this replaces.

---

## 8. S6 — Diversity, fatigue, holdback

Applied **after** ranking, not as scoring terms.

| Mechanism | Rule |
|---|---|
| **Holdback** | 30% / 20% / 10% by maturity stage. `hash(customer_id ‖ period_key)` — reproducible, auditable, rotating. Does three jobs: breaks the pattern, **creates the control group**, cuts spend. |
| Mechanism variety | the last `mechanism_class` sent to this customer is **forbidden** |
| Depth non-escalation | may not exceed the previous depth to the same customer. 25% after they ignored 15% teaches that ignoring you is profitable. |
| Day jitter | `hash(customer_id, period) mod 11 − 5` days. Always landing at day 40 teaches day 40. |
| Fatigue decay | non-response decays score; **a visit with no preceding offer restores it.** De-training — the goal is teaching them full price is normal. |

**The holdback ships with the first send.** You cannot retroactively construct a
counterfactual, and without one the honest statement is only *"23 people who got an offer
came in"* — which says nothing about causation.

A 5–10% holdback is **worse than none** at this scale: 40 targets × 10% = 4 controls, a
confidence interval spanning roughly 0–70%, and a number that *looks* like evidence. So:
larger holdback early (30% → 10% as data accrues), pool priors platform-wide per quarter,
and never show one salon an uplift percentage derived from 4 controls — show
`Redeemed: 5 of 40` and platform priors separately.

---

## 9. S9 — The draft, and where it must NOT be written

**`ai.proposals` (status `DRAFT`). Never `public.active_campaigns`.**

`public.get_public_offers` (migration `009:289`) exposes an active campaign on the
booking portal **the instant the row exists**. A draft written to `public` is a discount a
customer can see and claim before anyone approved it — a direct violation of invariant I2
and of the stated requirement that everything goes through the owner.

```
finder   →  ai.proposals (DRAFT)         invisible to customers
owner    →  public.active_campaigns      now live, now claimable
approves     + campaign_offers + offer_services + tokens minted
```

Return to the master:

```python
{
  "summary": "7 opportunities worth ~₹18,400. Top: 3 birthdays this week.",
  "ui_card": {"kind": "opportunity_list", "proposal_id": "...", "rows": [...],
              "funnel": {"eligible": 248, "excluded": 241, "selected": 7}},
  "state": {"active_proposal_id": "..."},
}
```

Rows never enter model context (I6). The funnel is what makes the 7 believable.

**Idempotency** via the partial unique index in
[03](03-state-management.md#7-concurrency) — asked twice, the second call reuses the open
proposal.

**Role gate in the tool body**, not the prompt: STAFF can chat, so
`role_from_state(...) != "OWNER"` → `NOT_PERMITTED`. The model decides whether to call
the tool, so a prompt gate is advisory only.

---

## 10. S10 — Approve and dispatch

1. Verify JWT, `role = 'OWNER'`, org matches the proposal.
2. Status must be `AWAITING_APPROVAL` and not expired. Status-guarded `UPDATE` → a second
   concurrent approver is a no-op returning **409**, not a double send.
3. **Re-run S5 validation** on any edited play. The owner may lower a discount, never
   raise it above `max_discount_pct`. Re-check the margin floor.
4. **Re-check the wallet** — it may have been spent since the proposal. If short, offer a
   reduced list; 402 if zero.
5. Create `public.active_campaigns` + one `campaign_offers` per play + `offer_services`.
   This is what makes it visible on the portal and attributable via
   `invoices.applied_campaign_offer_id`.
6. Mint `ai.offer_tokens` per target (Mode C pattern, mirroring `015_receipt_tokens.sql`).
7. Dispatch via the bridge **with the owner's JWT** —
   `POST /api/whatsapp/campaign/send` returns **403 for SERVICE_KEY**
   (`whatsappController.js:449-451`). Also write `campaign_delivery_logs` with
   `campaign_type = 'AI_REGULAR_OFFER'` so `CustomersPage.tsx` keeps working.
8. Write `ai.contact_ledger` for every send.

The bridge's 403 on service-key auth is why dispatch happens inside the owner's approve
request rather than in a background job. It is also, conveniently, the right security
posture.

---

## 11. S11 — Attribution

Six stages, every one a real foreign key:

| Stage | Source |
|---|---|
| SENT | `ai.proposal_targets.send_status` |
| DELIVERED | YCloud webhook → `whatsapp_messages.status` |
| **OPENED** | `GET /o/{token}` → `ai.offer_tokens.first_opened_at` ← the missing link today |
| BOOKED | `appointments.intended_campaign_offer_id` |
| REDEEMED | `invoices.applied_campaign_offer_id` |
| REVENUE | `invoices.total_amount` |

Today T9's button suffix is the **salon slug**, identical for every recipient, so you
cannot tell who clicked. The fix is an established pattern in this codebase:
`whatsappController.js:150-161` already routes `manage → /m/` and `receipt → /r/`. Add
`offer → /o/`.

Drop-off localises the failure: SENT→DELIVERED is phone data quality; OPENED→BOOKED means
the offer is unattractive; BOOKED→REDEEMED means no-shows. Different fixes, today
indistinguishable.

**The walk-in path is not optional.** Most Indian salon customers will not book online,
so booking-only attribution discards the majority case *and* biases learning toward the
online-booking subset. The billing screen shows:

> 🎁 **Priya has an active offer** — 20% off Haircut, expires 30 Aug
> `[ Apply to this bill ]` `[ Not using it ]`

One tap sets `applied_campaign_offer_id`. `[ Not using it ]` is real signal — it
distinguishes "wrong offer" from "never noticed".

Feedback edges: redemption rate → `P(redeem)`; holdback → incrementality; **realised
compression → α** (did the 28-day customer targeted for a 24-day return actually come at
24, or at 27? If systematically 27, α is too aggressive and every projection is
inflated — nothing else catches this); realised margin → cost confidence; owner
rejections → *proposed* rulebook edits.

---

## 12. Module layout

```
app/opportunities/
  engine.py              run() — the only public entry point
  registry.py            finder registration; asserted against the filesystem
  context.py             BranchContext, RunOptions, ProposalDraft
  preflight.py           S0
  finders/
    base.py              Finder protocol, Candidate
    birthday.py          02-…/01
    final_callback.py    02-…/02
    churned.py           02-…/03
    festival.py          02-…/04
    regular_due/         05 — the only non-trivial one
      __init__.py
      lifecycle.py       state assignment
      shrinkage.py       hierarchical gap estimation
      uplift.py          target gap, annual gain
      ranker.py          light rank, dedup, capacity
  eligibility.py         S2
  assignment.py          S4 — the one LLM pass
  takestep.py            S5
  diversity.py           S6
  arbitration.py         S7
  copy.py                S8 + template linter
  draft.py               S9 persistence
  approval.py            S10
  attribution.py         S11
  prompts.py             constants only
```

**Adding a finder touches 3 files:** the finder, the registry, its doc. Nothing else.
That's the change budget from [00](00-principles.md#r3--the-change-budget), and it's the
property that keeps this maintainable as features accrete.

---

## 13. Testable properties

1. **Import purity** — `app/opportunities/` imports no `fastapi`, `google.adk`, or
   `app/api/*`. Automated.
2. **Path equivalence** — interactive and scheduled runs on the same fixture branch and
   period produce identical drafts. This is invariant I9 made testable.
3. **Idempotency** — two concurrent runs create one proposal.
4. **`dry_run` writes nothing** — assert row counts before and after.
5. **Every gate has a fixture** producing its exact reason code.
6. **Holdback determinism** — same `(customer_id, period_key)` → same assignment,
   forever.
7. **Take-step walk** — first candidate fails, second passes, second is chosen.
8. **Margin veto** — a candidate below the floor is never selected, at any score.
9. **Never writes `public` before approval** — assert zero rows in `active_campaigns`
   after S9.
10. **Registry completeness** — every finder file is registered.
