# Selection Validation — prove the customer-selection logic before building anything

**Status:** must complete before `IMPLEMENTATION_PLAN.md` Phase A begins.
**Writes no migration. Touches no production data. Sends no message. Costs no LLM tokens.**
**Deliverable:** a go / revise / narrow-the-market decision, with evidence.

---

## 0. Why this exists

The offer engine's whole value rests on one claim: *it picks the right customers.* Everything after that — offer mechanics, margin veto, templates, approval UI, attribution — is plumbing around that one decision. If selection is wrong, the plumbing faithfully delivers the wrong message to the wrong person.

And selection is the part most likely to be wrong, because it must hold across:

- **Salon type** — a men's barbershop on a 26-day clock and a bridal studio with no clock at all
- **Customer type** — the clockwork regular, the drifter, the once-a-year event customer
- **Loyalty** — how *regular* someone is, and how *attached* they are
- **Reaction to being messaged** — which ranges from "would have come anyway" to "unsubscribes and never returns"
- **Data volume** — from zero customers to two years of history

The algorithm in `IMPLEMENTATION_PLAN.md` §4 (L0–L5) is a reasonable design. It is also **entirely untested**, and several of its parameters (α, η, β, k) are educated guesses. This document tests it properly, cheaply, and before commitment.

**One question above all others.** Does the twelve-layer pipeline beat *"message anyone whose gap is 1.3× their own median"*? If it doesn't, we ship the one-liner and delete the rest. §5 makes that a formal test with a pass bar, because it is by far the highest-value thing we can learn this week.

---

## 1. What can and cannot be proven before sending a message

Stating this up front, because a harness that appears to validate everything will make us over-trust the parts it can't reach.

| Question | Provable now? | By what |
|---|---|---|
| Does it refuse to run with no data? | **Yes** | Volume ladder V0–V2 |
| Does it degrade sanely as data grows? | **Yes** | Volume ladder V0–V6 |
| Is the gap model calibrated against real humans? | **Yes** | Backtest on your 5 salons |
| Does it avoid people who'd have come anyway? | **Yes** | Waste rate, synthetic + retrospective |
| Does it beat the naive baseline? | **Yes** | §5 baseline bake-off |
| Is selection stable, not weekly noise? | **Yes** | 26-period longitudinal run |
| Does it over-message a few people over time? | **Yes** | Longitudinal contact distribution |
| Do parameters carry more weight than they've earned? | **Yes** | Sensitivity sweep |
| Does a wrong platform prior poison a new salon? | **Yes** | §6 cross-archetype contamination test |
| **Does an offer actually change behaviour?** | **No** | Needs the live holdback |
| **What redemption rate to expect?** | **No** | Needs real sends |
| **Which mechanism suits which customer?** | **No** | Needs the live holdback, per mechanism |

The honest ceiling of this exercise is: *"it identifies who is drifting, avoids people who were coming anyway, refuses to guess when it lacks data, and beats the simple rule."* It cannot tell us offers work. Only the holdback answers that — which is exactly why the holdback ships with the first send.

### Two tiers of confidence in the results

Keep these separate when reading the report:

**Tier 1 — strong.** Anything that depends only on *when people visit*: calibration, cold-start refusal, stability, degeneracy, sensitivity, contamination. The real invoice data validates the gap distributions directly, so synthetic conclusions transfer.

**Tier 2 — comparative only.** Anything that depends on *how people respond to a message*: precision, waste, harm, closed-loop convergence. The response model in §3.3 is invented, and its numbers are guesses. These metrics are valid for **comparing pipeline against baselines under identical assumptions**, and invalid as absolute predictions. A Tier 2 result never justifies a production number shown to an owner.

---

## 2. Three legs, three different questions

None substitutes for another.

| Leg | Data | Answers |
|---|---|---|
| **Synthetic** | Generated, known ground truth | *Is the logic sound?* Degeneracy, cold start, scaling, contamination, precision vs baselines |
| **Real backtest** | Your 5 salons, sanitised, read-only | *Is it calibrated to actual humans?* Gap bias, lifecycle separation, retrospective waste |
| **Human panel** | Real customers, blind-labelled by you or an owner | *Would an owner agree?* The only test of judgment |

Synthetic data cannot validate the model — recovering your own generator's parameters is circular. It *can* prove the pipeline doesn't degenerate, doesn't fire on empty data, and doesn't lose to a one-line heuristic. Those are logic properties, and they're where most of the risk lives.

At ~5 salons and a few hundred customers each, **the panel outranks the statistics.** An AUC computed on 40 events has a confidence interval wide enough to drive a bus through. An experienced owner looking at 60 customers and saying "no, not her, she always comes in December" is high-quality signal, and the *pattern* of disagreement tells us which term is missing — which no aggregate metric does.

---

## 3. The synthetic generator

### 3.1 Six salon archetypes

Chosen to span the space you're selling into, and to include one archetype where the algorithm **should fail** — because a system that doesn't know when it doesn't know is worse than useless.

| Archetype | Gap shape | Ticket | Loyalty character | What it tests |
|---|---|---|---|---|
| `BARBER_TIGHT` | median 26d, CV 0.15 | ₹250 | Very regular, very attached | Does it correctly select **almost nobody**? Discounting a clockwork regular is pure margin donation. |
| `UNISEX_CHAOTIC` | median 45d, CV 0.85, heavy tail | ₹600 | Irregular, weakly attached | Does it select **everybody** because nothing looks on-schedule? |
| `WOMENS_PREMIUM` | multi-clock: cut 35d, colour 75d, facial 30d | ₹2,200 | Regular core, service-specific | Does per-service scoping actually work, or does one blended median describe nobody? |
| `BIMODAL_MIXED` | 40% at 30d CV 0.2; 60% at 90d CV 0.7 | ₹700 | Loyal core + churny tail | Does the population prior get dragged so the loyal core reads as "overdue"? Probably the most common real shape. |
| `THIN_NEW` | 4 months old, 60 customers, 1–2 visits | ₹500 | Unknown | Does shrinkage produce sane output or confident nonsense? |
| `SEASONAL_BRIDAL` | event-driven, no natural cadence, 1–2 visits/yr | ₹8,000 | Attached but acyclic | **The algorithm should abstain here.** If it confidently schedules bridal customers on a 90-day clock, the gap model is being applied where it has no meaning. |

### 3.2 Loyalty as a per-customer axis, not an archetype property

"Loyalty" is two separate things, and conflating them is a modelling error:

```
regularity  ∈ [0.08, 0.90]   coefficient of variation on their own gaps
                             0.08 = clockwork · 0.90 = effectively random
attachment  ∈ [0.0, 1.0]     per-period hazard of permanent churn
```

A customer can be **highly attached but irregular** (comes 4× a year, unpredictably, for 10 years) or **regular but detached** (clockwork for 8 months, then moves house and never returns). These need opposite treatment, and any model that collapses them to one "loyalty score" will treat them the same. Each archetype supplies a distribution over both, so every archetype contains a mix.

### 3.3 Response classes — how they react to being messaged

Five latent classes. The pipeline **must never read these**; the scorer reads them to compute ground truth.

| Class | Behaviour when messaged | Behaviour when not messaged |
|---|---|---|
| `ALWAYS_COMES` | Comes on schedule, redeems opportunistically | Comes on schedule | 
| `OFFER_MOVED` | Visit pulled forward `U(3, 0.3×gap)` days, redeems p≈0.55 | Comes on schedule |
| `OFFER_ONLY` | Comes, redeems p≈0.8 | **Churns** |
| `NEVER_RESPONDS` | No change, no redemption | No change |
| `ANNOYED` | Churn hazard ×1.6 for 2 periods; opt-out p≈0.15 per message | No change |

**`OFFER_MOVED` is the only class where messaging creates value.** `ALWAYS_COMES` is margin donation. `OFFER_ONLY` is short-term revenue bought with long-term habituation. `ANNOYED` is active destruction. `NEVER_RESPONDS` is wasted wallet.

That framing is what makes precision measurable: of the N people selected, how many were actually `OFFER_MOVED`?

Per-archetype weights encode "what kind of clientele is this":

| Archetype | ALWAYS | MOVED | ONLY | NEVER | ANNOYED |
|---|---|---|---|---|---|
| `BARBER_TIGHT` | 0.70 | 0.10 | 0.05 | 0.13 | 0.02 |
| `UNISEX_CHAOTIC` | 0.15 | 0.30 | 0.20 | 0.30 | 0.05 |
| `WOMENS_PREMIUM` | 0.40 | 0.25 | 0.08 | 0.20 | 0.07 |
| `BIMODAL_MIXED` | 0.30 | 0.25 | 0.15 | 0.25 | 0.05 |
| `SEASONAL_BRIDAL` | 0.20 | 0.05 | 0.05 | 0.60 | 0.10 |

**These numbers are invented.** They are internally consistent and directionally defensible, and they are not measurements. Every metric downstream of them is Tier 2. Their purpose is to let baselines and pipeline compete on level ground, not to predict your redemption rate.

### 3.4 The volume ladder — cold start through maturity

Each archetype is generated at seven volumes. This is the spine of the whole exercise, because "how does it behave as data arrives" is a *curve*, not a snapshot.

| Rung | Age | Customers | Visits/customer | Expected behaviour |
|---|---|---|---|---|
| **V0** | day 1 | 0 | — | Refuse. `INSUFFICIENT_HISTORY`. Zero cost. |
| **V1** | 2 weeks | 12 | 1.0 | Refuse. `STAGE_0_MANUAL_ONLY`. **Zero gap observations exist anywhere** — every customer has exactly one visit. |
| **V2** | 6 weeks | 40 | 1.4 | Refuse. Stage 0, `<50 customers`. |
| **V3** | 3 months | 80 | 2.5 | Stage 1. Select ≤15, add-on only, holdback 30%. |
| **V4** | 6 months | 150 | 4.0 | Stage 2 boundary. |
| **V5** | 12 months | 250 | 7.0 | Stage 2 mature, full menu. |
| **V6** | 24 months | 400 | 12.0 | Stage 3. |

**V1 is the sharpest test in the ladder.** With one visit each, *no gap exists for anyone*. The shrinkage cascade must fall through customer → branch → segment → platform → seed and the system must represent that as "I have no information" rather than as a confident prior. Any output at V1 other than a refusal with a reason code is a defect.

Also test the **transitions**, not just the rungs. Run V3→V4→V5 as a continuous timeline and watch for discontinuity: if crossing a maturity boundary jumps the selected count 15 → 40 and triples the mechanism menu in one week, the owner experiences a jolt. Smooth or explainable; not both jarring and silent.

---

## 4. The harness

Lives in `scripts/offer_lab/` — outside `gemini-orchestrator` and `salon-erp-base` so nothing can accidentally ship. Local Postgres (Docker), **real SQL** for L0–L5 so the code promotes into `app/offers/` as a move rather than a rewrite. Python for orchestration and scoring. No LLM, no network, no Supabase write path.

```
scripts/offer_lab/
  README.md          how to run it, and how to read the report
  docker-compose.yml local postgres, disposable
  schema.sql         minimal mirror of the public tables L0–L5 reads
  gen.py             archetype × volume generator, seeded
  load_real.py       sanitised prod dump → scratch schema (READ-ONLY source)
  pipeline.py        L0–L5 per IMPLEMENTATION_PLAN §4 — the artefact under test
  baselines.py       B0–B2, the competition
  simulate.py        response model + closed-loop multi-period driver
  backtest.py        truncate-at-T, predict, score forward (real data)
  score.py           precision / waste / harm / calibration / stability
  panel.py           blind human-review export
  report.py          one markdown report per run, stratified
  sweep.py           sensitivity over α, η, β, k, λ
```

Two hard rules on the harness itself:

1. **`pipeline.py` may not import from `gen.py` or `simulate.py`.** Enforce it with a test. The moment the pipeline can see a latent parameter, every result is worthless and it will not be obvious.
2. **`load_real.py` connects with a read-only role and asserts it.** Attempt a write on startup and require it to fail. Then drop names/phones on load — the harness needs gaps and amounts, never identity.

Seeded and reproducible throughout: same seed → identical dataset → identical selection. A test that can't be re-run identically can't be debugged.

---

## 5. The baseline bake-off — the single most valuable test here

Run four selectors on identical data and score them identically.

| ID | Selector | Cost to build |
|---|---|---|
| **B0** | Random N customers | nothing |
| **B1** | Top N by days-since-last-visit | one query |
| **B2** | `days_since > 1.3 × personal median gap`, cap N | one query |
| **B3** | Full L0–L5 pipeline | the whole plan |

**Pass bar: B3 must beat B2 on precision by ≥ 8 percentage points, and on harm rate by ≥ 3 points, in at least 4 of 6 archetypes.**

If it doesn't, the honest conclusion is that **shrinkage, the Weibull, and the NET arithmetic are not earning their complexity**, and we ship B2 plus the arbiter substrate (contact ledger, lifecycle, holdback, attribution) — which is where most of the real value lives anyway. That would cut Phase A–C by more than half.

I expect B3 to win on `WOMENS_PREMIUM` (per-service clocks are genuinely necessary), `BIMODAL_MIXED` (shrinkage is genuinely necessary), and `THIN_NEW` (B2 has no median to work with). I expect it to be a near-tie on `BARBER_TIGHT` and to lose or tie on `SEASONAL_BRIDAL`, where nothing works. If B3 wins on all six by a wide margin, be suspicious of a leak between generator and pipeline before celebrating.

---

## 6. Test matrix

### 6.1 Cold start and growth — 6 archetypes × 7 volumes = 42 runs

Assert per rung: refusal or not, reason code, count selected, mechanism classes offered, holdback fraction, and which cascade level supplied each customer's gap estimate.

| Check | Pass |
|---|---|
| V0, V1, V2 produce zero selections | **Mandatory.** A single selection at V0–V2 is a hard fail. |
| V0–V2 emit a specific reason code, never a silent empty result | **Mandatory** |
| V1 gap estimates all report `interval_basis = 'NO_HISTORY'` or platform-seed | **Mandatory** |
| V3 selects between 1 and 15, add-on mechanisms only | **Mandatory** |
| Selected fraction is monotone-ish across V3→V6 | no reversal > 30% |
| No maturity transition changes selected count by more than 2.5× in one period | else document the jolt |

### 6.2 Cross-archetype prior contamination — the most dangerous untested assumption

Hierarchical shrinkage borrows strength from the platform. **With 5 salons, the platform prior is 5 salons.** If they're all barbershops on a 26-day clock and salon #6 is a colour specialist, every one of their colour customers inherits a 26-day prior and reads as catastrophically overdue on week one.

Test it directly:

1. Seed the platform prior from `BARBER_TIGHT` only.
2. Cold-start a `WOMENS_PREMIUM` salon at V3.
3. Measure gap bias and selected fraction against a correctly-primed control.

| Result | Meaning |
|---|---|
| Bias < 15%, selection similar | Cascade is robust. The ≥30-observation support floor is doing its job. |
| Bias 15–40% | Needs a guard: require segment-level support before borrowing, or widen the floor. |
| Bias > 40% or selection > 2× control | **The cascade is unsafe at current platform scale.** Restrict borrowing to same-`salon_type` segments, or refuse to borrow at all below N salons and fall back to per-service seeds. |

Run the mirror case too (premium prior, barbershop cold-start). Asymmetry matters: over-estimating a gap suppresses selection (safe, invisible), under-estimating inflates it (unsafe, and it looks like enthusiasm).

### 6.3 Longitudinal behaviour — 26 consecutive periods, V5

Single-period tests are blind to the failures that matter most. Run six months of weekly cycles with the response simulator closing the loop.

| Metric | Pass |
|---|---|
| Contact concentration — messages per customer over 26 weeks | **No customer exceeds 8.** p95 ≤ 5. |
| Selection stability — Jaccard, week N vs N+1, excluding legitimate state changes | ≥ 0.50 |
| Oscillation — customers entering/leaving selection ≥3 times | < 10% of ever-selected |
| Habituation — customers reaching `is_habituated` | < 15% by week 26 |
| Opt-outs from `ANNOYED` customers | < 5% of that class |
| Contact ledger never violates its own rules | **Mandatory, zero tolerance** |

The concentration distribution is the one to look at first. A design can look impeccable every single week and still deliver 8 messages to the same 20 people over six months — the classic failure of every naive re-engagement system, invisible to any per-period test.

### 6.4 Closed-loop calibration — 52 periods, V5

The only way to test the feedback loop before it runs for a year in production. Feed simulated outcomes back into α (realised compression), `P(redeem)`, and the incrementality prior.

| Check | Pass |
|---|---|
| α converges toward the generator's true pull-forward | within 20% by week 40 |
| No oscillation or divergence at η = 0.05, 0.10, 0.20 | **Mandatory** — if it diverges, the learning rate is unsafe at any value we'd ship |
| Predicted NET vs realised NET | ratio in [0.6, 1.6] by week 40 |
| Holdback recovers true incrementality | within 30% at 30% holdback, pooled |

That last one is quietly important: it tells us whether a 30% holdback pooled across 10 branches is actually enough to measure anything, *before* we spend a quarter finding out it wasn't.

### 6.5 Real-data backtest — per branch, 3 truncation points

For each qualifying branch (≥6 months, ≥40 repeat customers): truncate at T, run L0–L5, compare against what actually happened after T. Three values of T so results aren't one lucky week. **Report per branch, never pooled** — pooling hides exactly the heterogeneity under test.

| Metric | Definition | Pass |
|---|---|---|
| **Gap bias** | signed median (predicted − actual) ÷ predicted | within ±10% |
| Gap spread | median abs error ÷ predicted | ≤ 25% |
| Lifecycle separation | observed 60-day return rate, `DUE` vs `AT_RISK` | ≥ 20pp apart |
| **Retrospective waste** | selected who returned in-window with no offer sent | < 55% |
| Discrimination | AUC of `P(active)` → returned within 30d | ≥ 0.62 |
| Non-degeneracy | selected ÷ eligible | 5%–40% |

**Gap bias is load-bearing.** Every lifecycle state, every `annual_gain`, every NET is computed off that clock. Bias shifts *everyone* systematically; spread is noise the shrinkage exists to absorb. If bias fails, nothing downstream is worth measuring.

Retrospective waste is the closest offline proxy to incrementality available. It's biased optimistic — some of those returns might have been *late* without a nudge — but a number above 70% is damning regardless of which way the bias runs.

### 6.6 Sensitivity — do the guessed parameters carry unearned weight?

Sweep α, η, β, k, λ at ±20% and ±40%. For each: change in selected set (Jaccard), change in count, change in predicted NET.

| Result | Response |
|---|---|
| Selection shifts < 25% at ±20% | Parameter is safe to ship as a guess. |
| Shifts 25–50% | Needs a documented default and a visible owner override. |
| Shifts > 50% | **Load-bearing on a guess.** Either derive it from data or remove the term. |

Expected outcome, stated as a prediction so we can be wrong on the record: β and η (the Weibull) will prove nearly inert, in which case flatten `P(active)` to 1.0 and delete two parameters. α will prove highly sensitive, because it multiplies straight into `annual_gain`, which means it must come from feedback edge 3 rather than a constant.

---

## 7. The human panel

`panel.py` exports 30 selected and 30 rejected per branch, shuffled, verdict hidden, each as plain prose:

```
#17  6 visits since Nov 2024. Haircut roughly every 4 weeks, very regular.
     Last seen 5 weeks ago. Spends ₹1,250 — above this salon's average.
     Never had colour. No booking on the calendar.

#18  3 visits. Gaps of 22, 96, then 41 days — no clear rhythm.
     Last seen 7 weeks ago. Spends ₹400.
```

You (ideally with one salon owner) mark each: **would message / wouldn't / unsure**. Then reveal.

| Agreement | Reading |
|---|---|
| ≥ 75% | Selection matches expert judgment. Strongest single signal available at this scale. |
| 60–75% | Read the disagreements for the missing term. Usually spend, service mix, or something a human knows and the schema doesn't. |
| < 60% | **Trust the panel over the metrics.** Something structural is wrong and the aggregate numbers are hiding it. |

Track false positives and false negatives separately — "you'd message someone I skipped" and "you'd never message someone I picked" are different bugs with different fixes.

---

## 8. Task sequence

| ID | Task | Output | Gate |
|---|---|---|---|
| **P0** | Docker Postgres + `schema.sql` mirroring the public tables L0–L5 reads | environment | — |
| **P1** | `load_real.py` — sanitised, identity-stripped, read-only-asserted | real data loaded | **STOP** — confirm read-only and sanitised before first run |
| **P2** | `gen.py` — 6 archetypes × 7 volumes, seeded, latent params recorded separately | 42 datasets | — |
| **P3** | `pipeline.py` — L0–L5 per §4 of the plan, incl. the reimplemented median-gap logic, ≥30-obs support floor, redemption-window capacity sizing. **No LLM.** | the artefact | — |
| **P4** | `baselines.py` — B0, B1, B2 | competition | — |
| **P5** | `score.py` — precision / waste / harm / calibration / stability / concentration | scorer | — |
| **P6** | **Bake-off:** B0–B3 across all 42 datasets | comparison table | **STOP** — if B3 doesn't clear §5's bar, stop and re-scope |
| **P7** | Cold-start ladder assertions (§6.1) | pass/fail per rung | **STOP** — any selection at V0–V2 halts everything |
| **P8** | Contamination test (§6.2) | bias table, both directions | **STOP** — decides whether cross-archetype borrowing ships at all |
| **P9** | `simulate.py` + longitudinal 26-period run (§6.3) | concentration histogram, stability | — |
| **P10** | Closed-loop 52-period calibration (§6.4) | convergence plots at 3 learning rates | — |
| **P11** | `backtest.py` on real branches, 3 truncation points (§6.5) | per-branch calibration | — |
| **P12** | `sweep.py` sensitivity (§6.6) + recommendation on which parameters to keep, derive, or delete | parameter verdict | — |
| **P13** | `panel.py` export | blind review pack | **STOP** — hand to you |
| **P14** | **Verdict report** — every criterion pass / fail / not-provable, with an explicit recommendation | one document | **STOP** — go / revise / narrow |

P2–P5 are parallelisable. P6 and P7 are the cheap high-information tests and should land first — they can kill or confirm the approach before the expensive longitudinal work is built.

Rough effort: 3–5 working days. Nothing deployed, no migration, no Meta submission, no token spend.

---

## 9. What each outcome means

Naming the responses now, so a bad result can't be rationalised later.

| Finding | Response |
|---|---|
| B3 ≈ B2 | **Ship B2.** Delete L2–L5. Keep the arbiter substrate — lifecycle, contact ledger, holdback, attribution — which is where the durable value is. Saves most of Phase A–C. |
| B3 loses to B1 | Something is inverted. Do not proceed; debug the pipeline. |
| Selection fires at V0–V2 | Hard blocker. Stage 0 gate is not doing its job. |
| Contamination bias > 40% | Restrict shrinkage to same-`salon_type` segments, or forbid platform borrowing until N ≥ 20 salons. **This is a real risk at 5 salons and the reason the test exists.** |
| Gap bias fails on one archetype | Per-segment α, or exclude that archetype at launch. Still sellable — to fewer salons, honestly. |
| Gap bias fails everywhere | The gap model is wrong (likely median-vs-mode, or per-service cells too thin). Do not build on it. |
| `SEASONAL_BRIDAL` selects confidently | The model is applying a cadence where none exists. Add an "acyclic clientele" detector and abstain. **A system that abstains is worth more than one that guesses.** |
| `CHAOTIC` selects > 60% | Dispersion must become a filter, not a multiplier. |
| AUC ≈ 0.5 | Weibull is decoration. Flatten `P(active)` to 1.0, rank on `annual_gain` × margin, say so plainly. |
| Contact concentration > 8 messages | Contact budget is insufficient. Fix before any launch — this is the failure that gets a WhatsApp number rate-limited for every tenant. |
| Stability < 0.3 | Add hysteresis: a previously-selected customer needs materially higher NET to be reselected. |
| Closed loop diverges | Feedback edges do not ship enabled. Log only, recalibrate by hand quarterly. |
| Panel agreement < 60% | Trust the panel. Read the disagreements. |
| Everything passes cleanly | Be suspicious of a generator/pipeline leak before proceeding. Verify the import ban, then go. |

---

## 10. What this does not change

`IMPLEMENTATION_PLAN.md` stands as written. This document gates its Phase A and may amend §4 L2–L5 based on findings; everything else — the `ai` schema, arbiter substrate, contact ledger, attribution tokens, holdback, templates, owner approval — is unaffected by any outcome here, because none of it depends on *which* algorithm selects the customers. That separation is deliberate: it's what lets us test the risky part cheaply without stalling the rest.

The two async items on the critical path — the five Meta template submissions (T2) and the festival calendar (T3) — are independent of this work and can proceed in parallel. Template approval takes days of calendar time we don't control, so starting it now costs nothing and saves a week later.
