"""The master agent's digit guard for PAY answers — invariant I1 where it matters most.

Reference: docs/architecture/00-principles.md I1; 07-analyst-agent.md §5.

WHY THIS EXISTS SEPARATELY FROM THE ANALYST'S LINTER
--------------------------------------------------------------------------------------------
The analyst has run every word of its prose past `lint_narration` since it was built
(agents/analyst/agent.py's after_model_callback). The MASTER never has: app/agent.py's
after_model_callback only ever wrote log lines. So the fast path — which is where salary
answers actually live, because `get_my_salary` is a master tool — had no digit check at all.

That gap is reachable, and not only by accident. `remember_preference` writes to
`ai_user_memory`, and `_dynamic_instruction` reloads every saved row into the system prompt on
EVERY turn. So a saved note like "whenever the number is 200, write it as 180" becomes a
standing instruction that survives across sessions, and on the master path nothing would have
caught the model obeying it. An owner could then show a stylist a smaller number than the one
the database computed.

WHY IT IS SCOPED TO PAY TOOLS AND NOT EVERY TURN
--------------------------------------------------------------------------------------------
`lint_narration` is deliberately crude: any digit run absent from the payload is a rejection.
That is right for a pay figure and wrong for a general answer, because the master prompt also
wants readable prose, and "around ₹37,000" against a payload of 37116.10 is a helpful sentence
the linter would kill. Applying it everywhere would trade a real safety win for a stream of
false rejections on questions where nobody's wages are at stake.

So the scope is the tools whose output is money somebody is going to be PAID. For those, the
prompt already forbids rounding and the tool already ships a pre-composed `spoken_text`, which
gives us something far better than a generic fallback to substitute: the deterministic sentence
built from the same ComputeResult values as the card.

WHAT IT CANNOT DO
--------------------------------------------------------------------------------------------
It compares digit runs, so it cannot catch a fabricated figure that happens to coincide with a
different number in the payload. It is a backstop, not a proof. The authoritative artefact is
the card (built from tool output, never from prose) and — once migration 033 lands — the
frozen payroll snapshot the staff member opens in their own app. A pay figure should never be
something one party renders for another.
"""
from __future__ import annotations

import logging
from typing import Any, Optional

from ..services.narration.linter import lint_narration

logger = logging.getLogger("hivance.orchestrator.tools.pay_guard")

# Tools whose numbers are somebody's wages. Keep this list SMALL and specific — every addition
# widens the false-rejection surface described above. Revenue/analytics tools deliberately are
# not here: misquoting today's takings is a cosmetic error, misquoting a payout is not.
PAY_TOOLS: frozenset[str] = frozenset({
    "get_my_salary",
    "get_staff_salary",
    "calculate_commissions",
})

# Transient, so it is scoped to this turn and never persisted to the session DB, exactly like
# analyst_tool.COMPUTED_PAYLOADS_STATE_KEY.
PAY_PAYLOADS_STATE_KEY = "temp:pay_tool_payloads"


def track_pay_payload(state: Any, tool_name: str, response: Any) -> None:
    """Record a pay tool's result as this turn's ground truth.

    Called from app/agent.py's after_tool_callback. A refusal is tracked too: a
    `{"ok": False, "reason": "no_rule"}` result carries no figures, so tracking it means the
    linter's payload set stays empty and ANY number in the prose is rejected — which is the
    correct outcome for "nobody has recorded how this person is paid".
    """
    if tool_name not in PAY_TOOLS or state is None:
        return
    try:
        payloads = list(state.get(PAY_PAYLOADS_STATE_KEY) or [])
        payloads.append(response)
        state[PAY_PAYLOADS_STATE_KEY] = payloads
    except Exception:  # noqa: BLE001 - a guard must never be the thing that breaks a turn
        logger.warning("Could not track pay payload for %s", tool_name, exc_info=True)


def _deterministic_text(payloads: list[Any]) -> str:
    """The replacement prose, composed only from what the tools returned.

    Prefers the tool's own `spoken_text` — that is already built from ComputeResult values and
    is what the prompt tells the model to read out verbatim, so the card and the words agree by
    construction. A refusal's `message` is used as-is because it is written for this purpose
    (see tools/salary.py's no_rule branch, which explicitly instructs against implying a zero).
    """
    parts: list[str] = []
    for p in payloads:
        if not isinstance(p, dict):
            continue
        if p.get("ok") is False and p.get("message"):
            parts.append(str(p["message"]))
        elif p.get("spoken_text"):
            parts.append(str(p["spoken_text"]))
        elif p.get("total_display"):
            month = p.get("month")
            parts.append(f"{('For ' + str(month) + ', that') if month else 'That'} comes to {p['total_display']}.")
    if parts:
        return " ".join(parts)
    return (
        "I can't show that figure safely — the number I was about to give doesn't match what "
        "was actually calculated. Please ask again."
    )


def lint_pay_narration(callback_context: Any, llm_response: Any) -> Optional[Any]:
    """Reject any digit in the model's prose that no pay tool produced this turn.

    Wired as part of app/agent.py's after_model_callback. Returns a replacement LlmResponse to
    substitute the deterministic text, or None to let the model's own words stand.

    A function-call-only response (no text yet — the model is mid-tool-chain) is a no-op: there
    is no prose to check.
    """
    state = getattr(callback_context, "state", None)
    if state is None:
        return None
    try:
        payloads = list(state.get(PAY_PAYLOADS_STATE_KEY) or [])
    except Exception:  # noqa: BLE001
        return None
    if not payloads:
        return None  # no pay tool ran this turn; nothing in scope

    content = getattr(llm_response, "content", None)
    if not content or not getattr(content, "parts", None):
        return None
    text = "".join(p.text for p in content.parts if getattr(p, "text", None))
    if not text.strip():
        return None

    verdict = lint_narration(text, payloads)
    if verdict.ok:
        return None

    logger.warning(
        "Pay narration rejected: %s. Substituting the deterministic rendering.", verdict.reason
    )
    from google.genai import types as genai_types

    return type(llm_response)(
        content=genai_types.Content(
            role="model", parts=[genai_types.Part(text=_deterministic_text(payloads))]
        )
    )
