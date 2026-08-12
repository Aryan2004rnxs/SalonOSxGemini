"""Read-only prerequisites check for migration 033 (payroll)."""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import asyncpg

ROOT = Path(__file__).resolve().parent.parent
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def load_dsn() -> str:
    for raw in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            if k.strip() in ("AI_DATABASE_URL", "CONNECTION_STRING"):
                return v.strip().strip('"').strip("'")
    sys.exit("FATAL")


QUERIES = [
    ("btree_gist available? (needed for the EXCLUDE overlap constraint)", """
        SELECT name, default_version, installed_version
          FROM pg_available_extensions WHERE name IN ('btree_gist')
    """),
    ("existing extensions", """
        SELECT extname FROM pg_extension ORDER BY extname
    """),
    ("staff_salary_rules shape", """
        SELECT column_name, data_type, is_nullable
          FROM information_schema.columns
         WHERE table_schema='public' AND table_name='staff_salary_rules'
         ORDER BY ordinal_position
    """),
    ("get_staff_earnings return columns", """
        SELECT p.proname, pg_get_function_result(p.oid) AS returns
          FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronumber_hack_none
         WHERE false
    """),
    ("salary + payroll related functions present", """
        SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname='public'
           AND p.proname IN ('get_staff_earnings','get_effective_salary_rules',
                             'get_my_earnings','get_my_salary_rules','org_timezone',
                             'current_org_id','current_branch_id','current_role_name',
                             'is_valid_salary_rules','resolve_salon_settings')
         ORDER BY p.proname
    """),
    ("org_timezone signature + a sample value", """
        SELECT public.org_timezone(o.id, b.id) AS tz, o.name
          FROM public.organizations o JOIN public.branches b ON b.org_id=o.id
         LIMIT 3
    """),
    ("staff_branch_assignments exists? (manager scoping)", """
        SELECT to_regclass('public.staff_branch_assignments') IS NOT NULL AS present
    """),
    ("the one existing rule, to build a fixture from", """
        SELECT r.user_id, r.branch_id, r.org_id, r.effective_from, r.rules
          FROM public.staff_salary_rules r
    """),
]


async def main() -> None:
    conn = await asyncpg.connect(load_dsn(), statement_cache_size=0)
    try:
        await conn.execute("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
        for label, sql in QUERIES:
            print("=" * 76)
            print(label)
            print("-" * 76)
            try:
                rows = await conn.fetch(sql)
            except Exception as exc:  # noqa: BLE001
                print(f"  !! {type(exc).__name__}: {exc}")
                continue
            if not rows:
                print("  (no rows)")
                continue
            for r in rows:
                print("  " + " | ".join(f"{k}={v}" for k, v in dict(r).items()))
        print("=" * 76)
    finally:
        await conn.close()


if __name__ == "__main__":
    asyncio.run(main())
