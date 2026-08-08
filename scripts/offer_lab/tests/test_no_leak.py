"""The harness's own anti-drift guardrail. SELECTION_VALIDATION.md §4:

    "pipeline.py may not import from gen.py or simulate.py. Enforce it with
    a test. The moment the pipeline can see a latent parameter, every
    result is worthless and it will not be obvious."

Mirrors the pattern in gemini-orchestrator/tests/test_architecture.py (AST
walk, not a grep) so a `from . import gen` or `import gen as g` is caught
the same way a `from gen import ARCHETYPES` would be.

Run: python -m pytest scripts/offer_lab/tests/test_no_leak.py -q
"""
from __future__ import annotations

import ast
from pathlib import Path

LAB_ROOT = Path(__file__).resolve().parents[1]
FORBIDDEN_FOR_PIPELINE = {"gen", "simulate"}


def _imported_names(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                names.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom):
            if node.module:
                names.add(node.module.split(".")[0])
    return names


def test_pipeline_does_not_import_generator_or_simulator():
    pipeline_path = LAB_ROOT / "pipeline.py"
    assert pipeline_path.exists(), "pipeline.py must exist (P3)"
    imported = _imported_names(pipeline_path)
    leaked = imported & FORBIDDEN_FOR_PIPELINE
    assert not leaked, (
        f"pipeline.py imports {leaked} -- the artefact under test must never "
        "see a latent generator/simulator parameter (§4 hard rule 1)"
    )


def test_baselines_does_not_import_generator_or_simulator():
    """Same rule for baselines.py -- B0-B2 are 'the competition' and must be
    exactly as blind to ground truth as the pipeline they're compared against.
    A baseline that peeked would make the bake-off (P6) meaningless."""
    baselines_path = LAB_ROOT / "baselines.py"
    if not baselines_path.exists():
        import pytest

        pytest.skip("baselines.py does not exist yet (P4)")
    imported = _imported_names(baselines_path)
    leaked = imported & FORBIDDEN_FOR_PIPELINE
    assert not leaked, f"baselines.py imports {leaked} (§4 hard rule 1, extended to baselines)"


if __name__ == "__main__":
    import sys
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
    print(f"\n{'FAILED' if failures else 'OK'} -- {failures} failure(s)")
    sys.exit(1 if failures else 0)
