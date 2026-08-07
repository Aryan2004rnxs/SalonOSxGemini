"""G3 — does ADK's AgentTool propagate `temp:` state into a sub-agent?

Reference: docs/architecture/IMPLEMENTATION_PLAN.md §2 G3, docs/architecture/03-state-management.md

WHY THIS SPIKE EXISTS
---------------------
Doc 03 puts tenant identity (org_id, branch_id, role, request_id) in ADK session state
under the `temp:` prefix, seeded once by the master agent's `before_agent_callback`.
Specialist sub-agents (analyst, opportunity finder) are attached as tools and are
expected to read that identity from `tool_context.state`.

If `temp:` state does NOT cross the AgentTool boundary, the identity a specialist reads
is empty -- and the fallback is a ContextVar set at the ADK boundary instead. That is a
different mechanism, so the answer decides F1's shape. Hence: gate.

WHAT IT PROVES
--------------
1. `temp:` keys seeded by the parent reach the sub-agent's tool.
2. Non-`temp:` keys reach it too (only `_adk`-prefixed keys are filtered).
3. State the sub-agent writes flows BACK to the parent's state.
4. Whether the sub-session is shared or a by-value copy (the mutation-visibility question).
5. The same four answers for `mode='single_turn'` sub-agents, which ADK 2.6.2's
   AgentTool docstring says to prefer over AgentTool.

HOW IT AVOIDS A MODEL CALL
--------------------------
`_StubLlm` is a real `BaseLlm` subclass that returns a scripted function call on its
first turn and scripted text on its second. So the flow under test is ADK's genuine
LlmFlow -> function-call dispatch -> AgentTool.run_async path, with Vertex removed.
A spike that mocked AgentTool itself would prove nothing.

Run:  python gemini-orchestrator/tests/spikes/g3_agent_tool_state.py
Exit: 0 = PASS (state propagates), 1 = FAIL (use the ContextVar fallback)
"""

from __future__ import annotations

import asyncio
import sys
from typing import AsyncGenerator

from google.adk.agents.llm_agent import LlmAgent
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.adk.sessions.in_memory_session_service import InMemorySessionService
from google.adk.tools.agent_tool import AgentTool
from google.genai import types

# What the master's before_agent_callback seeds, per doc 03 T1 (turn-scoped tier).
#
# IMPORTANT: these MUST be seeded from the callback, not from
# create_session(state=...). `_session_util.extract_state_delta` (:54) silently
# DROPS every `temp:` key at session creation -- temp state is turn-scoped by
# construction and has no persisted home. An earlier version of this spike seeded
# via create_session and produced a false FAIL. Doc 03 already specifies the
# callback as the seeding point; the spike now matches it.
TURN_STATE = {
    "temp:org_id": "11111111-1111-1111-1111-111111111111",
    "temp:branch_id": "22222222-2222-2222-2222-222222222222",
    "temp:role": "OWNER",
    "temp:request_id": "req-g3",
}

# Seeded at session creation instead: these tiers do persist.
SESSION_STATE = {
    "user:display_name": "Shantanu",  # T3 durable-user tier -- should also cross
    "_adk_internal_marker": "should-be-filtered",
}

SEEDED_STATE = {**TURN_STATE, **SESSION_STATE}

# Filled in by the sub-agent's tool when it runs. A module global rather than a
# return value because we need to see it even if the tool result is discarded.
OBSERVED: dict[str, object] = {}


class _StubLlm(BaseLlm):
    """Scripted model. Calls each tool in `script` in turn, then answers. No network."""

    calls: int = 0
    script: list = []

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        idx = self.calls
        self.calls += 1
        if idx < len(self.script):
            name, args = self.script[idx]
            yield LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                id=f"fc-{idx}", name=name, args=dict(args)
                            )
                        )
                    ],
                )
            )
        else:
            yield LlmResponse(
                content=types.Content(
                    role="model", parts=[types.Part(text="done")]
                )
            )


def read_identity(tool_context) -> str:
    """The tool a specialist would actually contain: read identity from state."""
    state = tool_context.state
    OBSERVED["temp:org_id"] = state.get("temp:org_id")
    OBSERVED["temp:branch_id"] = state.get("temp:branch_id")
    OBSERVED["temp:role"] = state.get("temp:role")
    OBSERVED["user:display_name"] = state.get("user:display_name")
    OBSERVED["_adk_internal_marker"] = state.get("_adk_internal_marker")
    OBSERVED["all_keys"] = sorted(state.to_dict().keys())
    # Write back, to test the return path (doc 03: specialists surface handles).
    state["temp:child_wrote"] = "from-sub-agent"
    return "read-ok"


def observe_parent_state(tool_context) -> str:
    """A tool on the MASTER, called AFTER the specialist.

    This is what actually matters for the return path: can the master see, later in
    the SAME turn, what the specialist wrote? Checking the persisted session is the
    wrong probe -- `temp:` is trimmed before persistence by design
    (base_session_service.py:186-201), so a durable-store check can only ever fail.
    """
    OBSERVED["parent_saw_child_write"] = tool_context.state.get("temp:child_wrote")
    OBSERVED["parent_keys_after"] = sorted(tool_context.state.to_dict().keys())
    return "observed"


def _seed_turn_state(callback_context) -> None:
    """Exactly what doc 03 specifies the master's before_agent_callback does."""
    for key, value in TURN_STATE.items():
        callback_context.state[key] = value


def _build(mode: str | None):
    """Master + specialist. mode=None -> AgentTool; 'single_turn' -> sub_agents."""
    specialist_llm = _StubLlm(model="stub-specialist")
    specialist_llm.script = [("read_identity", {})]

    specialist = LlmAgent(
        name="specialist",
        model=specialist_llm,
        description="Reads tenant identity from state.",
        instruction="Call read_identity.",
        tools=[read_identity],
        mode=mode,
    )

    master_llm = _StubLlm(model="stub-master")
    # Delegate first, then observe -- so the second call sees any state the
    # specialist forwarded back into the parent's own context.
    master_llm.script = [
        ("specialist", {"request": "read the identity"}),
        ("observe_parent_state", {}),
    ]

    kwargs = {"tools": [observe_parent_state]}
    if mode == "single_turn":
        kwargs["sub_agents"] = [specialist]
    else:
        kwargs["tools"] = [AgentTool(agent=specialist), observe_parent_state]

    master = LlmAgent(
        name="master",
        model=master_llm,
        description="Master agent.",
        instruction="Delegate to specialist.",
        before_agent_callback=_seed_turn_state,
        **kwargs,
    )
    return master


async def _run(mode: str | None) -> dict:
    OBSERVED.clear()
    master = _build(mode)
    session_service = InMemorySessionService()
    runner = Runner(
        app_name="g3",
        agent=master,
        session_service=session_service,
    )
    session = await session_service.create_session(
        app_name="g3", user_id="owner-1", state=dict(SESSION_STATE)
    )
    async for _ in runner.run_async(
        user_id=session.user_id,
        session_id=session.id,
        new_message=types.Content(
            role="user", parts=[types.Part(text="who am I")]
        ),
    ):
        pass
    await runner.close()

    parent = await session_service.get_session(
        app_name="g3", user_id="owner-1", session_id=session.id
    )
    return {
        "observed": dict(OBSERVED),
        "parent_state_after": dict(parent.state) if parent else {},
    }


def _report(label: str, result: dict) -> bool:
    obs = result["observed"]
    parent_after = result["parent_state_after"]

    print(f"\n{'=' * 72}\n{label}\n{'=' * 72}")
    if not obs:
        print("  FAIL: the sub-agent's tool never ran. Nothing to conclude.")
        return False

    checks = [
        (
            "temp:org_id reaches the sub-agent",
            obs.get("temp:org_id") == SEEDED_STATE["temp:org_id"],
            obs.get("temp:org_id"),
        ),
        (
            "temp:branch_id reaches the sub-agent",
            obs.get("temp:branch_id") == SEEDED_STATE["temp:branch_id"],
            obs.get("temp:branch_id"),
        ),
        (
            "temp:role reaches the sub-agent",
            obs.get("temp:role") == SEEDED_STATE["temp:role"],
            obs.get("temp:role"),
        ),
        (
            "non-temp (user:) state reaches the sub-agent",
            obs.get("user:display_name") == SEEDED_STATE["user:display_name"],
            obs.get("user:display_name"),
        ),
        (
            "sub-agent's write is visible to the parent later in the same turn",
            obs.get("parent_saw_child_write") == "from-sub-agent",
            obs.get("parent_saw_child_write"),
        ),
    ]

    # Not part of the pass/fail verdict -- recorded because it explains the
    # mechanism, and because the difference between the two mechanisms matters.
    notes = [
        (
            "_adk-prefixed key filtered from the sub-agent",
            obs.get("_adk_internal_marker") is None,
            obs.get("_adk_internal_marker"),
        ),
        (
            "temp: NOT persisted to the session store (expected -- by design)",
            parent_after.get("temp:child_wrote") is None,
            parent_after.get("temp:child_wrote"),
        ),
    ]

    ok = True
    for name, passed, actual in checks:
        print(f"  [{'PASS' if passed else 'FAIL'}] {name}   (actual: {actual!r})")
        ok = ok and passed
    for name, passed, actual in notes:
        print(f"  [{'note' if passed else 'DIFF'}] {name}   (actual: {actual!r})")

    print(f"\n  keys visible inside the sub-agent: {obs.get('all_keys')}")
    print(f"  keys visible to the parent after:   {obs.get('parent_keys_after')}")
    return ok


async def main() -> int:
    import importlib.metadata as md

    version = md.version("google-adk")
    print(f"google-adk version under test: {version}")
    print(
        "NOTE: requirements.txt floors at >=2.4.0,<3. This result is "
        "version-specific; pin it if it is load-bearing."
    )

    agent_tool_ok = _report(
        "MECHANISM 1 — AgentTool (what doc 03 currently assumes)",
        await _run(None),
    )
    single_turn_ok = _report(
        "MECHANISM 2 — mode='single_turn' sub-agent (what ADK 2.6.2 recommends)",
        await _run("single_turn"),
    )

    print(f"\n{'=' * 72}\nVERDICT\n{'=' * 72}")
    print(f"  AgentTool:             {'PASS' if agent_tool_ok else 'FAIL'}")
    print(f"  single_turn sub-agent: {'PASS' if single_turn_ok else 'FAIL'}")

    if agent_tool_ok and single_turn_ok:
        print(
            "\n  G3 PASSES on both mechanisms. Either may be used; prefer\n"
            "  mode='single_turn' per the ADK 2.6.2 docstring."
        )
        return 0

    if single_turn_ok and not agent_tool_ok:
        print(
            "\n  G3 PASSES -- but ONLY via mode='single_turn' sub-agents.\n"
            "  AgentTool does NOT propagate `temp:` state. Doc 03's design holds;\n"
            "  the ATTACHMENT MECHANISM must be single_turn, not AgentTool.\n"
            "\n  ROOT CAUSE (two layers, each correct alone):\n"
            "    1. agent_tool.py:279-283 copies parent state, filtering only\n"
            "       `_adk`-prefixed keys -- so `temp:` keys ARE in the copy.\n"
            "    2. agent_tool.py:284-288 passes that copy to create_session(),\n"
            "       and _session_util.extract_state_delta (:54) DROPS every\n"
            "       `temp:` key, because temp state has no persisted home.\n"
            "    AgentTool builds a fresh InMemorySessionService per call, so the\n"
            "    sub-agent gets a NEW session -- and `temp:` cannot survive session\n"
            "    creation. Reading only step 1 suggests it works. It does not.\n"
            "\n  Why single_turn works: _SingleTurnAgentTool.run_async (:369-400)\n"
            "  calls tool_context.run_node(...), which runs the sub-agent INLINE in\n"
            "  the parent's own session. No session is created, so nothing is\n"
            "  stripped -- and writes flow back for free (proven above).\n"
            "\n  CONSEQUENCES for the plan:\n"
            "    - 10-file-layout.md lists tools/analyst_tool.py and\n"
            "      tools/opportunities_tool.py as 'AgentTool wrapper'. Both must\n"
            "      instead attach via sub_agents=[...] with mode='single_turn'.\n"
            "    - tests/test_architecture.py (F2) should assert that no specialist\n"
            "      is wrapped in a bare AgentTool -- this failure is SILENT\n"
            "      (identity reads as None, not an error), so only a test catches it.\n"
            "    - single_turn does NOT filter `_adk`-prefixed keys (see DIFF above).\n"
            "      Harmless for us: we never write `_adk` keys. Do not start.\n"
        )
        return 0

    print(
        "\n  G3 FAILS on both mechanisms. Use the ContextVar fallback in doc 03,\n"
        "  and update 03-state-management.md before writing F1."
    )
    return 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
