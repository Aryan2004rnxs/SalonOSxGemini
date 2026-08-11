"""The analyst's structured plan — doc 07 §2's `plan_calculation` step.

Reference: docs/architecture/07-analyst-agent.md §2.

`plan_calculation` returns a **structured plan, not prose** — auditable and
testable: "you can assert the plan for a fixture question without running
the LLM, and `compute` can reject a rule kind it doesn't implement rather
than improvising" (07 §2). This module is that assertion surface: a Plan is
validated at construction, so a malformed plan never reaches `query_data` or
`compute`.

WHY THIS LIVES IN `services/semantic/`, NOT `app/agents/analyst/plan.py`
--------------------------------------------------------------------------
doc 10's target layout lists this file at `agents/analyst/plan.py`. It is
implemented here instead, for a layering reason doc 10 §2 itself states:
`tools/` may import `services/`, `data/`, `opportunities/` — but NOT
`agents/`. `tools/analyst_tool.py` (A5) is what actually calls this
validator when the model invokes `plan_calculation` as a tool, so the
validator must live somewhere `tools/` is allowed to reach. Putting it under
`agents/` would force a choice between (a) a forbidden import edge, or (b) a
duplicate validator. `app/agents/analyst/plan.py` re-exports this module
verbatim, so the file path doc 10 names still exists and still says the
right thing when opened.

The rule-kind vocabulary here is EXACTLY doc 07 §2's worked example
(`flat_base` / `per_item` / `percent_of_value`) — the salary/commission
what-if's rule language, matching `services/compute/commission_calc.py`'s
`SUPPORTED_RULE_KINDS` one-for-one. A plan with no `rules` at all is valid —
comparison/lookup questions ("busiest day?", "how does this month compare?")
have nothing to run through `compute_rules`; they resolve entirely from
`query_data`'s own aggregates.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date

from ..compute.commission_calc import SUPPORTED_RULE_KINDS
from .query_spec import Period, SpecError


class PlanError(Exception):
    """A malformed plan. Never caught and silently downgraded — per doc 07
    §2, the point of a structured plan is that it CAN be rejected before
    query_data or compute ever run, rather than failing arithmetic silently
    partway through."""


@dataclass(frozen=True)
class ServiceGroup:
    """One semantic bucket the plan declares, e.g. label="facial" matching
    the catalog item names ["Clean-up", "Fruit Facial", "Gold Facial"].

    `match` holds catalog `item_name` strings, not ids — the model reasons
    about services by name, and the narration (07 §5 rule 1) must state
    which names it means, including what it deliberately excluded.
    """

    label: str
    match: tuple[str, ...]


@dataclass(frozen=True)
class Plan:
    """The validated shape of one `plan_calculation` call.

    `entities` is intentionally a flat str->str map (e.g. {"staff_name":
    "Rahul"}) rather than a closed schema — doc 07 gives no fixed entity
    vocabulary, and inventing one here would be an uncited architectural
    decision (00-principles R6). Resolving an entity value (e.g. a staff
    name to a user_id) is `tools/analyst_tool.py`'s job, not this module's.
    """

    entities: dict[str, str]
    period: Period
    service_groups: tuple[ServiceGroup, ...]
    rules: tuple[dict, ...]
    assumptions: tuple[str, ...]
    confirm_in_answer: tuple[str, ...]


def _validate_entities(raw: object) -> dict[str, str]:
    if not isinstance(raw, dict):
        raise PlanError(f"entities must be an object, got {type(raw).__name__}")
    for k, v in raw.items():
        if not isinstance(k, str) or not isinstance(v, str):
            raise PlanError(f"entities must be a flat string->string map; got {k!r}: {v!r}")
    return dict(raw)


def _validate_period(period_from: str, period_to: str, period_label: str) -> Period:
    try:
        from_date = date.fromisoformat(period_from)
        to_date = date.fromisoformat(period_to)
    except (TypeError, ValueError) as exc:
        raise PlanError(f"period_from/period_to must be ISO dates (YYYY-MM-DD): {exc}") from exc
    try:
        return Period(from_date=from_date, to_date=to_date, label=period_label or f"{period_from} – {period_to}")
    except SpecError as exc:
        raise PlanError(str(exc)) from exc


def _validate_service_groups(raw: object) -> tuple[ServiceGroup, ...]:
    if raw is None:
        return ()
    if not isinstance(raw, list):
        raise PlanError(f"service_groups must be a list, got {type(raw).__name__}")
    groups: list[ServiceGroup] = []
    seen_labels: set[str] = set()
    for entry in raw:
        if not isinstance(entry, dict):
            raise PlanError(f"each service_groups entry must be an object, got {entry!r}")
        label = entry.get("label")
        match = entry.get("match")
        if not isinstance(label, str) or not label.strip():
            raise PlanError(f"service_groups entry missing a non-empty 'label': {entry!r}")
        if label in seen_labels:
            raise PlanError(f"duplicate service_groups label {label!r} — group membership must be unambiguous")
        if not isinstance(match, list) or not match or not all(isinstance(m, str) and m.strip() for m in match):
            raise PlanError(f"service_groups[{label!r}].match must be a non-empty list of non-empty strings")
        seen_labels.add(label)
        groups.append(ServiceGroup(label=label, match=tuple(match)))
    return tuple(groups)


_RULE_REQUIRED_FIELDS: dict[str, tuple[str, ...]] = {
    "flat_base": ("amount",),
    "per_item": ("group", "amount"),
    "percent_of_value": ("group", "percent"),
}


def _validate_rules(raw: object, declared_groups: tuple[ServiceGroup, ...]) -> tuple[dict, ...]:
    if raw is None:
        return ()
    if not isinstance(raw, list):
        raise PlanError(f"rules must be a list, got {type(raw).__name__}")

    labels = {g.label for g in declared_groups}
    rules: list[dict] = []
    for entry in raw:
        if not isinstance(entry, dict):
            raise PlanError(f"each rule must be an object, got {entry!r}")
        kind = entry.get("kind")
        if kind not in SUPPORTED_RULE_KINDS:
            raise PlanError(f"unknown rule kind {kind!r}. Supported: {SUPPORTED_RULE_KINDS}")
        for required in _RULE_REQUIRED_FIELDS[kind]:
            if required not in entry:
                raise PlanError(f"rule {kind!r} is missing required field {required!r}: {entry!r}")
        if "group" in entry and entry["group"] not in labels:
            raise PlanError(
                f"rule references group {entry['group']!r}, which is not one of the "
                f"declared service_groups labels {sorted(labels)} — a rule cannot use a "
                "group the plan never defined."
            )
        rules.append(dict(entry))
    return tuple(rules)


def _validate_str_list(raw: object, field_name: str) -> tuple[str, ...]:
    if raw is None:
        return ()
    if not isinstance(raw, list) or not all(isinstance(x, str) for x in raw):
        raise PlanError(f"{field_name} must be a list of strings, got {raw!r}")
    return tuple(raw)


def validate_plan(
    *,
    entities: dict | None,
    period_from: str,
    period_to: str,
    period_label: str = "",
    service_groups: list | None = None,
    rules: list | None = None,
    assumptions: list | None = None,
    confirm_in_answer: list | None = None,
) -> Plan:
    """Validate one `plan_calculation` call's raw arguments into a `Plan`.

    Every failure is a `PlanError` naming exactly what was wrong — never a
    silent default (00-principles R6) and never a downstream KeyError/TypeError
    surfacing three calls later as a confusing crash in `compute`.
    """
    groups = _validate_service_groups(service_groups)
    return Plan(
        entities=_validate_entities(entities or {}),
        period=_validate_period(period_from, period_to, period_label),
        service_groups=groups,
        rules=_validate_rules(rules, groups),
        assumptions=_validate_str_list(assumptions, "assumptions"),
        confirm_in_answer=_validate_str_list(confirm_in_answer, "confirm_in_answer"),
    )
