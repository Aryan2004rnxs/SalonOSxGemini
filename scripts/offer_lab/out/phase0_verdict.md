# Phase 0 verdict report

Generated against the 42-dataset synthetic matrix (seed=42), archetypes x volume rungs, as of 2026-08-08.

**Tier framing (§0, §3):** Tier 1 (calibration, cold-start, contamination) is strong evidence. Tier 2 (precision, waste, harm) is comparative-only under an invented response model -- valid for ranking selectors against each other, invalid as an absolute prediction.

---

## Cold-start ladder (§6.1)

| Archetype | Rung | Stage | Reason | Selected |
|---|---|---|---|---|
| BARBER_TIGHT | V0 | 0 | INSUFFICIENT_HISTORY | 0 |
| BARBER_TIGHT | V1 | 0 | STAGE_0_MANUAL_ONLY | 0 |
| BARBER_TIGHT | V2 | 0 | STAGE_0_MANUAL_ONLY | 0 |
| BARBER_TIGHT | V3 | 1 | - | 8 |
| BARBER_TIGHT | V4 | 2 | - | 12 |
| BARBER_TIGHT | V5 | 3 | - | 17 |
| BARBER_TIGHT | V6 | 3 | - | 17 |
| UNISEX_CHAOTIC | V0 | 0 | INSUFFICIENT_HISTORY | 0 |
| UNISEX_CHAOTIC | V1 | 0 | STAGE_0_MANUAL_ONLY | 0 |
| UNISEX_CHAOTIC | V2 | 0 | STAGE_0_MANUAL_ONLY | 0 |
| UNISEX_CHAOTIC | V3 | 1 | - | 5 |
| UNISEX_CHAOTIC | V4 | 2 | - | 16 |
| UNISEX_CHAOTIC | V5 | 3 | - | 26 |
| UNISEX_CHAOTIC | V6 | 3 | - | 54 |
| WOMENS_PREMIUM | V0 | 0 | INSUFFICIENT_HISTORY | 0 |
| WOMENS_PREMIUM | V1 | 0 | STAGE_0_MANUAL_ONLY | 0 |
| WOMENS_PREMIUM | V2 | 0 | STAGE_0_MANUAL_ONLY | 0 |
| WOMENS_PREMIUM | V3 | 1 | - | 1 |
| WOMENS_PREMIUM | V4 | 2 | - | 24 |
| WOMENS_PREMIUM | V5 | 3 | - | 52 |
| WOMENS_PREMIUM | V6 | 3 | - | 63 |
| BIMODAL_MIXED | V0 | 0 | INSUFFICIENT_HISTORY | 0 |
| BIMODAL_MIXED | V1 | 0 | STAGE_0_MANUAL_ONLY | 0 |
| BIMODAL_MIXED | V2 | 0 | STAGE_0_MANUAL_ONLY | 0 |
| BIMODAL_MIXED | V3 | 1 | - | 2 |
| BIMODAL_MIXED | V4 | 2 | - | 9 |
| BIMODAL_MIXED | V5 | 3 | - | 21 |
| BIMODAL_MIXED | V6 | 3 | - | 43 |
| THIN_NEW | V0 | 0 | INSUFFICIENT_HISTORY | 0 |
| THIN_NEW | V1 | 0 | STAGE_0_MANUAL_ONLY | 0 |
| THIN_NEW | V2 | 0 | STAGE_0_MANUAL_ONLY | 0 |
| THIN_NEW | V3 | 1 | - | 5 |
| THIN_NEW | V4 | 2 | - | 12 |
| THIN_NEW | V5 | 3 | - | 23 |
| THIN_NEW | V6 | 3 | - | 26 |
| SEASONAL_BRIDAL | V0 | 0 | INSUFFICIENT_HISTORY | 0 |
| SEASONAL_BRIDAL | V1 | 0 | STAGE_0_MANUAL_ONLY | 0 |
| SEASONAL_BRIDAL | V2 | 0 | STAGE_0_MANUAL_ONLY | 0 |
| SEASONAL_BRIDAL | V3 | 1 | - | 0 |
| SEASONAL_BRIDAL | V4 | 2 | - | 5 |
| SEASONAL_BRIDAL | V5 | 3 | - | 21 |
| SEASONAL_BRIDAL | V6 | 3 | - | 51 |

**Maturity-transition jolts observed** (documented per §6.1's "else document the jolt"):

- **UNISEX_CHAOTIC** V3->V4: selected count 5 -> 16 (3.2x) -- exceeds the 2.5x no-jolt guideline (§6.1, non-mandatory row)
- **WOMENS_PREMIUM** V3->V4: selected count 1 -> 24 (24.0x) -- exceeds the 2.5x no-jolt guideline (§6.1, non-mandatory row)
- **BIMODAL_MIXED** V3->V4: selected count 2 -> 9 (4.5x) -- exceeds the 2.5x no-jolt guideline (§6.1, non-mandatory row)
- **SEASONAL_BRIDAL** V4->V5: selected count 5 -> 21 (4.2x) -- exceeds the 2.5x no-jolt guideline (§6.1, non-mandatory row)

---

## Baseline bake-off (§5) -- the single most valuable test

Pass bar: B3 beats B2 by >=8pp precision AND >=3pp harm-rate reduction, in >=4/6 archetypes.

| Archetype | B2 precision | B3 precision | delta (pp) | B2 harm | B3 harm | harm delta (pp) | Cleared? |
|---|---|---|---|---|---|---|---|
| BARBER_TIGHT | 0.094 | 0.172 | +7.8 | 0.013 | 0.000 | +1.2 | no |
| UNISEX_CHAOTIC | 0.317 | 0.294 | -2.2 | 0.062 | 0.044 | +1.8 | no |
| WOMENS_PREMIUM | 0.258 | 0.165 | -9.4 | 0.085 | 0.092 | -0.7 | no |
| BIMODAL_MIXED | 0.176 | 0.092 | -8.4 | 0.041 | 0.039 | +0.1 | no |
| THIN_NEW | 0.253 | 0.289 | +3.6 | 0.062 | 0.040 | +2.2 | no |
| SEASONAL_BRIDAL | 0.025 | 0.020 | -0.5 | 0.135 | 0.205 | -7.0 | no |

**0/6 archetypes cleared the bar. PASS_BAR_MET = False**

---

## Cross-archetype prior contamination (§6.2)

| Cold-started | Primed from | Gap bias | Selected ratio (mis/control) | Classification |
|---|---|---|---|---|
| WOMENS_PREMIUM | BARBER_TIGHT | -19.7% | 6.00x | UNSAFE_AT_CURRENT_SCALE |
| BARBER_TIGHT | WOMENS_PREMIUM | +0.0% | 1.00x | ROBUST |

---

## regularity_index adaptivity (D-011, testable property 9)

| Archetype | Rung | regularity_index | Selected |
|---|---|---|---|
| BARBER_TIGHT | V5 | 0.136 | 17 |
| UNISEX_CHAOTIC | V5 | 0.451 | 26 |

UNISEX_CHAOTIC (26) < BARBER_TIGHT (17): **False**

---

## SEASONAL_BRIDAL abstention check (§9)

- V3: stage=1, reason=-, selected=0
- V5: stage=3, reason=-, selected=21

---

## Recommendation

**B3 (the full L0-L5 pipeline) does NOT clear the §5 pass bar against B2** (days_since > 1.3x personal median gap) in any of the 6 archetypes. Per §9's own outcome table ("B3 ~= B2"), the honest reading is: **ship B2, or revise the pipeline's L3/L4 formulas before re-testing.** The arbiter substrate this session did NOT build -- contact ledger, lifecycle, holdback, attribution -- remains the durable value regardless of this result, per §10.

**Cross-archetype prior contamination is UNSAFE at current platform scale** (§6.2: bias exceeded 40% and/or selected count exceeded 2x control in at least one direction when a cold-started salon's platform prior was drawn from a mismatched archetype). Per §9: restrict shrinkage to same-`salon_type` segments, or forbid platform-level borrowing until there are materially more salons on the platform than exist today.

**regularity_index adaptivity (testable property 9, 05-regular-due.md §9) FAILS**: UNISEX_CHAOTIC selected MORE customers than BARBER_TIGHT at equal population (V5), the opposite of the required direction. This is because `pipeline.py` computes `regularity_index` for reporting only (D-011) and does NOT yet gate selection on it -- the `INTERVAL_TOO_UNCERTAIN` suppression code and the dispersion-based `NET` floor from §6 are both deferred to `ranker.py` in the real build, per this harness's own code comments. **This is disclosed as a known gap in this pipeline implementation, not a silent pass** -- the real build's ranker.py must add this gate before regularity_index adaptivity can be claimed to hold.

**SEASONAL_BRIDAL selects with confidence at V5** rather than abstaining -- per §9, this means the gap model is being applied to a clientele with no natural cadence at all. **An explicit acyclic-clientele detector is needed before this finder ships for event-driven salons** (bridal, occasion-only). This is a genuine defect in the L0-L5 design as specified, not a harness bug -- reproduced deterministically with seed=42.

**Overall recommendation: REVISE.** The cold-start ladder (P7) and the read-only/sanitisation proof (P1) both pass cleanly, which is real evidence the mechanical safety rails work. But the statistical core (P6 bake-off) does not earn its complexity against the one-line heuristic, and the contamination test (P8) finds a real failure mode at the platform's current scale. Recommend: (a) ship the arbiter substrate and the four fact-triggered finders (birthday, final_callback, churned, festival) as planned -- none of them depend on this result; (b) do not promote pipeline.py into app/opportunities/finders/regular_due/ (track R1) until L3/L4 are revised and re-tested, or a conscious decision is made to ship B2's heuristic instead; (c) if regular_due ships at all before re-test, restrict it to same-salon_type platform borrowing and add the acyclic-clientele abstention gate first.