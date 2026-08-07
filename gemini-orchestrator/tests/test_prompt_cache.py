"""F3 — the prompt-cache fix. Doc 05 §3, doc 00 I8, doc 10 §6 (test_system_prompt_is_constant).

Gemini's implicit caching keys on a stable prefix. If per-user memory is
concatenated INTO the system instruction (the pre-fix bug at
agent.py:129-163), the cached prefix varies per user and per turn, and the
~90% cached-input discount is never earned. These tests assert the fix holds:
Block 1 (SYSTEM_PROMPT) is byte-identical no matter whose memory follows it.

Run: python -m pytest gemini-orchestrator/tests/test_prompt_cache.py -q
"""
from __future__ import annotations

import ast
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agents.master import prompts  # noqa: E402
from app.agents.master.prompts import SYSTEM_PROMPT, build_instruction  # noqa: E402

_PROMPTS_FILE = Path(prompts.__file__)


def test_system_prompt_is_a_plain_constant():
    """I8: SYSTEM_PROMPT must be assigned a literal string, never an f-string
    or any computed expression — an f-string here silently destroys the cache
    prefix on every edit that looks like a refactor."""
    tree = ast.parse(_PROMPTS_FILE.read_text(encoding="utf-8"))
    assigned_literal = False
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "SYSTEM_PROMPT":
                    assert isinstance(node.value, ast.Constant) and isinstance(node.value.value, str), (
                        "SYSTEM_PROMPT must be assigned a plain string literal, not an f-string "
                        "or other expression"
                    )
                    assigned_literal = True
    assert assigned_literal, "SYSTEM_PROMPT assignment not found"


def test_no_fstring_targets_system_prompt():
    """Belt-and-suspenders AST check: no JoinedStr (f-string) anywhere is ever
    assigned to a name called SYSTEM_PROMPT, in this file."""
    tree = ast.parse(_PROMPTS_FILE.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "SYSTEM_PROMPT":
                    assert not isinstance(node.value, ast.JoinedStr)


def test_prefix_byte_identical_across_users_with_different_memory():
    """Two users, two different memory sets → Block 1 must be byte-identical."""
    instruction_a = build_instruction(["- Pays ₹20 flat per haircut", "- Reply in Hinglish"])
    instruction_b = build_instruction(["- Daily target is ₹50,000"])

    assert instruction_a.startswith(SYSTEM_PROMPT)
    assert instruction_b.startswith(SYSTEM_PROMPT)
    assert instruction_a[: len(SYSTEM_PROMPT)] == instruction_b[: len(SYSTEM_PROMPT)] == SYSTEM_PROMPT


def test_no_memory_returns_the_constant_verbatim():
    """The common case (no saved memory yet) must be byte-identical to the
    constant with nothing appended — no trailing whitespace, no empty header."""
    assert build_instruction([]) == SYSTEM_PROMPT


def test_memory_is_appended_after_not_concatenated_into():
    """Regression guard for the exact pre-fix bug: memory must be a suffix,
    never interleaved into or replacing any part of Block 1."""
    instruction = build_instruction(["- Some fact"])
    assert instruction != SYSTEM_PROMPT
    assert instruction.startswith(SYSTEM_PROMPT)
    suffix = instruction[len(SYSTEM_PROMPT):]
    assert "- Some fact" in suffix


if __name__ == "__main__":  # allow running without pytest installed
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
