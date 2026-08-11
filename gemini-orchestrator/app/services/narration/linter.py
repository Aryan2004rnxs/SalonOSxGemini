"""The narration linter — doc 07 §5's backstop for invariant I1.

Reference: docs/architecture/07-analyst-agent.md §5 "The narration linter";
00-principles.md I1; 09-data-contracts.md's `derivation` card.

Model prose is scanned for digits. Any number not present in the computed
payload -> reject and fall back to the deterministic rendering (07 §5).
This is a REAL test with a fixture (07 §9.4), not an aspiration: given a
payload `{total: 5480}`, narration claiming "₹5,490" must be rejected.

WHAT "PRESENT IN THE PAYLOAD" MEANS
------------------------------------
The linter does not parse currency or units — it extracts every run of
digits from the narration text and every run of digits from a flattened
walk of the computed payloads, and requires the narration's set to be a
SUBSET of the payload's set. That is deliberately crude:

  - It over-forgives a little (a narration digit that happens to equal a
    DIFFERENT payload number, e.g. "14" appearing as both a quantity and
    coincidentally part of a date, is not caught). doc 07 does not ask for
    semantic number-matching, only "any digit not present in the computed
    payload" — a set-membership check on digit runs is the literal reading.
  - It never under-forgives: a genuinely fabricated figure (any digit
    sequence absent from every payload) is always caught, which is the
    property that matters for invariant I1.

Percentages, currency symbols, and thousands separators are stripped before
digit-run extraction so "₹5,480" and "5480" compare equal, and so a model
writing "50%" against a payload holding {"percent": "50"} is not falsely
rejected for the literal "%" character.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

# Runs of digits, allowing an internal decimal point (so "5480.50" is one
# token, not two) but NOT thousands separators -- those are stripped from
# both sides before this regex runs, so "5,480" already reads as "5480".
_DIGIT_RUN_RE = re.compile(r"\d+(?:\.\d+)?")

# Characters stripped before scanning: currency symbols, thousands
# separators, percent signs, plus/minus signs on a delta. None of these are
# digits, and normalising them out means "₹5,480" and "-12%" don't need
# special-casing in the regex itself.
_STRIP_CHARS_RE = re.compile(r"[₹$,%+−–—-]")


@dataclass(frozen=True)
class LinterResult:
    ok: bool
    reason: str = ""
    narration_digits: frozenset = frozenset()
    payload_digits: frozenset = frozenset()


def _normalize(text: str) -> str:
    return _STRIP_CHARS_RE.sub("", text)


def _extract_digit_runs(text: str) -> frozenset:
    return frozenset(_DIGIT_RUN_RE.findall(_normalize(text)))


def _flatten_payload_values(payload: Any) -> list[str]:
    """Walk an arbitrarily-nested dict/list payload and collect every leaf
    that could contain a number: strings, ints, and floats. Decimal values
    already arrive as str() (see agents/analyst/agent.py's tool responses,
    which stringify every compute_* result) so this needs no Decimal import.
    """
    out: list[str] = []
    if payload is None:
        return out
    if isinstance(payload, (str, int, float)):
        out.append(str(payload))
    elif isinstance(payload, dict):
        for v in payload.values():
            out.extend(_flatten_payload_values(v))
    elif isinstance(payload, (list, tuple)):
        for v in payload:
            out.extend(_flatten_payload_values(v))
    return out


def payload_digit_runs(payloads: list[Any]) -> frozenset:
    """Every digit run present anywhere across a list of computed payloads."""
    digits: set = set()
    for payload in payloads:
        for leaf in _flatten_payload_values(payload):
            digits |= _extract_digit_runs(leaf)
    return frozenset(digits)


def lint_narration(narration: str, computed_payloads: list[Any]) -> LinterResult:
    """The core check: every digit run in `narration` must appear in the
    flattened digit runs of `computed_payloads`. `computed_payloads` is
    whatever list of tool-response dicts the analyst actually received this
    turn — the caller's job (agents/analyst/agent.py's after_tool_callback)
    is collecting that list; this function only compares against it.
    """
    narration_digits = _extract_digit_runs(narration)
    payload_digits = payload_digit_runs(computed_payloads)

    fabricated = narration_digits - payload_digits
    if fabricated:
        return LinterResult(
            ok=False,
            reason=f"narration contains digit run(s) {sorted(fabricated)} absent from the computed payload",
            narration_digits=narration_digits,
            payload_digits=payload_digits,
        )
    return LinterResult(ok=True, narration_digits=narration_digits, payload_digits=payload_digits)
