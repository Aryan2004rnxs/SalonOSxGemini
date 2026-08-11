"""The deterministic fallback renderer — doc 07 §5/§8's backstop.

Reference: docs/architecture/07-analyst-agent.md §5, §8.

"On failure, fall back to a deterministic renderer rather than shipping
unverified prose" (07 §5). This module turns the SAME computed payloads the
linter checked against into plain, templated sentences — no LLM, no
creativity, just a readable listing of what was actually computed. It is
deliberately plainer than what the model would have written; that is the
entire point of a fallback triggering only when the model's own prose failed
a safety check.
"""
from __future__ import annotations

from typing import Any


def _render_query_data_payload(payload: dict) -> list[str]:
    lines = []
    rows = payload.get("rows") or []
    if not rows:
        lines.append("No matching rows were found for that query.")
        return lines
    for row in rows[:20]:  # a fallback is a safety net, not a full table dump
        parts = [f"{k.replace('group_', '')}: {v}" for k, v in row.items()]
        lines.append(" · ".join(parts))
    if payload.get("truncated"):
        total = payload.get("total_matching")
        lines.append(f"(showing first {len(rows)} of {total if total is not None else 'more'} matching rows)")
    return lines


def _render_compute_rules_payload(payload: dict) -> list[str]:
    lines = []
    for step in payload.get("steps") or []:
        lines.append(f"{step.get('label', step.get('kind'))}: {step.get('formula')} = {step.get('value')}")
    total = payload.get("total")
    if total is not None:
        lines.append(f"Total: {total}")
    return lines


def _render_single_operation_payload(payload: dict) -> list[str]:
    if "value" in payload and "formula" in payload:
        return [f"{payload.get('formula')} = {payload.get('value')}"]
    return []


def render_fallback(computed_payloads: list[Any]) -> str:
    """Render every computed payload as plain templated lines.

    Never raises: an empty or malformed payload list renders as an honest
    "nothing was computed" line rather than crashing the turn a second time
    right after the linter already caught a problem once.
    """
    if not computed_payloads:
        return (
            "I couldn't verify my answer against the data I fetched, so I'm not "
            "going to guess. Please try asking again."
        )

    lines: list[str] = []
    for payload in computed_payloads:
        if not isinstance(payload, dict):
            continue
        if "rows" in payload:
            lines.extend(_render_query_data_payload(payload))
        elif "steps" in payload:
            lines.extend(_render_compute_rules_payload(payload))
        elif "value" in payload:
            lines.extend(_render_single_operation_payload(payload))

    if not lines:
        return (
            "I computed something but couldn't safely narrate it — please try "
            "rephrasing the question."
        )

    header = "Here's what I computed (shown plainly because my usual phrasing didn't check out):"
    return header + "\n" + "\n".join(f"- {line}" for line in lines)
