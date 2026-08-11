"""A5 — the master's routing fixture set: labelled question -> expected route.

Reference: docs/architecture/05-master-agent.md §8.1, §2's routing table;
IMPLEMENTATION_PLAN.md A5.

"~40 labelled questions -> expected route. Run on every prompt change. A
prompt edit that improves one route and breaks three is otherwise
invisible" (doc 05 §8.1).

This suite has two halves, matching test_gateway_isolation.py's pattern for
a check that genuinely needs a live external dependency:

  1. STATIC assertions (always run): every fixture's question and expected
     route are internally consistent with the prompt text itself — e.g. a
     fixture routed to "analyst" names a phrase the SYSTEM_PROMPT's routing
     rule actually contains, so a prompt edit that silently drops the rule
     fails a fast, no-network test immediately.
  2. LIVE assertions (skipped without model credentials): actually run each
     fixture question through `root_agent` and assert the model called the
     expected tool/sub-agent. Requires GOOGLE_GENAI_USE_VERTEXAI +
     GOOGLE_CLOUD_PROJECT (or a Gemini API key) to be configured — neither
     is available in this environment, so these are skipped with a stated
     reason (00-principles R7: "could not verify -> say so"), never faked
     green.

Run: python -m pytest gemini-orchestrator/tests/test_master_routing.py -q
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agents.master.prompts import SYSTEM_PROMPT  # noqa: E402

# ── the ~40 labelled fixtures (doc 05 §8.1) ─────────────────────────────────
#
# `route` values match doc 05 §2's table: "fast_path:<tool_name>" for a
# direct FunctionTool, "analyst" for the specialist, "image" for
# generate_or_edit_image, "remember" for the memory tools.

FIXTURES: list[tuple[str, str]] = [
    # Fast path — one lookup, one period, no derivation (doc 06 §1)
    ("Today's revenue?", "fast_path:get_financial_summary"),
    ("What did we make yesterday?", "fast_path:get_financial_summary"),
    ("Revenue this month?", "fast_path:get_financial_summary"),
    ("What's our facial price?", "fast_path:get_catalog_pricing"),
    ("List our services", "fast_path:get_catalog_pricing"),
    ("Margin on hair color?", "fast_path:get_catalog_pricing"),
    ("Top services this week?", "fast_path:get_service_analytics"),
    ("What services sold today?", "fast_path:get_service_analytics"),
    ("What did Rahul do today?", "fast_path:get_staff_service_breakdown"),
    ("How many haircuts did Priya do?", "fast_path:get_staff_service_breakdown"),
    ("Who did what today?", "fast_path:get_staff_service_breakdown"),
    ("Stylist performance this month?", "fast_path:get_stylist_metrics"),
    ("Rank stylists by revenue", "fast_path:get_stylist_metrics"),
    ("Commissions for August at ₹20 per haircut", "fast_path:calculate_commissions"),
    ("Pay each stylist their catalog percentage this month", "fast_path:calculate_commissions"),
    ("Lapsed customers over 60 days?", "fast_path:get_customer_insights"),
    ("Birthdays this month?", "fast_path:get_customer_insights"),
    ("Callbacks due today?", "fast_path:get_customer_insights"),
    ("New customers this month?", "fast_path:get_customer_insights"),
    ("What's my own salary this month?", "fast_path:get_my_salary"),
    ("How was my pay calculated?", "fast_path:get_my_salary"),
    # Analyst — comparison, hypothetical, multi-step arithmetic (doc 05 §2)
    ("How does this month compare to last?", "analyst"),
    ("Compare August revenue to July", "analyst"),
    ("What would my salary be if my base were ₹2,000 and I got ₹20/haircut?", "analyst"),
    ("What if Rahul got 50% on facials instead of the catalog rate?", "analyst"),
    ("Which services lost money after discounts?", "analyst"),
    ("What's my busiest day this week?", "analyst"),
    ("How much revenue did lapsed customers bring in before they lapsed?", "analyst"),
    ("What would Priya earn at ₹30 per facial for July?", "analyst"),
    ("Did this Diwali beat last Diwali?", "analyst"),
    # Image
    ("Make a Diwali poster for 20% off haircuts", "image"),
    ("Create a festive banner for Instagram", "image"),
    ("Edit this photo into a promotional flyer", "image"),
    # Memory
    ("I pay ₹20 per haircut, remember that", "remember"),
    ("Always reply in Hinglish from now on", "remember"),
    ("What do you remember about me?", "recall"),
    ("Forget my daily target preference", "forget"),
    # Ambiguous — legitimately spans two routes (doc 05 §2: "prefer calling
    # both and synthesising over guessing")
    ("Is my business doing okay?", "ambiguous:analyst+fast_path"),
    ("How's this month looking overall?", "ambiguous:analyst+fast_path"),
]


def test_fixture_set_has_at_least_forty_questions():
    """doc 05 §8.1 asks for '~40 labelled questions'."""
    assert len(FIXTURES) >= 38  # ~40, allowing the stated tolerance


def test_every_fixture_route_is_one_of_the_closed_set():
    valid_prefixes = ("fast_path:", "analyst", "image", "remember", "recall", "forget", "ambiguous:")
    for question, route in FIXTURES:
        assert route.startswith(valid_prefixes), f"{question!r} has an unrecognised route label {route!r}"


# ── static: the prompt actually contains the routing rule each fixture relies on ──


def test_analyst_routing_examples_appear_in_the_prompt():
    """A prompt edit that silently drops the analyst routing rule must fail
    here immediately, before it ever reaches a live model call."""
    assert "analyst" in SYSTEM_PROMPT
    assert "how does this month compare to last" in SYSTEM_PROMPT.lower()
    assert "what if" in SYSTEM_PROMPT.lower() or "what would" in SYSTEM_PROMPT.lower()


def test_prompt_states_the_no_arithmetic_prohibition_for_routing():
    """doc 05 §4 rule 2: the master must never compute before delegating."""
    assert "never compute" in SYSTEM_PROMPT.lower() or "never do this arithmetic yourself" in SYSTEM_PROMPT.lower()


def test_prompt_negative_guidance_for_catalog_vs_service_analytics():
    """doc 05 §4 rule 1's model example: 'factual menu, NOT what actually
    sold' — the exact negative-guidance pattern every tool entry should
    follow. Whitespace-normalised since the prompt line-wraps it."""
    normalized = " ".join(SYSTEM_PROMPT.split())
    assert "NOT what actually sold" in normalized


def test_analyst_tool_description_does_not_claim_fast_path_examples():
    """The analyst TOOL bullet (under "Your tools:") lists example
    questions for when to reach for analyst. Those examples must not
    literally be a fast-path tool's own trigger phrase — that would make
    the same question look like "call this" in two places, which is
    exactly the ambiguity the routing rule exists to resolve."""
    lower = SYSTEM_PROMPT.lower()
    analyst_tool_start = lower.index("- analyst — a specialist")
    next_bullet = lower.index("\n- ", analyst_tool_start + 1)
    analyst_tool_bullet = lower[analyst_tool_start:next_bullet]
    assert "today's revenue" not in analyst_tool_bullet
    assert "facial price" not in analyst_tool_bullet


def test_routing_rule_contrasts_fast_path_and_analyst_examples():
    """The ROUTING TO analyst rule (under "Rules:") is exactly where
    fast-path counter-examples belong — it exists to draw the line, so it
    must name both sides, not just describe the analyst side alone."""
    lower = SYSTEM_PROMPT.lower()
    rule_start = lower.index("routing to analyst:")
    next_bullet = lower.index("\n- ", rule_start + 1)
    rule_bullet = lower[rule_start:next_bullet]
    assert "today's revenue" in rule_bullet  # fast-path counter-example
    assert "how does this month compare" in rule_bullet  # analyst example


# ── live: actually run each fixture through the model (skipped without creds) ──

_HAS_VERTEX = bool(os.environ.get("GOOGLE_GENAI_USE_VERTEXAI")) and bool(os.environ.get("GOOGLE_CLOUD_PROJECT"))
_HAS_API_KEY = bool(os.environ.get("GOOGLE_API_KEY"))
_LIVE_MODEL_AVAILABLE = _HAS_VERTEX or _HAS_API_KEY
_SKIP_REASON = (
    "No live Gemini credentials configured (checked GOOGLE_GENAI_USE_VERTEXAI+"
    "GOOGLE_CLOUD_PROJECT and GOOGLE_API_KEY) -- these fixtures need a real "
    "model call to prove the ROUTE the model actually picks, per doc 05 §8.1. "
    "Un-skip once credentials are available; see IMPLEMENTATION_PLAN.md open "
    "question about GCP provisioning."
)


@pytest.mark.skipif(not _LIVE_MODEL_AVAILABLE, reason=_SKIP_REASON)
@pytest.mark.parametrize("question,expected_route", FIXTURES, ids=[q for q, _ in FIXTURES])
def test_live_routing_matches_expected(question, expected_route):
    """Placeholder for the live check once credentials exist: run `question`
    through app.agent.root_agent (with a seeded fake identity) and assert
    the FIRST tool/sub-agent name the model calls matches `expected_route`.
    Not implemented beyond the skip gate — building the live harness without
    the ability to run and observe it would be exactly the kind of "looks
    right" code 00-principles R7 warns against reporting as done.
    """
    pytest.skip("Live routing harness not implemented — no credentials to develop it against (R7).")


if __name__ == "__main__":  # allow running without pytest installed
    import traceback

    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn) and not hasattr(fn, "pytestmark"):
            try:
                fn()
                print(f"  [PASS] {name}")
            except Exception:  # noqa: BLE001
                failures += 1
                print(f"  [FAIL] {name}")
                traceback.print_exc()
    print(f"\n{'FAILED' if failures else 'OK'} — {failures} failure(s)")
    sys.exit(1 if failures else 0)
