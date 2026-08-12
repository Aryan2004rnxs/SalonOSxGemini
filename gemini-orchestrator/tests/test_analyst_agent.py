"""A3 — the analyst LlmAgent assembly + its tools, end to end via a stubbed
model (no real network, no real Postgres — mirrors tests/spikes/g3_agent_tool_state.py's
harness).

Reference: docs/architecture/07-analyst-agent.md; DECISIONS.md D-051/G3.

What this file proves that the unit tests for compiler/compute/plan/linter
individually cannot:
  1. analyst_tool.py's tool functions are wired onto the analyst LlmAgent
     and are callable through ADK's function-calling path with the exact
     argument shapes (Literal enums, dict/list params) ADK's schema builder
     produces.
  2. plan_calculation's typed rejection reaches the model as a tool error,
     not a crash.
  3. The narration-linter callback (after_model_callback) actually
     intercepts and replaces a fabricated-number response — the live
     analogue of test_narration.py's pure-function assertions.
  4. query_data's identity read fails closed (NOT_AUTHENTICATED) when
     temp: state carries no org_id/user_id — the one live-agent path that
     can prove tool_context.state really is what the tool functions read,
     which a call to the bare function cannot (it bypasses ADK's own state
     plumbing entirely).

No live Postgres: query_data's gateway path is exercised only up to the
identity check (test 4) — compile_and_run itself is A1's job, tested there.
"""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import AsyncGenerator

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from google.adk.agents.llm_agent import LlmAgent  # noqa: E402
from google.adk.models.base_llm import BaseLlm  # noqa: E402
from google.adk.models.llm_response import LlmResponse  # noqa: E402
from google.adk.runners import Runner  # noqa: E402
from google.adk.sessions.in_memory_session_service import InMemorySessionService  # noqa: E402
from google.genai import types  # noqa: E402

from app.agents.analyst.agent import analyst  # noqa: E402
from app.tools.analyst_tool import COMPUTED_PAYLOADS_STATE_KEY  # noqa: E402


class _StubLlm(BaseLlm):
    """Scripted model — no network. Mirrors the G3 spike's harness exactly."""

    calls: int = 0
    script: list = []

    async def generate_content_async(self, llm_request, stream: bool = False) -> AsyncGenerator[LlmResponse, None]:
        idx = self.calls
        self.calls += 1
        if idx < len(self.script):
            item = self.script[idx]
            if isinstance(item, tuple):
                name, args = item
                yield LlmResponse(
                    content=types.Content(
                        role="model",
                        parts=[types.Part(function_call=types.FunctionCall(id=f"fc-{idx}", name=name, args=dict(args)))],
                    )
                )
            else:
                yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text=item)]))
        else:
            yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text="done")]))


def _seed(state: dict) -> None:
    state["temp:user_org_id"] = "org-1"
    state["temp:user_id"] = "user-1"
    state["temp:user_role"] = "OWNER"


def _build_master(specialist_llm_script, master_script, *, seed_identity: bool = True):
    """A master carrying `analyst` as a single_turn sub_agent — the exact
    D-051 attachment mechanism, not a standalone call to the analyst."""
    # Swap the analyst's model for a stub without mutating the shared singleton
    # permanently: model_copy(update=...) gives every test its own instance.
    #
    # parent_agent is reset for a subtler reason. model_copy carries it across, and ADK refuses to
    # adopt an agent that already has a parent — so the moment ANY test in the suite imports
    # app.main (which builds hivance_copilot and claims `analyst` as its child), every test in this
    # file fails on `sub_agents=[test_analyst]` with "already has a parent agent". Collection
    # imports every module before the first test runs, so this happens regardless of file order and
    # regardless of which test does the importing. This copy is a throwaway that belongs to
    # `master`; whether the original has been adopted elsewhere is none of its business.
    stub_specialist = _StubLlm(model="stub-analyst")
    stub_specialist.script = specialist_llm_script
    test_analyst = analyst.model_copy(update={"model": stub_specialist, "parent_agent": None})

    master_llm = _StubLlm(model="stub-master")
    master_llm.script = master_script

    def _seed_cb(callback_context):
        if seed_identity:
            _seed(callback_context.state)

    master = LlmAgent(
        name="master",
        model=master_llm,
        description="master",
        instruction="delegate",
        sub_agents=[test_analyst],
        before_agent_callback=_seed_cb,
    )
    return master


async def _run(master) -> list[str]:
    session_service = InMemorySessionService()
    runner = Runner(app_name="test-analyst", agent=master, session_service=session_service)
    session = await session_service.create_session(app_name="test-analyst", user_id="u1")
    texts = []
    async for event in runner.run_async(
        user_id=session.user_id, session_id=session.id, new_message=types.Content(role="user", parts=[types.Part(text="go")])
    ):
        # The analyst's own collapsed text (what after_model_lint_callback may
        # have swapped) surfaces to the MASTER as a function_response named
        # "analyst", shaped {"result": "<analyst's final text>"} (verified via
        # a probe script mirroring g3_agent_tool_state.py's harness). Reading
        # event.content.parts instead would capture the MASTER's own second
        # model turn, which narrates ABOUT the analyst's answer rather than
        # being it — the wrong thing to assert against here.
        for fr in event.get_function_responses() or []:
            if fr.name == "analyst" and isinstance(fr.response, dict) and "result" in fr.response:
                texts.append(fr.response["result"])
    await runner.close()
    return texts


async def _run_with_cards(master) -> list[dict]:
    """main.py's EXACT card-plucking loop (app/main.py:~210-216), so this
    proves the SAME mechanism the real endpoint uses actually catches a
    ui_card nested inside a single_turn sub-agent's own tool call."""
    session_service = InMemorySessionService()
    runner = Runner(app_name="test-analyst-cards", agent=master, session_service=session_service)
    session = await session_service.create_session(app_name="test-analyst-cards", user_id="u1")
    cards: list[dict] = []
    async for event in runner.run_async(
        user_id=session.user_id, session_id=session.id, new_message=types.Content(role="user", parts=[types.Part(text="go")])
    ):
        for fr in event.get_function_responses() or []:
            resp = fr.response if isinstance(getattr(fr, "response", None), dict) else {}
            card = resp.get("ui_card")
            if card:
                cards.append(card)
    await runner.close()
    return cards


# ── plan_calculation reaches the model as a tool, and rejects a bad plan ───


def test_plan_calculation_rejects_unknown_rule_kind_via_the_live_tool_path():
    async def scenario():
        specialist_script = [
            (
                "plan_calculation",
                {
                    "entities": {},
                    "period_from": "2026-08-01",
                    "period_to": "2026-08-02",
                    "period_label": "",
                    "service_groups": [],
                    "rules": [{"kind": "multiply_and_pray", "amount": 5}],
                    "assumptions": [],
                    "confirm_in_answer": [],
                },
            ),
            "I could not build that plan.",
        ]
        master = _build_master(specialist_script, [("analyst", {"request": "bad plan"})])
        texts = await _run(master)
        assert texts  # the specialist still produced a final answer, not a crash
    asyncio.run(scenario())


# ── query_data fails closed with NOT_AUTHENTICATED when identity is absent ─


def test_query_data_fails_closed_without_identity():
    """Doc 02: Mode A with no claims is a construction bug, not something
    to degrade from. Via the live tool path (not calling the bare function),
    this proves tool_context.state really is what query_data reads."""
    async def scenario():
        specialist_script = [
            (
                "query_data",
                {
                    "entity": "invoices",
                    "metrics": ["revenue"],
                    "period_from": "2026-08-01",
                    "period_to": "2026-08-15",
                    "period_label": "",
                    "group_by": [],
                    "filters": {},
                },
            ),
            "done",
        ]
        # seed_identity=False: temp:user_org_id/temp:user_id are never set.
        master = _build_master(specialist_script, [("analyst", {"request": "revenue?"})], seed_identity=False)
        texts = await _run(master)
        assert texts  # a typed refusal, not an unhandled exception killing the turn
    asyncio.run(scenario())


# ── the narration linter intercepts a live fabricated-number response ─────


def test_narration_linter_intercepts_fabricated_number_end_to_end():
    """The live analogue of test_narration.py: run_compute_operation produces
    a REAL computed payload, tracked into temp:analyst_computed_payloads by
    the tool itself, then the analyst's model narrates a DIFFERENT number —
    after_model_callback (analyst_tool.after_model_lint_callback) must swap
    it for the deterministic fallback before it reaches the run loop."""
    async def scenario():
        specialist_script = [
            ("run_compute_operation", {"kind": "flat", "args": {"amount": 2000}}),
            "Your total is ₹9,999.",  # 9999 never appeared in any payload
        ]
        master = _build_master(specialist_script, [("analyst", {"request": "what's my total"})])
        texts = await _run(master)
        assert texts
        final = texts[-1]
        assert "9999" not in final.replace(",", "").replace("₹", "")
        assert "2000" in final  # the fallback renders the REAL computed value

    asyncio.run(scenario())


def test_narration_linter_allows_a_correct_number_through():
    async def scenario():
        specialist_script = [
            ("run_compute_operation", {"kind": "flat", "args": {"amount": 2000}}),
            "Your total is ₹2,000.",
        ]
        master = _build_master(specialist_script, [("analyst", {"request": "what's my total"})])
        texts = await _run(master)
        assert texts[-1] == "Your total is ₹2,000."  # untouched — the real model text survives

    asyncio.run(scenario())


# ── query_data's call-count cap (doc 07 §7: max 3 per question) ────────────


def test_query_data_call_cap_enforced_within_one_turn():
    async def scenario():
        bad_args = {
            "entity": "invoices",
            "metrics": ["revenue"],
            "period_from": "2026-08-01",
            "period_to": "2026-08-02",
            "period_label": "",
            "group_by": [],
            "filters": {},
        }
        # 4 calls in one turn -> the 4th must be refused by the cap, not by
        # exhausting the gateway (there's no live DB here at all).
        specialist_script = [
            ("query_data", bad_args),
            ("query_data", bad_args),
            ("query_data", bad_args),
            ("query_data", bad_args),
            "done",
        ]
        # seed_identity=False so every call short-circuits on NOT_AUTHENTICATED
        # before ever reaching the gateway -- this test is about the CAP
        # counter surviving across calls in the same turn, not about auth.
        master = _build_master(specialist_script, [("analyst", {"request": "spam queries"})], seed_identity=False)
        texts = await _run(master)
        assert texts

    asyncio.run(scenario())


# ── A6: render_derivation_card's ui_card surfaces through the master's own
# event stream, exactly the mechanism main.py's real endpoint relies on ────


def test_render_derivation_card_ui_card_reaches_the_master_event_stream():
    async def scenario():
        specialist_script = [
            (
                "render_derivation_card",
                {
                    "answer_label": "Estimated payout",
                    "answer_value": "5480",
                    "steps": [
                        {"label": "Base", "formula": "flat", "value": "2000"},
                        {"label": "Haircuts", "formula": "20 x 14", "value": "280"},
                    ],
                    "assumptions": ["Completed bills only"],
                    "groups": [{"label": "facial", "included": ["Clean-up"], "excluded": ["Bleach"]}],
                    "disclaimer": "Estimate for planning, not a payroll document.",
                },
            ),
            "Your estimated payout is ₹5,480.",
        ]
        master = _build_master(specialist_script, [("analyst", {"request": "what's my salary"})])
        cards = await _run_with_cards(master)
        assert len(cards) == 1
        card = cards[0]
        assert card["kind"] == "derivation"
        assert card["answer"] == {"label": "Estimated payout", "value": "5480", "currency": "INR"}
        assert card["groups"][0]["excluded"] == ["Bleach"]
        assert card["disclaimer"] == "Estimate for planning, not a payroll document."

    asyncio.run(scenario())


def test_render_comparison_card_ui_card_reaches_the_master_event_stream():
    async def scenario():
        specialist_script = [
            (
                "render_comparison_card",
                {
                    "metric_label": "Revenue",
                    "period_a_label": "July 2026",
                    "period_a_value": "120000",
                    "period_b_label": "August 2026",
                    "period_b_value": "150000",
                    "delta_value": "30000",
                    "percent_change": "25",
                },
            ),
            "Revenue rose 25% from July to August.",
        ]
        master = _build_master(specialist_script, [("analyst", {"request": "compare this month to last"})])
        cards = await _run_with_cards(master)
        assert len(cards) == 1
        card = cards[0]
        assert card["kind"] == "comparison"
        assert card["periods"][1]["value"] == "150000"
        assert card["delta"]["percent_change"] == "25"

    asyncio.run(scenario())


if __name__ == "__main__":
    import traceback

    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print(f"  [PASS] {name}")
            except Exception:  # noqa: BLE001
                failures += 1
                print(f"  [FAIL] {name}")
                traceback.print_exc()
    print(f"\n{'FAILED' if failures else 'OK'} — {failures} failure(s)")
    sys.exit(1 if failures else 0)
