# 11 — Engine runtime: ports, stages, capabilities, metering

How the opportunity engine is *assembled*, as opposed to what it decides. Doc
[08](08-opportunity-finder.md) owns the decisions — the twelve stages, the five finders, the
vetoes. This document owns the machinery those decisions run on, and it exists because
"`run()` is a pure library" (invariant I9) is a claim about **dependencies**, and doc 08 never
says how they get in.

Implementation: `app/opportunities/runtime/`, `app/authz/`, `app/meter/`.

Four things are settled here:

| § | Concern | The one-line answer |
|---|---|---|
| [1](#1-ports) | How the engine reaches the world | Narrow `Protocol` ports, injected once, four adapter sets |
| [2](#2-the-stage-driver) | How twelve stages become one loop | Stages are **data**; the driver is written once |
| [3](#3-capabilities) | Who may run it | A deny-by-default capability registry. **`RUN_OPPORTUNITIES` is OWNER-only** |
| [4](#4-metering) | What it costs and who pays | A `Meter` port, reserve-then-commit, separate ceilings for chat and engine |

---

## 1. Ports

### The problem this solves

Doc 08 declares `app/opportunities/` a pure library and `test_architecture.py` asserts it
imports no `fastapi` and no `google.adk`. That test passes trivially while the module still
imports `app.db.gateway`, a Gemini client, and `datetime.date.today()` directly — and then:

- the test path cannot run without a live Postgres,
- the LLM cannot be made deterministic, so **path equivalence (I9) is untestable** — the one
  property the whole "library, not endpoint" design exists to guarantee,
- holdback and jitter read a hidden clock, so "same `(customer_id, period_key)` → same
  assignment, forever" cannot be asserted at two different times,
- metering has no seam, so the scheduled path bills nothing.

Import purity is necessary and nowhere near sufficient. **The engine must not construct its
own collaborators.**

### The shape

One bundle, built by the caller, passed to `run()`:

```python
# app/opportunities/runtime/ports.py — Protocols only. No implementations live here.

class Repo(Protocol):
    """Every row the engine reads or writes. Named methods, never raw SQL strings."""
    async def preflight_facts(self, branch_id: UUID) -> PreflightFacts: ...
    async def candidates(self, finder: str, branch_id: UUID, period: Period) -> list[Candidate]: ...
    async def eligible_menu(self, branch_id: UUID, customer_id: UUID, mode: ContextMode) -> list[OfferCode]: ...
    async def write_run_step(self, run_id: UUID, step: StageRecord) -> None: ...
    async def create_proposal(self, draft: ProposalDraft) -> UUID: ...
    # ... one method per stage need, and no more

class Llm(Protocol):
    """Structured output only. There is no `complete_text` on this port, deliberately."""
    async def structured(
        self, prompt_id: str, prompt_version: str, payload: str, schema: type[T]
    ) -> T | LlmFailure: ...

class Meter(Protocol):
    async def reserve(self, units: int, kind: str) -> Reservation: ...
    async def commit(self, r: Reservation, actual_units: int) -> None: ...
    async def refund(self, r: Reservation) -> None: ...

class Clock(Protocol):
    def now_ist(self) -> datetime: ...
    def period_key(self) -> str: ...          # ISO week in IST

class Progress(Protocol):
    def emit(self, stage: str, message: str) -> None: ...

class Events(Protocol):
    def emit(self, event: str, **fields: object) -> None: ...   # doc 04's eight events
```

```python
@dataclass(frozen=True)
class EngineDeps:
    repo: Repo
    llm: Llm
    meter: Meter
    clock: Clock
    progress: Progress
    events: Events

async def run(ctx: TenantContext, opts: RunOptions, deps: EngineDeps) -> ProposalDraft: ...
```

`RunOptions` keeps only what varies per *run* (`period_key`, `finders`, `max_targets`,
`dry_run`, `trigger`). `on_progress` moves out of it and becomes the `Progress` port —
a callback in an options object was a port wearing a disguise.

### Why `Protocol` and not a base class

Structural typing means an adapter needs no import from `runtime/ports.py` to satisfy it. So
the dependency arrow points **only inward**: adapters know the engine, the engine knows
nothing. That is invariant I10 made mechanical rather than aspirational, and it is what lets
`test_architecture.py` tighten its assertion from "no `fastapi`" to the real rule:

> `app/opportunities/` may import **only** `typing`, `dataclasses`, `decimal`, `datetime`,
> `enum`, `uuid`, `hashlib`, and its own package.

That assertion is worth more than every other test in this document. A `Protocol` is also
zero-cost at runtime and needs no registration, so there is no framework to learn and nothing
to forget to wire.

### Four adapter sets, one core

| Adapter set | `Repo` | `Llm` | `Meter` | `Clock` | Used by |
|---|---|---|---|---|---|
| **live** | `DbGateway` Mode A | Vertex | `UserMeter` | system | interactive tool, manual API |
| **service** | `DbGateway` Mode B | Vertex | `ServiceMeter` | system | `POST /internal/ai/scan` |
| **fake** | in-memory fixtures | replay from JSON | no-op counter | frozen | unit tests, CI |
| **recording** | read-only live | record→JSON | no-op | frozen | `scripts/offer_lab/`, `dry_run` |

The **recording** adapter is the one that pays for the whole design: run once against real
data with `dry_run=True`, capture every LLM exchange to JSON, and every future test replays it
with zero tokens and zero variance. That is how S8's copy is regression-tested without a bill,
and how a prompt change is bisected.

### Testable properties

1. **Import purity, tightened** — the allowlist above, walked over the AST.
2. **Path equivalence (I9)** — the same fixture branch and period through the *live* and
   *service* adapter sets produces byte-identical `ProposalDraft`. Previously unassertable.
3. **No engine module constructs a collaborator** — `assert_no_regex("app/opportunities/",
   r"DbGateway\(|GenerativeModel\(|date\.today\(|datetime\.now\(")`. The clock half of that
   regex is what keeps holdback determinism honest.

---

## 2. The stage driver

### The problem this solves

Doc 08 §2 lists twelve stages and then states four cross-cutting obligations that apply to
every one of them:

> Every stage writes an `ai.run_steps` row. Any stage may end the run `NO_ACTION` with a
> machine-readable reason — **that is a success, and a silent no-op is a bug.**

Written as twelve sequential blocks inside one `run()`, those obligations are twelve
opportunities to forget one. The stage that forgets its `run_steps` row is invisible exactly
when the funnel is being debugged, which is the only time anyone looks. And the failure is
silent — a missing row reads as "that stage dropped nobody".

### Stages are data

```python
class StageOutcome:                 # a closed union
    ...
@dataclass(frozen=True)
class Continue(StageOutcome):  state: RunState
@dataclass(frozen=True)
class NoAction(StageOutcome):  reason: ReasonCode; detail: dict
@dataclass(frozen=True)
class Failed(StageOutcome):    error: ErrorCode; detail: dict

@dataclass(frozen=True)
class Stage:
    code: str                                   # "S2_ELIGIBILITY"
    kind: Literal["sql", "llm", "python"]
    reasons: frozenset[ReasonCode]              # every code this stage may terminate with
    run: Callable[[StageCtx, RunState], Awaitable[StageOutcome]]

PIPELINE: tuple[Stage, ...] = (
    PREFLIGHT, FINDERS, ELIGIBILITY, PER_CLASS_CAP,
    ASSIGNMENT, TAKE_STEP, DIVERSITY, ARBITRATION, COPY, DRAFT,
)
```

The driver is the only place that knows about time, logging, or short-circuiting:

```python
async def drive(ctx, opts, deps, pipeline=PIPELINE) -> ProposalDraft:
    state = RunState.initial(ctx, opts)
    for stage in pipeline:
        started = deps.clock.now_ist()
        deps.progress.emit(stage.code, _human(stage.code))
        outcome = await stage.run(StageCtx(ctx, opts, deps), state)

        await deps.repo.write_run_step(state.run_id, StageRecord(
            code=stage.code, kind=stage.kind, outcome=outcome,
            started_at=started, ended_at=deps.clock.now_ist(),
        ))

        match outcome:
            case Continue(state=new):  state = new
            case NoAction(reason=r):   deps.events.emit("no_action", stage=stage.code, reason=r)
                                       return state.as_no_action(r)
            case Failed(error=e):      deps.events.emit("stage_failed", stage=stage.code, error=e)
                                       raise EngineError(e, stage.code)
    return state.as_draft()
```

Nothing about `ai.run_steps`, timing, progress or `NO_ACTION` appears in a stage body ever
again. A stage is a pure-ish function from state to outcome, and that is the whole reason it
can be unit-tested without a driver.

### What declaring `reasons` buys

`Stage.reasons` looks like bookkeeping and is actually the enforcement mechanism for doc 08's
"a silent no-op is a bug":

- **A stage may not return a reason it did not declare.** The driver asserts membership. A
  typo'd reason code becomes a test failure rather than an unmapped string in a funnel the
  owner is reading.
- **The union of all `reasons` must equal the reason-code enum in
  [09 §6](09-data-contracts.md).** One test, both directions: an orphan code means dead
  documentation, an undeclared code means an unexplainable funnel.
- **Every reason needs a fixture.** Doc 08 §13's property 5 ("every gate has a fixture
  producing its exact reason code") becomes a generated, parametrised test over
  `PIPELINE` — so it cannot fall behind the code, and adding a gate without a fixture fails CI.

### Where the expensive line lives

Doc 08 §2 draws a line after S3 — everything below it costs money. The driver makes that
structural rather than a comment:

```python
LLM_STAGES = frozenset(s.code for s in PIPELINE if s.kind == "llm")
```

The `Meter` reservation ([§4](#4-metering)) is taken immediately before the first `llm` stage
and released immediately after the last, so a run that `NO_ACTION`s at preflight — **most runs,
most weeks, by design** — reserves nothing and bills nothing. Deriving that from `stage.kind`
rather than hardcoding "reserve before S4" means inserting a stage cannot silently move the
paid boundary.

### Adding a finder, adding a stage

Doc 08 §12 promises adding a finder touches three files. This preserves that and extends it:
**adding a stage touches two** — the stage module, and one line in `PIPELINE`. No edit to the
driver, no edit to `run()`, and the generic tests pick it up automatically.

---

## 3. Capabilities

### The problem this solves

There are now **five roles** in `public.user_role` — `OWNER, MANAGER, STAFF, APPRENTICE,
RECEPTIONIST` — and two different questions that get confused with each other:

```
Gate 1  SURFACE     May this identity use AI at all?           OWNER, MANAGER
Gate 2  CAPABILITY  May this identity use THIS capability?      per capability
Gate 3  RLS         May this identity see these rows?           Postgres, always
```

Gate 1 exists and works: `main.py:148` holds `_AI_ALLOWED_ROLES = {"OWNER", "MANAGER"}`,
enforced on every entrypoint because `/ai` has never been route-gated in the SPA.

Gate 2 does not exist. Doc 08 §9 specifies it per-tool as prose — *"`role_from_state(...) !=
"OWNER"` → `NOT_PERMITTED`"* — which means it is re-implemented at each of the four places the
engine is reachable, and the fourth one is where it gets forgotten. **The engine spends the
salon's message wallet and sends to its customers; a MANAGER may use the copilot and must not
be able to do that.**

### The registry

```python
# app/authz/capabilities.py

class Capability(str, Enum):
    ASK_ANALYST       = "ask_analyst"
    READ_CUSTOMERS    = "read_customers"
    RUN_OPPORTUNITIES = "run_opportunities"
    VIEW_PROPOSAL     = "view_proposal"
    APPROVE_PROPOSAL  = "approve_proposal"
    DISPATCH_CAMPAIGN = "dispatch_campaign"
    EDIT_RULEBOOK     = "edit_rulebook"

CAPABILITY_ROLES: Mapping[Capability, frozenset[str]] = MappingProxyType({
    Capability.ASK_ANALYST:       frozenset({"OWNER", "MANAGER"}),
    Capability.READ_CUSTOMERS:    frozenset({"OWNER", "MANAGER"}),
    # ── everything below is OWNER-only: it spends money or reaches a customer ──
    Capability.RUN_OPPORTUNITIES: frozenset({"OWNER"}),
    Capability.VIEW_PROPOSAL:     frozenset({"OWNER"}),
    Capability.APPROVE_PROPOSAL:  frozenset({"OWNER"}),
    Capability.DISPATCH_CAMPAIGN: frozenset({"OWNER"}),
    Capability.EDIT_RULEBOOK:     frozenset({"OWNER"}),
})

def require(cap: Capability, auth: AuthContext) -> None:
    """Raise NotPermitted unless this identity holds `cap`. Deny-by-default, both ways."""
    allowed = CAPABILITY_ROLES.get(cap)
    if allowed is None:
        raise NotPermitted(cap, reason="CAPABILITY_UNREGISTERED")   # fail closed on our bug
    role = (auth.role or "").strip().upper()
    if role not in allowed:                                        # POSITIVE enumeration
        raise NotPermitted(cap, reason="NOT_PERMITTED")
```

### Four properties, each earning its place

**It is a table, so the control is a test rather than a review.** The actual security
assertion is three lines and reads like the policy it enforces:

```python
MONEY_OR_CUSTOMER_FACING = {RUN_OPPORTUNITIES, APPROVE_PROPOSAL, DISPATCH_CAMPAIGN, EDIT_RULEBOOK}

def test_manager_holds_no_money_capability():
    for cap in MONEY_OR_CUSTOMER_FACING:
        assert "MANAGER" not in CAPABILITY_ROLES[cap]
        assert CAPABILITY_ROLES[cap] == frozenset({"OWNER"})
```

A reviewer catches a scattered `if role != "OWNER"` once. That test catches it forever, and it
is the difference between a documented intention and an enforced one.

**Positive enumeration, because migration 041 is what happens otherwise.**
`041_role_enumeration_hardening.sql` was written because two functions decided authorization
with `IF v_role IN ('MANAGER','STAFF','APPRENTICE') THEN <check> END IF` — which reads as a
security control and *executes* as "if one of these three, check; otherwise don't". Adding
`RECEPTIONIST` to the enum therefore became a privilege escalation in the exact function that
exists to be the branch authorization boundary. `role not in allowed` inherits that lesson:
RECEPTIONIST is denied today and a sixth role is denied the day it is added, with no code
change and no migration.

**An unregistered capability raises.** Adding a `Capability` member without a role set fails
closed *and* fails a test — the two failure modes a security default should have.

**`NOT_PERMITTED` is distinct from `NO_DATA`** (D-048), so a MANAGER asking the copilot to find
offers gets a sentence explaining the feature is owner-only, not an empty list that looks like
"you have no customers worth contacting". Silence is the worst possible answer here: it is
indistinguishable from a broken engine.

### Where `RUN_OPPORTUNITIES` is enforced — three layers, on purpose

| Layer | File | Mechanism | Why this layer alone is insufficient |
|---|---|---|---|
| HTTP | `api/routes_opportunities.py` | `require(RUN_OPPORTUNITIES, auth)` → 403 | The tool path does not go through it |
| Tool body | `tools/opportunities_tool.py` | same call → `NOT_PERMITTED` envelope | **The model decides whether to call the tool, so a prompt gate is advisory only** |
| Postgres | `ai.*` policies; `ai.approve_and_promote` | `current_role_name() = 'OWNER'`, else `insufficient_privilege` | RLS returning zero rows is not a clear 403, and the difference is what the owner sees (D-049) |

All three already agree on `OWNER`. The registry's job is to make that agreement a single
declaration instead of three coincidences.

**The frontend is a fourth layer and is not access control.** `/ai/offers` gets an OWNER route
guard because a MANAGER should not see a nav item that 403s — but the guard is courtesy, and
the API must refuse independently.

### What the master agent is told

The prompt is told which capabilities the session holds, so it does not offer what it cannot
do — *"offer proposals are owner-only; this session is a manager"* — and it is told nothing
that would let it decide. The prompt shapes the sentence; the registry decides the outcome
(invariant I5).

---

## 4. Metering

### The problem this solves

`app/ratelimit.py` is the meter on chat and voice, and it is explicit that turning off a tool
does not bound spend:

> `role gate` → MAY this person use the assistant? · `plan gate` → MAY they ask about
> customers? · `THIS FILE` → HOW MANY times, and what has it cost us?

The engine is outside all of it. It makes **two LLM passes per branch per week** — offer
assignment in batches of 8 at ~4 concurrent, plus one copy pass — on a schedule, with no
`kind`, no ceiling, and no cost row. And it cannot simply call the existing entry point:

| Blocker | Evidence | Consequence |
|---|---|---|
| `claim_ai_usage` needs a Mode A session | `03-functions.md:224` — limits passed in, user and org from the session | The scheduled path has **no user by design** (tenant comes from enumeration, never request input — I4) |
| `release_ai_usage` is restricted to "the calling user, the current org, a matching kind, and **the last 10 minutes**" | `03-functions.md:328` | An engine run can exceed 10 minutes, so a refund silently fails |
| `public.ai_usage_ledger` has **RLS enabled and no policy** | `11-security.md` §"RLS enabled but no policy" | Correct and fail-closed — but it means the engine cannot INSERT directly; it must go through a SECDEF writer |

So metering the engine needs **one new migration**, `ai_13`, not a call to an existing function.
That is a finding from the snapshot, not an assumption: check it again with
`python scripts/snapshot_db.py --check` before writing it.

### Reserve, then commit

```python
res = await deps.meter.reserve(units=estimated_batches + 1, kind="opportunity_scan")
try:
    ...                                        # the llm stages
    await deps.meter.commit(res, actual_units=batches_actually_run)
except Exception:
    await deps.meter.refund(res)
    raise
```

Claim-then-hope is wrong here for a reason specific to this engine: **most runs correctly do
nothing.** A branch at `maturity_stage = 0`, or inside `COOLDOWN_ACTIVE`, or with
`OCCUPANCY_HIGH`, ends at S0 having spent nothing. Charging a quota unit for that teaches the
owner the feature is expensive noise, and it makes the usage ledger useless for the question it
exists to answer — *which salons are unprofitable?*

The reservation is taken immediately before the first `kind == "llm"` stage
([§2](#where-the-expensive-line-lives)), so this is enforced by the driver rather than
remembered by a stage.

### Two adapters, two ceilings

| Adapter | Path | Identity | Ledger row | Ceiling |
|---|---|---|---|---|
| `UserMeter` | interactive tool, manual API | the owner's JWT | `user_id` set | the owner's **chat** quota |
| `ServiceMeter` | `POST /internal/ai/scan` | none — org from enumeration | `user_id` NULL, service marker | a separate **engine** budget, per org per month |

**Separate ceilings, because one pool means a weekly scan can eat the chat allowance** — and
chat is the thing the owner notices and pays for. A scan that quietly consumes Monday's
assistant is a support ticket that never mentions the scan.

### The meter is a backstop, not the control

Engine LLM spend is already bounded *structurally*: S1–S3 narrow to ~30 candidates before
anything expensive runs, and 30 candidates is ~4 batches of 8 plus one copy pass. That
architecture — not the quota — is what makes the engine affordable, and it is the same
constraint that makes a 90-second interactive turn possible at all (doc 08 §2).

The meter catches the case where a bug makes that assumption false: a finder returning 4,000
candidates, or a retry loop that shouldn't exist. So the right failure is **hard**: on
reservation refusal the run ends `NO_ACTION / BUDGET_EXHAUSTED`, a first-class outcome with a
reason code, visible on the proposal screen. Not a partial send — a partial send is the one
outcome the owner cannot reason about.

### Cost observability

Every `ai.run_steps` row for a `kind == "llm"` stage records `prompt_id`, `prompt_version`,
input/output/cached token counts and `est_cost_paise`. Two questions become answerable that
are not answerable today, and neither can be reconstructed after the fact:

- *Which salons cost more than they pay?* — per-org engine spend against plan price.
- *Did last Tuesday's prompt edit change the copy?* — bisect on `prompt_version`, which is why
  it is a recorded column rather than a comment.

`ratelimit.py` already logs `cached_content_token_count` for the chat path (F3). The engine
reuses that discipline; it does not invent a second one.

---

## 5. What this document adds to the test suite

Grouped by what breaks if the test is absent.

| # | Property | Absent it, the failure is |
|---|---|---|
| 1 | Import allowlist over `app/opportunities/` | The engine quietly becomes unrunnable outside FastAPI, discovered at S15 |
| 2 | No module constructs `DbGateway`/model client/clock | Holdback determinism cannot be asserted; tests need a live DB |
| 3 | **Path equivalence** — live vs service adapters, identical draft | "The digest disagrees with the chat" — the failure mode that destroys trust |
| 4 | `PIPELINE` reason codes ≡ doc 09 §6 enum | An unexplainable funnel, or dead documentation |
| 5 | Every declared reason has a fixture (parametrised over `PIPELINE`) | A gate nobody has ever seen fire |
| 6 | Every stage writes exactly one `run_steps` row | A stage invisible during the only debugging that matters |
| 7 | `MANAGER ∉` every money-facing capability | A manager spends the wallet |
| 8 | Unregistered capability raises | A new capability defaults open |
| 9 | Reservation taken iff the run reaches an `llm` stage | Billing for runs that correctly did nothing |
| 10 | `dry_run=True` writes zero rows, asserted by row count | `offer_lab` mutates production |

Properties 3, 5 and 7 are the three that cannot be replaced by careful review.

---

## 6. Relationship to the other documents

This document is **additive**. It changes no decision in doc 08 — every gate, veto, threshold
and reason code there stands exactly as written. What changes is that doc 08's §13 list of ten
testable properties becomes mostly *generic* tests over `PIPELINE` and `CAPABILITY_ROLES`,
instead of ten bespoke ones somebody has to remember to write.

| Doc | Relationship |
|---|---|
| [00](00-principles.md) | I9 and I10 are what §1 makes mechanical. I5 is what §3 makes mechanical. |
| [02](02-identity-and-data-access.md) | The `Repo` port's live/service adapters are Modes A and B. Mode C (`/o/{token}`) does not pass through the engine. |
| [04](04-failure-and-observability.md) | The driver is the single emitter of `no_action` and `stage_failed`. |
| [08](08-opportunity-finder.md) | **Doc 08 wins on every decision.** This document owns assembly only. |
| [09 §6](09-data-contracts.md) | The reason-code enum is the authority; `Stage.reasons` is checked against it. |
| [10](10-file-layout.md) | Adds `opportunities/runtime/`, `app/authz/`, `app/meter/`. |
