#!/usr/bin/env python3
"""apply_migrations.py — apply one or more migration files, each the way its header says to.

WHY THIS EXISTS
================================================================================
`psql` is not installed on this machine, and the Supabase SQL editor cannot be driven from
here. But "run the whole file as one execution" is not a detail these migrations can be
sloppy about:

  * 041, 043 and 044 must each be ONE transaction, so a failure in the verify block at the
    bottom rolls the whole file back rather than leaving half a feature live.
  * 042 must be its OWN, ALREADY-COMMITTED transaction before 043 runs. `ALTER TYPE ... ADD
    VALUE` is legal inside a transaction on PG12+, but the new value cannot be *used* until
    that transaction commits — and every 'RECEPTIONIST' literal in 043 is a use.
  * 045 must NOT be in a transaction at all: `CREATE INDEX CONCURRENTLY` refuses to run
    inside one. Its two index statements run in autocommit, then its comments and verify
    block run normally.

So the transaction shape is per-file, and it is declared in PLAN below rather than left to
whatever psql's default happens to be.

NOTICE OUTPUT IS THE POINT
================================================================================
Every migration in this corpus ends in a DO block that either RAISEs an exception or RAISEs
a NOTICE saying what it verified. psycopg2 collects those on `conn.notices`, and they are
printed here — a run whose "Migration NNN OK" line is missing has not been verified, even if
nothing errored.

USAGE
================================================================================
    python scripts/apply_migrations.py --list
    python scripts/apply_migrations.py 041
    python scripts/apply_migrations.py 041 042 043 044 045
    python scripts/apply_migrations.py --all
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

try:
    import psycopg2
except ImportError:  # pragma: no cover
    sys.exit("FATAL: psycopg2 is required.  pip install psycopg2-binary")

REPO_ROOT = Path(__file__).resolve().parent.parent
MIGRATIONS = REPO_ROOT / "salon-erp-base" / "docs" / "migrations"

#: How each file must be executed. "txn" = whole file, one transaction, committed at the end.
#: "concurrent" = the CONCURRENTLY split described in the module docstring.
PLAN: dict[str, str] = {
    "041": "txn",
    "042": "txn",          # its own transaction, committed before 043 is even parsed
    "043": "txn",
    "044": "txn",
    "045": "concurrent",
    "046": "txn",
}


def load_env(path: Path) -> dict[str, str]:
    """Same parser scripts/snapshot_db.py uses. Values are never logged."""
    out: dict[str, str] = {}
    if not path.exists():
        return out
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        m = re.match(r"^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$", line)
        if m:
            out[m.group(1)] = m.group(2).strip().strip("\"'")
    return out


def find(prefix: str) -> Path:
    hits = sorted(MIGRATIONS.glob(f"{prefix}_*.sql"))
    if len(hits) != 1:
        sys.exit(f"FATAL: expected exactly one migration matching {prefix}_*.sql, got {hits}")
    return hits[0]


def slurp(p: Path) -> str:
    with open(p, "r", encoding="utf-8", newline="") as fh:
        return fh.read()


def drain(conn, label: str) -> list[str]:
    """Print and clear server notices. A missing 'OK' line means nothing was verified."""
    lines = [n.strip() for n in conn.notices]
    conn.notices.clear()
    for line in lines:
        print(f"    {line}")
    return lines


def apply_txn(conn, path: Path) -> None:
    """Whole file, one transaction. Any exception rolls the entire file back."""
    sql = slurp(path)
    with conn.cursor() as cur:
        cur.execute(sql)
    drain(conn, path.name)
    conn.commit()


def apply_concurrent(conn, path: Path) -> None:
    """045 only. The two CONCURRENTLY builds cannot be inside a transaction block.

    They are taken from the file rather than retyped, so this cannot drift from it: each
    `-- ── STATEMENT n ──` marker delimits one chunk, and chunks 1 and 2 run in autocommit
    while chunk 3 (comments) and the verify block run in the ordinary transaction.
    """
    sql = slurp(path)
    parts = re.split(r"(?m)^-- ── STATEMENT (\d+)[^\n]*\n", sql)
    # parts == [preamble, '1', chunk1, '2', chunk2, '3', chunk3...]
    chunks = {parts[i]: parts[i + 1] for i in range(1, len(parts) - 1, 2)}
    if not {"1", "2", "3"} <= set(chunks):
        sys.exit(f"FATAL: could not split {path.name} on its STATEMENT markers")

    prev_autocommit = conn.autocommit
    conn.autocommit = True
    try:
        for n in ("1", "2"):
            stmt = chunks[n].strip()
            print(f"    [statement {n}, autocommit — no transaction block]")
            with conn.cursor() as cur:
                cur.execute(stmt)
            drain(conn, path.name)
    finally:
        conn.autocommit = prev_autocommit

    # Chunk 3 is the COMMENTs plus everything after them, including the verify DO block.
    with conn.cursor() as cur:
        cur.execute(chunks["3"])
    drain(conn, path.name)
    conn.commit()


def main() -> int:
    ap = argparse.ArgumentParser(description="Apply Hivance migrations with the right transaction shape.")
    ap.add_argument("prefixes", nargs="*", help="migration number prefixes, e.g. 041 042")
    ap.add_argument("--all", action="store_true", help="apply every file in PLAN, in order")
    ap.add_argument("--list", action="store_true", help="show the plan and exit")
    args = ap.parse_args()

    if args.list:
        for k in sorted(PLAN):
            print(f"  {k}  {PLAN[k]:<11} {find(k).name}")
        return 0

    order = sorted(PLAN) if args.all else args.prefixes
    if not order:
        ap.error("give at least one migration prefix, or --all")
    for p in order:
        if p not in PLAN:
            sys.exit(f"FATAL: no execution plan for migration {p}. Add it to PLAN first.")

    dsn = load_env(REPO_ROOT / ".env").get("CONNECTION_STRING")
    if not dsn:
        sys.exit("FATAL: CONNECTION_STRING not found in .env")

    conn = psycopg2.connect(dsn, connect_timeout=30)
    conn.autocommit = False
    try:
        for prefix in order:
            path = find(prefix)
            mode = PLAN[prefix]
            print(f"\n=== {path.name}  [{mode}] " + "=" * max(0, 60 - len(path.name)))
            try:
                if mode == "txn":
                    apply_txn(conn, path)
                else:
                    apply_concurrent(conn, path)
            except Exception as exc:  # noqa: BLE001 — the message is the deliverable
                conn.rollback()
                drain(conn, path.name)
                print(f"\nFAILED on {path.name}:\n{exc}")
                print("Rolled back. Later migrations were NOT attempted.")
                return 1
            print(f"    committed.")
    finally:
        conn.close()

    print("\nAll requested migrations applied. Now run:  python scripts/snapshot_db.py")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
