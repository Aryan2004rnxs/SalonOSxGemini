# offer_lab -- Phase 0 selection-validation harness

Implements P0-P8 of
[`plans/workflow/regular_offer_planning/SELECTION_VALIDATION.md`](../../plans/workflow/regular_offer_planning/SELECTION_VALIDATION.md)
(Session S7, per `docs/architecture/EXECUTION_GUIDE.md`). P9-P14 (longitudinal
26-period run, closed-loop 52-period calibration, sensitivity sweep, human
panel export) are **not implemented in this pass** -- see "What this session
did not build" below.

**Deliberately outside `gemini-orchestrator/` and `salon-erp-base/`** so
nothing here can accidentally ship. No LLM, no ADK, no network, no Supabase
write path. Local Docker Postgres only.

## What this answers

One question above all others (§0): *does the twelve-layer L0-L5 pipeline
beat "message anyone whose gap is 1.3x their own median"?* If it doesn't,
the honest move is to ship the one-liner and keep the arbiter substrate
(contact ledger, lifecycle, holdback, attribution) — that's where the
durable value lives regardless of this answer.

## Running it

```bash
# 1. Start local Postgres (disposable; nothing here is real data)
docker compose up -d

# 2. Apply the schema (idempotent -- safe to re-run)
docker exec -i offer_lab_pg psql -U offer_lab -d offer_lab < schema.sql

# 3. Generate the 42-dataset matrix (6 archetypes x 7 volume rungs), seeded
python gen.py --seed 42

# 4. Run everything and get the verdict report
python run_phase0.py
# -> writes out/phase0_verdict.md and prints it to stdout

# Or run pieces individually:
python bakeoff.py          # P6 -- the bake-off table
python contamination.py    # P8 -- the contamination bias table
python -m pytest tests/ -v # P7 (cold-start ladder, mandatory) + the import-ban test
```

To wipe and regenerate from scratch: `docker compose down -v && docker compose up -d`,
then repeat steps 2-3.

## Reading the report

`out/phase0_verdict.md` has five sections, in the order §4-§6 present them:

1. **Cold-start ladder** — per archetype x rung: maturity stage, reason
   code, selected count. V0-V2 must show 0 selected everywhere (this is
   also asserted by `tests/test_cold_start_ladder.py`, which fails the
   build if violated — the report section is for reading, the test is for
   enforcing).
2. **Baseline bake-off** — B0 (random) / B1 (top days-since-last) / B2
   (1.3x personal median) / B3 (the full pipeline), scored on precision
   and harm rate, per archetype (never pooled). The pass bar and how B3
   did against it.
3. **Contamination** — the primary case (a cold WOMENS_PREMIUM salon
   primed from a BARBER_TIGHT-only platform pool) and its mirror, with a
   bias/selected-ratio classification per §6.2's table.
4. **regularity_index adaptivity** — sanity check that a chaotic clientele
   selects fewer than a clockwork one at equal population (D-011).
5. **SEASONAL_BRIDAL abstention** — whether the model correctly abstains
   on an acyclic clientele, per §9's outcome table.

Read the **two-tier framing** (§0, §3) before trusting any number: Tier 1
(cold-start refusal, gap calibration, contamination) depends only on *when*
people visit and is strong evidence. Tier 2 (precision, waste, harm) depends
on the invented response-class model in `gen.py` and is valid only for
**comparing selectors against each other under identical assumptions** —
never as an absolute prediction of a real redemption rate.

## What each module does

| File | P-task | Role |
|---|---|---|
| `docker-compose.yml`, `schema.sql` | P0 | disposable local Postgres, minimal `public` mirror + `offer_lab` ground-truth schema |
| `load_real.py` | P1 | sanitised real-data loader — **written, not run** this session (STOP GATE; needs an owner-approved source + branch) |
| `gen.py` | P2 | the 6-archetype x 7-rung synthetic generator |
| `pipeline.py` | P3 | L0-L5, the artefact under test — **may not import `gen.py` or `simulate.py`** |
| `baselines.py` | P4 | B0/B1/B2 — held to the same import ban as `pipeline.py` |
| `score.py` | P5 | precision / waste / harm / gap_bias / non_degeneracy / jaccard / contamination_bias |
| `bakeoff.py` | P6 | runs B0-B3 across the scored rungs, checks the §5 pass bar |
| `tests/test_cold_start_ladder.py` | P7 | the mandatory V0-V2 refusal assertions, as hard pytest failures |
| `contamination.py` | P8 | the cross-archetype prior-borrowing bias test, both directions |
| `report.py`, `run_phase0.py` | — | orchestration + the markdown verdict report |
| `db.py` | — | shared connection helper, not a named P-task |
| `tests/test_no_leak.py` | — | enforces §4's two hard rules on the harness itself |

## What this session did not build

P9 (26-period longitudinal contact-concentration run), P10 (52-period
closed-loop calibration), P11 (real-branch backtest — blocked on P1's STOP
GATE anyway), P12 (parameter sensitivity sweep), P13 (human panel export).
These need `simulate.py` (the response-class closed-loop driver) and/or real
sanitised data, neither of which this pass produced. The harness's shape
(`pipeline.py`'s `platform_branch_ids` parameter, `score.py`'s `jaccard` and
`contact_concentration` functions, `RunResult.gap_estimates`) was built with
these in mind so extending to P9-P13 is additive, not a rewrite.

## Findings this pass surfaced (see `out/phase0_verdict.md` for the full report)

- **B3 does not clear the §5 pass bar against B2** in any of the 6
  archetypes on seed=42 synthetic data. Per §9's own outcome table, the
  honest reading is *revise L3/L4 before shipping, or ship B2*.
- **Cross-archetype platform-prior contamination is measurably unsafe** in
  the primary case (a cold WOMENS_PREMIUM salon primed from a
  BARBER_TIGHT-only pool): the shared-segment cascade level saturates
  quickly for well-supported archetypes, but a genuinely thin platform
  (5-10 salons, several archetypes) can still under-estimate a mismatched
  segment's gap by ~20% and over-select by 6x.
- **SEASONAL_BRIDAL selects with confidence rather than abstaining** at
  higher volume rungs — the acyclic-clientele detector §9 calls for does
  not exist yet in this pipeline implementation.

None of this blocks tracks F/S/E/A per `IMPLEMENTATION_PLAN.md` §7 — only
track R (regular_due) is gated on it, and the four fact-triggered finders
ship independently of this result.
