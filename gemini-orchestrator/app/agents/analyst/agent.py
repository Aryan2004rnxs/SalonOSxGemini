"""The analyst — LlmAgent assembly ONLY.

Reference: docs/architecture/05-master-agent.md §2; 10-file-layout.md §1, §3.

`mode='single_turn'`, attached to the master via `sub_agents=[...]`, NEVER
the other tool-wrapping mechanism (G3/D-051 — the failure is silent,
identity reads as None). `tests/test_architecture.py`'s `test_no_agent_tool`
asserts that banned mechanism appears nowhere under `agents/` or `tools/`.

Per doc 10 §3's layer contract, `agents/` may import `tools/` (the
registry) and ADK — it must NOT reach into `data/`/`db/` directly. Every
tool function and the narration-linter callback therefore live in
`app/tools/analyst_tool.py`, which IS allowed to import `services/` and
(through `services/semantic/analyst_query.py`) the gateway. This module only
assembles the LlmAgent; it contains no business logic of its own.
"""
from __future__ import annotations

import os

from google.adk.agents import LlmAgent

from ...tools.analyst_tool import (
    after_model_lint_callback,
    compute_rules_tool,
    plan_calculation,
    query_data,
    render_comparison_card,
    render_derivation_card,
    run_compute_operation,
)
from .prompts import ANALYST_SYSTEM_PROMPT

analyst = LlmAgent(
    name="analyst",
    # ANALYST_MODEL exists so the specialist can be escalated independently of the master —
    # it plans multi-step work and is the one path that would benefit from more reasoning. It
    # deliberately starts LEVEL with the master: test_master_routing.py's fixtures should decide
    # whether escalating pays, rather than a guess from the version number. Note an analyst turn
    # is 5-7 model calls with growing context, so escalating it needs its own ratelimit.py cost
    # estimate, not the flat 12-paise chat figure.
    model=os.environ.get("ANALYST_MODEL", os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite")),
    description=(
        "Answers questions that need a plan: comparisons, hypotheticals, "
        "multi-step arithmetic, and derivations no single lookup tool covers. "
        "Use for 'how does this month compare to last', 'what would my salary "
        "be if...', 'which services lost money after discounts', 'what's my "
        "busiest day'."
    ),
    instruction=ANALYST_SYSTEM_PROMPT,
    tools=[
        plan_calculation,
        query_data,
        compute_rules_tool,
        run_compute_operation,
        render_derivation_card,
        render_comparison_card,
    ],
    mode="single_turn",
    after_model_callback=after_model_lint_callback,
)
