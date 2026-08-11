"""Builders for the analyst's two card kinds — doc 09 §3's exact wire shape.

Reference: docs/architecture/09-data-contracts.md §3 ("derivation" and
"comparison"); 03-state-management.md §5 (the UI-payload bypass, D-042).

Structured payloads reach the UI through a side channel; the model never
assembles these shapes itself (I6). Every function here is PACKAGING, not
arithmetic — every number it places into the card is a value the caller
already computed via `services/compute/*` and is handing in as a plain
str/Decimal. Building a card is not a compute operation and must never
become one: if a caller needs a delta or a percentage it does not have yet,
that belongs in `aggregate.delta`/`aggregate.ratio`, called BEFORE reaching
here, never inlined into an f-string in this module.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Optional


class CardBuildError(Exception):
    """A card builder was asked to build something doc 09 §3 requires and
    the caller didn't supply — e.g. a service group with no `excluded` list.
    Raised rather than silently omitting the field, because doc 09 §3 is
    explicit that `groups[].excluded` is "required, not optional" — it is
    where owner disagreement about group membership usually surfaces."""


@dataclass(frozen=True)
class DerivationStep:
    label: str
    formula: str
    value: Any  # already a str/int/Decimal from a ComputeResult; never computed here


@dataclass(frozen=True)
class DerivationGroup:
    label: str
    included: tuple[str, ...]
    excluded: tuple[str, ...]  # doc 09 §3: required, not optional


def build_derivation_card(
    *,
    answer_label: str,
    answer_value: Any,
    currency: str = "INR",
    steps: list[DerivationStep],
    assumptions: list[str],
    groups: Optional[list[DerivationGroup]] = None,
    disclaimer: str = "",
) -> dict:
    """doc 09 §3's exact `derivation` shape.

    `steps`/`groups` accept the small dataclasses above rather than bare
    dicts so a caller building one incorrectly (e.g. forgetting `excluded`)
    gets a constructor error immediately, not a card that silently renders
    with a missing field three layers away in the frontend.
    """
    if not steps:
        raise CardBuildError("build_derivation_card requires at least one step")

    return {
        "kind": "derivation",
        "answer": {"label": answer_label, "value": answer_value, "currency": currency},
        "steps": [{"label": s.label, "formula": s.formula, "value": s.value} for s in steps],
        "assumptions": list(assumptions),
        "groups": [
            {"label": g.label, "included": list(g.included), "excluded": list(g.excluded)}
            for g in (groups or [])
        ],
        "disclaimer": disclaimer,
    }


@dataclass(frozen=True)
class ComparisonPeriod:
    label: str
    value: Any


def build_comparison_card(
    *,
    metric_label: str,
    period_a: ComparisonPeriod,
    period_b: ComparisonPeriod,
    delta_value: Any,
    percent_change: Optional[Any],
    currency: str = "INR",
) -> dict:
    """doc 09 §3's `comparison` shape: "two periods, deltas."

    `delta_value`/`percent_change` are the ALREADY-COMPUTED outputs of
    `services/compute/aggregate.delta` — this function places them into the
    card, it does not subtract or divide anything itself. `percent_change`
    is `None` exactly when `delta()`'s own NULLIF guard returned `None` (a
    zero-valued base period) — the card must show that as "undefined", not
    coerce it to a fabricated 0%.
    """
    return {
        "kind": "comparison",
        "metric_label": metric_label,
        "periods": [
            {"label": period_a.label, "value": period_a.value},
            {"label": period_b.label, "value": period_b.value},
        ],
        "delta": {"value": delta_value, "percent_change": percent_change},
        "currency": currency,
    }
