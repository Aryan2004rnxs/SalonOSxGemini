"""Re-export of the plan validator — see app/services/semantic/plan.py's
module docstring for why the real implementation lives there and not here.

`agents/` may import `services/` (doc 10 §2's dependency rule: agents/ ->
tools/ -> services/ -> data/ -> db/, and `tools/analyst_tool.py` needs this
same validator, which is only reachable if it lives at or below `services/`).
This module exists so the file path doc 10's target layout names
(`agents/analyst/plan.py`) is real and points at the actual contract.
"""
from __future__ import annotations

from ...services.semantic.plan import Plan, PlanError, ServiceGroup, validate_plan

__all__ = ["Plan", "PlanError", "ServiceGroup", "validate_plan"]
