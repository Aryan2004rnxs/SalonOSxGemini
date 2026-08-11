"""The analyst's OWN tools — plan_calculation, query_data, compute_rules_tool,
run_compute_operation. Attached to the analyst LlmAgent's `tools=[...]`
(agents/analyst/agent.py), NOT to the master's.

Reference: docs/architecture/07-analyst-agent.md §2-§4; 10-file-layout.md §1
("analyst_tool.py NOT an AgentTool -- see below... analyst_tool.py /
opportunities_tool.py therefore hold the OWNER gate and the envelope, not a
wrapper").

This is that envelope: every function below returns the doc 09 §1 tool
shape ({"ok": True, ...} / {"ok": False, "error": {...}}) and never raises
into the model (I7). There is no OWNER-only gate here — unlike
opportunities_tool.py, doc 05 §2's routing diagram does NOT mark the analyst
`[OWNER ONLY]`; any authenticated caller may ask a derived question, and
`query_data`'s own RLS-scoped read is the real boundary (same posture as the
existing fast-path tools).

Per doc 10 §2/§3's dependency rule, `tools/` may import `services/`, `data/`,
`opportunities/`, ADK — but never `db/` directly. The one place these tools
touch the gateway is through `services/semantic/analyst_query.run_query_data`,
which is where the actual `TenantContext` + `db.gateway.session` call lives.
"""
from __future__ import annotations

import logging
from datetime import date
from typing import Literal

from google.adk.tools import ToolContext

from ..db.errors import ErrorCode, GatewayError
from ..services.compute.aggregate import run_operation
from ..services.compute.commission_calc import ComputeError as CommissionComputeError
from ..services.compute.commission_calc import compute_rules
from ..services.compute.money import ComputeError
from ..services.narration.cards import (
    CardBuildError,
    ComparisonPeriod,
    DerivationGroup,
    DerivationStep,
    build_comparison_card,
    build_derivation_card,
)
from ..services.narration.fallback import render_fallback
from ..services.narration.linter import lint_narration
from ..services.semantic.analyst_query import run_query_data
from ..services.semantic.plan import PlanError, validate_plan
from ..services.semantic.query_spec import Period, QuerySpec, SpecError
from ..supa import (
    USER_BRANCH_STATE_KEY,
    USER_ID_STATE_KEY,
    USER_ORG_STATE_KEY,
    USER_ROLE_STATE_KEY,
)

logger = logging.getLogger("hivance.orchestrator.tools.analyst")

# doc 07 §7: "cap query_data at 3 calls per question". Counted via transient
# state; a single_turn sub-agent runs inline in the SAME turn's state as the
# rest of the request, so this key is scoped per-turn like every other
# temp: key (doc 03 §1).
_MAX_QUERY_CALLS = 3
_QUERY_COUNT_STATE_KEY = "temp:analyst_query_count"

# Every compute_*/query_data result this turn, so the narration linter
# (services/narration/linter.py, wired in agents/analyst/agent.py's
# after_tool_callback) has ground truth to check the model's prose against.
COMPUTED_PAYLOADS_STATE_KEY = "temp:analyst_computed_payloads"


def _missing_identity_error() -> dict:
    return {
        "ok": False,
        "error": {
            "code": ErrorCode.NOT_AUTHENTICATED.value,
            "message": "Could not verify your identity for this query.",
            "hint": "Please sign out and in again.",
        },
    }


def plan_calculation(
    entities: dict[str, str],
    period_from: str,
    period_to: str,
    period_label: str,
    service_groups: list[dict],
    rules: list[dict],
    assumptions: list[str],
    confirm_in_answer: list[str],
    tool_context: ToolContext,
) -> dict:
    """ALWAYS call this FIRST, before query_data or any compute tool. Declare
    your interpretation of the question as a structured plan: which entities
    you resolved (e.g. a staff name), the period, any service groups you
    need to define (which catalog item names count as e.g. "facial"), the
    arithmetic rules to run, and what you must confirm to the owner.

    This does not run anything — it only validates your plan and rejects it
    if it references a rule kind or a group nothing downstream implements,
    BEFORE you spend a query_data/compute call on a plan that can't work.

    Args:
        entities: Flat map of resolved entities, e.g. {"staff_name": "Rahul"}.
            Empty {} if the question names no specific entity.
        period_from: ISO date (YYYY-MM-DD) the question's period starts.
        period_to: ISO date (YYYY-MM-DD) the question's period ends (inclusive).
        period_label: Owner-facing label, e.g. "2-15 August 2026".
        service_groups: [{"label": "haircut", "match": ["Haircut", "Beard Trim"]}, ...].
            Empty [] if the question involves no service-group arithmetic.
        rules: doc 07 §2 rule objects (flat_base/per_item/percent_of_value).
            Empty [] for a pure lookup/comparison question with nothing to
            run through compute_rules_tool.
        assumptions: Plain-language assumptions you're making, e.g.
            ["rate_card_prices", "completed_invoices_only"].
        confirm_in_answer: What you must state to the owner, e.g.
            ["service_group_membership", "price_basis"].
    """
    try:
        plan = validate_plan(
            entities=entities,
            period_from=period_from,
            period_to=period_to,
            period_label=period_label,
            service_groups=service_groups,
            rules=rules,
            assumptions=assumptions,
            confirm_in_answer=confirm_in_answer,
        )
    except PlanError as exc:
        return {
            "ok": False,
            "error": {
                "code": ErrorCode.INVALID_INPUT.value,
                "message": str(exc),
                "hint": "Adjust the plan and call plan_calculation again.",
            },
        }

    return {
        "ok": True,
        "plan": {
            "entities": plan.entities,
            "period": {
                "from": plan.period.from_date.isoformat(),
                "to": plan.period.to_date.isoformat(),
                "label": plan.period.label,
            },
            "service_groups": [{"label": g.label, "match": list(g.match)} for g in plan.service_groups],
            "rules": list(plan.rules),
            "assumptions": list(plan.assumptions),
            "confirm_in_answer": list(plan.confirm_in_answer),
        },
    }


async def query_data(
    entity: Literal["invoices", "line_items", "customers", "appointments", "catalog_items"],
    metrics: list[Literal["count", "revenue", "avg_ticket", "distinct_customers", "quantity"]],
    period_from: str,
    period_to: str,
    period_label: str,
    group_by: list[Literal["service", "staff", "day", "week", "month", "category", "payment_method"]],
    filters: dict[str, str],
    tool_context: ToolContext,
) -> dict:
    """Fetch data through the typed semantic layer. NEVER write SQL yourself —
    you choose entity/metrics/filters/group_by/period and the compiler builds
    a parameterised query, applying the COMPLETED-invoice filter for you on
    every revenue metric.

    Args:
        entity: What to query.
        metrics: Which aggregates to compute (must be valid for `entity`).
        period_from: ISO date (YYYY-MM-DD), inclusive.
        period_to: ISO date (YYYY-MM-DD), inclusive.
        period_label: Owner-facing label for this period, e.g. "2-15 August 2026".
        group_by: Dimensions to break the result down by. Empty list = one total row.
        filters: Only keys from the entity's allowlist are accepted (e.g.
            invoices: branch_id/customer_id/payment_method; line_items:
            staff_user_id/catalog_item_id/service_name_contains/branch_id).
            An unknown key is rejected — never silently ignored.
    """
    calls_so_far = int(tool_context.state.get(_QUERY_COUNT_STATE_KEY, 0) or 0)
    if calls_so_far >= _MAX_QUERY_CALLS:
        return {
            "ok": False,
            "error": {
                "code": ErrorCode.INVALID_INPUT.value,
                "message": f"query_data call limit ({_MAX_QUERY_CALLS}) reached for this question.",
                "hint": "Narrow the question or answer with what you already have.",
            },
        }
    tool_context.state[_QUERY_COUNT_STATE_KEY] = calls_so_far + 1

    try:
        resolved_period = Period(
            from_date=date.fromisoformat(period_from),
            to_date=date.fromisoformat(period_to),
            label=period_label or f"{period_from} – {period_to}",
        )
        spec = QuerySpec(entity=entity, metrics=metrics, period=resolved_period, group_by=group_by, filters=filters)
    except (SpecError, ValueError) as exc:
        return {"ok": False, "error": {"code": ErrorCode.INVALID_INPUT.value, "message": str(exc), "hint": None}}

    org_id = tool_context.state.get(USER_ORG_STATE_KEY)
    user_id = tool_context.state.get(USER_ID_STATE_KEY)
    if not org_id or not user_id:
        return _missing_identity_error()
    role = tool_context.state.get(USER_ROLE_STATE_KEY)
    branch_id = tool_context.state.get(USER_BRANCH_STATE_KEY)

    try:
        result = await run_query_data(
            org_id=str(org_id),
            user_id=str(user_id),
            role=str(role) if role else None,
            branch_id=str(branch_id) if branch_id else None,
            request_id=str(tool_context.state.get("temp:request_id") or "analyst"),
            spec=spec,
        )
    except GatewayError as exc:
        return {"ok": False, "error": {"code": exc.code.value, "message": exc.message, "hint": exc.hint}}

    response = {
        "ok": True,
        "rows": result.rows,
        "truncated": result.truncated,
        "total_matching": result.total_matching,
        "row_count": len(result.rows),
    }
    _track_computed_payload(tool_context, response)
    return response


def compute_rules_tool(rows: list[dict], rules: list[dict], tool_context: ToolContext) -> dict:
    """Run a list of arithmetic rules over rows query_data returned. NEVER
    add/multiply/estimate a number yourself — every figure in your answer
    must come from this tool's output (or a bare aggregate already present
    in a query_data row).

    Args:
        rows: The row dicts to run rules against (each optionally tagged
            with a "group" key you assign per your plan's service_groups —
            see the plan you built with plan_calculation).
        rules: doc 07 §2 rule objects, e.g.
            {"kind": "flat_base", "amount": 2000}
            {"kind": "per_item", "group": "haircut", "amount": 20}
            {"kind": "percent_of_value", "group": "facial", "percent": 50}
    """
    try:
        result = compute_rules(rows, rules)
    except (CommissionComputeError, ComputeError, KeyError) as exc:
        return {
            "ok": False,
            "error": {
                "code": ErrorCode.INVALID_INPUT.value,
                "message": str(exc),
                "hint": "Use only flat_base / per_item / percent_of_value rule kinds.",
            },
        }

    response = {
        "ok": True,
        "total": str(result.total) if result.total is not None else None,
        "steps": [
            {
                "kind": step.kind,
                "label": step.label,
                "value": str(step.result.value) if step.result.value is not None else None,
                "formula": step.result.formula,
                "inputs": {k: str(v) for k, v in step.result.inputs.items()},
                "matched_row_count": len(step.matched_row_indices),
            }
            for step in result.steps
        ],
    }
    _track_computed_payload(tool_context, response)
    return response


def run_compute_operation(kind: str, args: dict, tool_context: ToolContext) -> dict:
    """Run ONE named operation from the closed compute set: sum, count, avg,
    delta, ratio, flat, per_item_rate, percent_of_value. Use this for a
    single ad-hoc figure (e.g. "delta" between two periods you already
    queried) rather than a whole rule list — use compute_rules_tool for a
    multi-rule salary/commission plan.

    Args:
        kind: One of sum, count, avg, per_item_rate, percent_of_value, flat,
            delta, ratio.
        args: Positional-as-keyword arguments for that operation, e.g. for
            "delta": {"a": 12000, "b": 15000}.
    """
    try:
        result = run_operation(kind, **args)
    except (ComputeError, TypeError) as exc:
        return {
            "ok": False,
            "error": {
                "code": ErrorCode.INVALID_INPUT.value,
                "message": str(exc),
                "hint": "Supported: sum, count, avg, per_item_rate, percent_of_value, flat, delta, ratio.",
            },
        }
    response = {
        "ok": True,
        "value": str(result.value) if result.value is not None else None,
        "formula": result.formula,
        "inputs": {k: str(v) for k, v in result.inputs.items()},
    }
    _track_computed_payload(tool_context, response)
    return response


def render_derivation_card(
    answer_label: str,
    answer_value: str,
    steps: list[dict],
    assumptions: list[str],
    groups: list[dict],
    disclaimer: str,
    tool_context: ToolContext,
) -> dict:
    """Package an already-computed derivation into the card the owner sees
    (doc 09 §3 `derivation`). Call this LAST, after compute_rules_tool or
    run_compute_operation — every value you pass here must be a value one of
    those tools already returned to you. This function does NOT compute
    anything; it only assembles what you give it (invariant I1/I6).

    Args:
        answer_label: e.g. "Estimated payout".
        answer_value: The headline figure, as a string (from a compute_*
            result's "value" or "total" field) — e.g. "5480".
        steps: [{"label": ..., "formula": ..., "value": ...}, ...] — each
            copied verbatim from a compute_rules_tool step or a
            run_compute_operation result. Never invent a step.
        assumptions: Plain-language assumptions, e.g. ["Rate-card prices",
            "Completed bills only", "2-15 August 2026"].
        groups: [{"label": ..., "included": [...], "excluded": [...]}, ...]
            — REQUIRED to state what you excluded from each service group,
            per your plan_calculation call. Empty list if the question
            involved no service groups.
        disclaimer: e.g. "Estimate for planning, not a payroll document."
            for a salary/commission question; empty string otherwise.
    """
    try:
        card = build_derivation_card(
            answer_label=answer_label,
            answer_value=answer_value,
            steps=[DerivationStep(label=s["label"], formula=s["formula"], value=s["value"]) for s in steps],
            assumptions=assumptions,
            groups=[DerivationGroup(label=g["label"], included=tuple(g.get("included", [])), excluded=tuple(g.get("excluded", []))) for g in groups],
            disclaimer=disclaimer,
        )
    except (CardBuildError, KeyError) as exc:
        return {
            "ok": False,
            "error": {
                "code": ErrorCode.INVALID_INPUT.value,
                "message": str(exc),
                "hint": "Each step needs label/formula/value; call a compute tool first.",
            },
        }
    return {"ok": True, "summary": f"{answer_label}: {answer_value}", "ui_card": card}


def render_comparison_card(
    metric_label: str,
    period_a_label: str,
    period_a_value: str,
    period_b_label: str,
    period_b_value: str,
    delta_value: str,
    percent_change: str,
    tool_context: ToolContext,
) -> dict:
    """Package an already-computed period comparison into the card the
    owner sees (doc 09 §3 `comparison`). Call this LAST, after
    run_compute_operation(kind="delta", ...) — `delta_value` and
    `percent_change` must be that call's own output, never recomputed here.

    Args:
        metric_label: e.g. "Revenue".
        period_a_label / period_a_value: the earlier period, e.g. "July 2026" / "120000".
        period_b_label / period_b_value: the later period, e.g. "August 2026" / "150000".
        delta_value: run_compute_operation("delta", ...)'s "value" field.
        percent_change: run_compute_operation("delta", ...)'s
            inputs.percent_change field, as a string, or the literal string
            "" if that was null (an undefined change from a zero base) —
            never a number you computed yourself.
    """
    card = build_comparison_card(
        metric_label=metric_label,
        period_a=ComparisonPeriod(label=period_a_label, value=period_a_value),
        period_b=ComparisonPeriod(label=period_b_label, value=period_b_value),
        delta_value=delta_value,
        percent_change=percent_change or None,
    )
    return {"ok": True, "summary": f"{metric_label}: {period_a_label} vs {period_b_label}", "ui_card": card}


def _track_computed_payload(tool_context: ToolContext, payload: dict) -> None:
    """Every successful compute/query result becomes part of this turn's
    ground truth for the narration linter (services/narration/linter.py).
    Tracked at the point of return, not via after_tool_callback, so the
    ledger holds exactly what this function handed back — no risk of the
    callback re-deriving or mis-copying it.
    """
    payloads = tool_context.state.get(COMPUTED_PAYLOADS_STATE_KEY) or []
    payloads.append(payload)
    tool_context.state[COMPUTED_PAYLOADS_STATE_KEY] = payloads


def after_model_lint_callback(callback_context, llm_response):
    """The narration linter (A4), wired as the analyst LlmAgent's own
    `after_model_callback` (agents/analyst/agent.py). Reject any digit in
    the model's prose that is not present in this turn's tracked computed
    payloads, and substitute the deterministic fallback rather than let a
    hallucinated number reach the owner (doc 07 §5, invariant I1).

    Lives here rather than in agents/analyst/agent.py because it imports
    `services/narration/*` — per doc 10 §3, `agents/` may import `tools/`
    but not `services/` directly; `tools/` is the layer allowed to reach
    both. `agent.py` only imports this callback by name and hands it to
    the LlmAgent constructor, never touching `services/` itself.

    A function-call-only model response (no text parts — the analyst
    mid-plan, about to call another tool) is a no-op here: there is no
    prose yet to check.
    """
    if not llm_response.content or not llm_response.content.parts:
        return None
    text = "".join(p.text for p in llm_response.content.parts if getattr(p, "text", None))
    if not text:
        return None

    computed_payloads = callback_context.state.get(COMPUTED_PAYLOADS_STATE_KEY) or []
    verdict = lint_narration(text, computed_payloads)
    if verdict.ok:
        return None

    logger.warning("Narration linter rejected analyst output: %s", verdict.reason)
    from google.genai import types as genai_types

    fallback_text = render_fallback(computed_payloads)
    return type(llm_response)(
        content=genai_types.Content(role="model", parts=[genai_types.Part(text=fallback_text)])
    )
