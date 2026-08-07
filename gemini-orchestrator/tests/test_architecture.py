"""The anti-drift guardrail — docs/architecture/10-file-layout.md §6.

This file is the mechanism that keeps the architecture from eroding under
agent-authored change. It exists BEFORE the second feature lands (F2), per
IMPLEMENTATION_PLAN.md's row for F2.

Every assertion here maps to a specific failure named in the docs:

  test_no_session_scoped_set    -- D-006: a bare SET on a pooled connection
                                    leaks identity to the next tenant's
                                    request. No error, no log line.
  test_no_agent_tool            -- D-051/G3: AgentTool silently strips
                                    `temp:` identity. The failure surfaces
                                    later as a PermissionError in an
                                    unrelated file, looking like an auth bug.
  test_no_service_role_key      -- D-008/I3: a service-role key anywhere in
                                    app/ is a BYPASSRLS credential in a
                                    process that also runs model-influenced
                                    code paths.
  test_system_prompt_is_constant -- I8: an f-string system prompt destroys
                                    the Gemini implicit-cache prefix.
  test_layering                 -- I10: dependencies point one way
                                    (db -> data -> services -> tools/agents
                                    -> api). A cycle makes every later change
                                    touch six files.
  test_opportunities_is_pure    -- I9: opportunities/ must run identically
                                    from a chat turn, cron, or a test. Skips
                                    cleanly until the directory exists
                                    (Session S5) -- there is nothing to
                                    assert about a module that hasn't been
                                    written, and a hard failure here would
                                    block S1/S2/S3 for no reason.

Some checks are written to degrade to "skip, nothing to check yet" rather
than fail when a directory named in doc 10's target layout does not exist
yet in this session. That is deliberate: F2 ships in the SAME session as F1
(gateway + context + errors), well before opportunities/, services/, or
api/ exist. A test that hard-fails on an absent future directory would be a
false alarm blocking this commit, not a real regression.

Run: python -m pytest gemini-orchestrator/tests/test_architecture.py -q
"""
from __future__ import annotations

import ast
import re
import sys
from pathlib import Path

APP_ROOT = Path(__file__).resolve().parents[1] / "app"


# ---------------------------------------------------------------------------
# Shared AST/text helpers
# ---------------------------------------------------------------------------


def _py_files(root: Path) -> list[Path]:
    if not root.exists():
        return []
    return [p for p in root.rglob("*.py") if "__pycache__" not in p.parts]


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _imported_module_names(path: Path) -> set[str]:
    """Every module name a file imports, via `import x` or `from x import y`."""
    tree = ast.parse(_read(path), filename=str(path))
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                names.add(alias.name)
        elif isinstance(node, ast.ImportFrom):
            if node.module:
                # Relative imports (level > 0) resolve within app/ itself;
                # record the module name as given, callers below match by
                # substring so both "app.services.rules" and a bare
                # "services.rules" (from a `from .. import` inside app/) match.
                names.add(node.module)
    return names


def assert_no_imports(subdir: str, forbidden_substrings: list[str]) -> list[str]:
    """Return the list of violation descriptions (empty = clean).

    `subdir` is relative to app/, e.g. "data" or "opportunities". Matches by
    substring on the dotted module path, so "app.tools" catches both
    "app.tools" and "app.tools.customers".
    """
    violations: list[str] = []
    root = APP_ROOT / subdir
    for path in _py_files(root):
        try:
            imports = _imported_module_names(path)
        except SyntaxError as exc:  # pragma: no cover - a real bug elsewhere
            violations.append(f"{path}: could not parse ({exc})")
            continue
        for imp in imports:
            for forbidden in forbidden_substrings:
                if imp == forbidden or imp.startswith(forbidden + "."):
                    violations.append(f"{path}: imports {imp!r} (forbidden: {forbidden!r})")
    return violations


def assert_no_regex(subdir: str, pattern: str) -> list[str]:
    root = APP_ROOT / subdir
    rx = re.compile(pattern)
    violations: list[str] = []
    for path in _py_files(root):
        for lineno, line in enumerate(_read(path).splitlines(), start=1):
            if rx.search(line):
                violations.append(f"{path}:{lineno}: {line.strip()!r}")
    return violations


def assert_absent_in_source(subdir: str, tokens: list[str]) -> list[str]:
    root = APP_ROOT / subdir
    violations: list[str] = []
    for path in _py_files(root):
        text = _read(path)
        for token in tokens:
            if token in text:
                # Report the first offending line for a useful message.
                for lineno, line in enumerate(text.splitlines(), start=1):
                    if token in line:
                        violations.append(f"{path}:{lineno}: contains {token!r}")
                        break
    return violations


# ---------------------------------------------------------------------------
# D-006 / doc 02 §6(a) — SET without LOCAL leaks identity across pool reuse
# ---------------------------------------------------------------------------


def test_no_session_scoped_set():
    """`\\bSET\\s+(?!LOCAL\\b)` must appear nowhere under app/db/.

    A session-scoped SET on a pooled connection survives the request; the
    next tenant to be handed that connection inherits the previous tenant's
    role and claims. This is the single worst-case regression in the gateway
    (D-006), so it is asserted by a lint, not left to review.
    """
    violations = assert_no_regex("db", r"\bSET\s+(?!LOCAL\b)")
    assert not violations, "bare SET (not SET LOCAL) found in app/db/:\n" + "\n".join(violations)


# ---------------------------------------------------------------------------
# D-051 / G3 — AgentTool silently strips `temp:` identity
# ---------------------------------------------------------------------------


def test_no_agent_tool():
    """`AgentTool(` must appear nowhere under app/agents/ or app/tools/.

    Gate G3 measured that a bare AgentTool does not propagate `temp:` state
    into a sub-agent — the failure is SILENT (identity reads as None, then
    surfaces later as a PermissionError from client_from_state in a
    different file). Specialists must attach via `sub_agents=[...]` with
    `mode='single_turn'` instead (D-051). Only a test catches this reliably;
    a docstring does not stop a future agent from reaching for the
    superficially simpler API.
    """
    violations: list[str] = []
    for subdir in ("agents", "tools"):
        for path in _py_files(APP_ROOT / subdir):
            text = _read(path)
            if "AgentTool(" in text:
                for lineno, line in enumerate(text.splitlines(), start=1):
                    if "AgentTool(" in line:
                        violations.append(f"{path}:{lineno}: {line.strip()!r}")
    assert not violations, "AgentTool( found under agents/ or tools/ (banned, D-051/G3):\n" + "\n".join(
        violations
    )


# ---------------------------------------------------------------------------
# D-008 / I3 — no service-role key in the AI path
# ---------------------------------------------------------------------------


def test_no_service_role_key():
    """`service_role` / `SUPABASE_SERVICE_KEY` must appear nowhere under app/.

    Absence is the control (D-008). A service-role key removes RLS, the only
    real tenant boundary in this system, in a process that also runs
    model-influenced code paths.
    """
    violations = assert_absent_in_source(".", ["service_role", "SUPABASE_SERVICE_KEY"])
    assert not violations, "service-role key reference found under app/:\n" + "\n".join(violations)


# ---------------------------------------------------------------------------
# I8 — the system prompt is a constant, never an f-string
# ---------------------------------------------------------------------------


def test_system_prompt_is_constant():
    """SYSTEM_PROMPT in agents/master/prompts.py must be a plain string literal.

    Skips (does not fail) if the file does not exist yet in this session --
    F3 (extracting it from agent.py) is a separate task; asserting against a
    module this session does not touch would be a false positive blocking
    F1/F2's commits for an unrelated reason.
    """
    prompts_path = APP_ROOT / "agents" / "master" / "prompts.py"
    if not prompts_path.exists():
        import pytest

        pytest.skip("app/agents/master/prompts.py does not exist yet (F3)")

    tree = ast.parse(_read(prompts_path), filename=str(prompts_path))
    found = False
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "SYSTEM_PROMPT":
                    found = True
                    assert isinstance(node.value, ast.Constant) and isinstance(
                        node.value.value, str
                    ), "SYSTEM_PROMPT must be a plain string literal, never an f-string or call (I8)"
    assert found, "SYSTEM_PROMPT constant not found in agents/master/prompts.py"

    # Byte-identity across two "users": build_instruction([]) — the common
    # case, no remembered lines — must return the prompt as the module
    # defines it, unmodified.
    sys.path.insert(0, str(prompts_path.resolve().parents[3]))
    try:
        from app.agents.master.prompts import SYSTEM_PROMPT, build_instruction  # type: ignore

        assert build_instruction([]) == SYSTEM_PROMPT
        # Two different users' memory must not change Block 1's byte content.
        a = build_instruction(["- likes Hinglish replies"])
        b = build_instruction(["- pays flat ₹20/haircut", "- daily target ₹50k"])
        assert a.startswith(SYSTEM_PROMPT)
        assert b.startswith(SYSTEM_PROMPT)
        assert a[: len(SYSTEM_PROMPT)] == b[: len(SYSTEM_PROMPT)] == SYSTEM_PROMPT
    finally:
        sys.path.remove(str(prompts_path.resolve().parents[3]))


# ---------------------------------------------------------------------------
# I10 — dependencies point one way
# ---------------------------------------------------------------------------


def test_layering():
    """db/ imports nothing above it. data/ (once it exists beyond audience.py's
    own db-less form) must not reach into services/tools/agents/api.

    Only asserts against directories that currently exist, per this file's
    module docstring — services/, tools-as-a-layer-above-data, agents/, and
    api/ are built in later sessions and have nothing to violate yet.
    """
    violations = assert_no_imports(
        "db", ["app.data", "app.services", "app.tools", "app.agents", "app.api", "google.adk", "fastapi"]
    )
    assert not violations, "app/db/ must not import anything above it:\n" + "\n".join(violations)

    if (APP_ROOT / "services").exists():
        violations = assert_no_imports("services", ["app.tools", "app.agents", "app.api", "google.adk", "fastapi"])
        assert not violations, "app/services/ must not import tools/agents/api/ADK/FastAPI:\n" + "\n".join(
            violations
        )

    if (APP_ROOT / "data").exists():
        violations = assert_no_imports("data", ["app.services", "app.tools", "app.agents", "app.api"])
        assert not violations, "app/data/ must not import services/tools/agents/api:\n" + "\n".join(violations)


def test_opportunities_is_pure():
    """I9: opportunities/ must be callable from cron, chat, and a test alike.

    Skips cleanly until the directory exists (Session S5) -- there is
    nothing to assert about a module that has not been written.
    """
    opp_root = APP_ROOT / "opportunities"
    if not opp_root.exists():
        import pytest

        pytest.skip("app/opportunities/ does not exist yet (Session S5)")

    violations = assert_no_imports(
        "opportunities", ["fastapi", "google.adk", "sse_starlette", "app.api", "app.tools"]
    )
    assert not violations, "app/opportunities/ must import no FastAPI/ADK/SSE/api/tools:\n" + "\n".join(
        violations
    )


if __name__ == "__main__":  # allow running without pytest installed
    import traceback

    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print(f"  [PASS] {name}")
            except Exception as exc:  # noqa: BLE001
                if type(exc).__name__ == "Skipped":
                    print(f"  [SKIP] {name}: {exc}")
                    continue
                failures += 1
                print(f"  [FAIL] {name}")
                traceback.print_exc()
    print(f"\n{'FAILED' if failures else 'OK'} — {failures} failure(s)")
    sys.exit(1 if failures else 0)
