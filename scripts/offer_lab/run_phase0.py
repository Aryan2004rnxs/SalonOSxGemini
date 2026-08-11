"""run_phase0.py -- runs P2 through P8 end to end and writes the report.

Deliberately outside the P0-P14 module list in SELECTION_VALIDATION.md §4:
it is the orchestration entry point, not an artefact the spec names. Mirrors
what a human would type by hand, in order, per README.md.
"""
from __future__ import annotations

import sys
from pathlib import Path

import gen
import report
from db import fetch_all, connect

OUT_DIR = Path(__file__).resolve().parent / "out"


def main() -> int:
    OUT_DIR.mkdir(exist_ok=True)

    with connect() as conn:
        existing = fetch_all(conn, "SELECT count(*) AS n FROM offer_lab.dataset_manifest")
        n = existing[0]["n"] if existing else 0

    if n == 0:
        print("No datasets found -- generating the 42-cell matrix (P2)...", file=sys.stderr)
        gen.generate_all(seed=42)
    else:
        print(f"{n} datasets already loaded -- skipping generation. "
              f"Wipe with docker compose down -v && up -d to regenerate.", file=sys.stderr)

    print("Running the full verdict report (P6, P7 checks inline, P8, regularity, abstention)...",
          file=sys.stderr)
    text = report.verdict_report()

    out_path = OUT_DIR / "phase0_verdict.md"
    out_path.write_text(text, encoding="utf-8")
    print(f"\nwrote {out_path}", file=sys.stderr)
    print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
