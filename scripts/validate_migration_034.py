"""Validate — and optionally apply — migration 034 (attendance + base proration).

    python scripts/validate_migration_034.py            # dry run, always rolls back
    python scripts/validate_migration_034.py --apply    # commits IFF every assertion passes

The gate that matters is the FIRST one: with base_proration off — which is every salon today —
compute_payroll must return the same gross and the same steps as before 034. Attendance must be
inert until somebody deliberately switches it on.
"""
from __future__ import annotations

import asyncio
import json
import sys
from datetime import date
from pathlib import Path

import asyncpg

ROOT = Path(__file__).resolve().parent.parent
MIGRATION = ROOT / "salon-erp-base" / "docs" / "migrations" / "034_attendance.sql"

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

failures: list[str] = []
_sp = 0
# compute_payroll's output captured BEFORE 034 is applied, so "nothing changed" can be asserted
# against reality rather than against a renamed copy of the same code.
BASELINE: dict = {}


def record(ok: bool, label: str, detail: str = "") -> None:
    print(f"  {'PASS' if ok else 'FAIL'}   {label}{(': ' + detail) if detail else ''}")
    if not ok:
        failures.append(label)


async def expect_raise(conn, label: str, needle: str, sql: str, *args) -> None:
    global _sp
    _sp += 1
    name = f"sp_{_sp}"
    await conn.execute(f"SAVEPOINT {name}")
    try:
        await conn.fetchval(sql, *args)
        record(False, label, "no exception raised")
    except asyncpg.exceptions.PostgresError as exc:
        record(needle in str(exc), label, str(exc).split("\n")[0][:70])
    finally:
        await conn.execute(f"ROLLBACK TO SAVEPOINT {name}")


def load_dsn() -> str:
    for raw in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            if k.strip() in ("AI_DATABASE_URL", "CONNECTION_STRING"):
                return v.strip().strip('"').strip("'")
    sys.exit("FATAL: CONNECTION_STRING not in .env")


OBJECTS = [
    ("table attendance_days", "SELECT to_regclass('public.attendance_days') IS NOT NULL"),
    ("fn attendance_summary",
     "SELECT to_regprocedure('public.attendance_summary(uuid,date,date)') IS NOT NULL"),
    ("compute_payroll_core exists (033's body, renamed not copied)",
     "SELECT to_regprocedure('public.compute_payroll_core(uuid,date,date)') IS NOT NULL"),
    ("compute_payroll is now the wrapper", """
        SELECT position('attendance_summary' in pg_get_functiondef(
                 'public.compute_payroll(uuid,date,date)'::regprocedure)) > 0
    """),
    ("RLS on attendance_days",
     "SELECT relrowsecurity FROM pg_class WHERE oid='public.attendance_days'::regclass"),
    ("4 attendance policies",
     "SELECT count(*) = 4 FROM pg_policies WHERE tablename='attendance_days'"),
    ("attendance_logs still untouched (0 rows, deprecated only)",
     "SELECT count(*) = 0 FROM public.attendance_logs"),
    ("033's payroll_runs untouched",
     "SELECT to_regclass('public.payroll_runs') IS NOT NULL"),
    ("evaluate_salary_rules still pure and unchanged", """
        SELECT position('attendance' in pg_get_functiondef(
                 'public.evaluate_salary_rules(jsonb,jsonb)'::regprocedure)) = 0
    """),
]


async def capture_baseline(conn) -> None:
    """Record what compute_payroll returns BEFORE 034 touches it.

    Runs inside the same transaction and rolls its own fixture back, so the only thing that
    survives into the comparison is the captured JSON.
    """
    org = await conn.fetchrow("""
        SELECT o.id AS org_id, b.id AS branch_id
          FROM public.organizations o JOIN public.branches b ON b.org_id = o.id
         WHERE o.name ILIKE '%Fantastic%' LIMIT 1
    """)
    owner = await conn.fetchval(
        "SELECT m.user_id FROM public.memberships m"
        " WHERE m.org_id=$1 AND m.is_active AND m.role='OWNER' LIMIT 1", org["org_id"])
    staff = await conn.fetchval(
        "SELECT m.user_id FROM public.memberships m"
        " WHERE m.org_id=$1 AND m.is_active AND m.role <> 'OWNER' LIMIT 1", org["org_id"])

    await conn.execute("SAVEPOINT baseline")
    try:
        await conn.execute("""
            INSERT INTO public.staff_salary_rules
                (org_id, branch_id, user_id, rules, effective_from, created_by_user_id)
            VALUES ($1,$2,$3,$4::jsonb,'2026-03-01',$5) ON CONFLICT DO NOTHING
        """, org["org_id"], org["branch_id"], staff,
            json.dumps([{"kind": "flat_base", "amount": 5000},
                        {"kind": "per_item", "group": "haircut", "amount": 10}]), owner)
        claims = json.dumps({
            "sub": str(owner), "role": "authenticated", "aud": "authenticated",
            "app_metadata": {"org_id": str(org["org_id"]),
                             "branch_id": str(org["branch_id"]), "role": "OWNER"},
        })
        await conn.execute("SET LOCAL ROLE authenticated")
        await conn.execute("SELECT set_config('request.jwt.claims', $1, true)", claims)
        BASELINE["snapshot"] = json.loads(await conn.fetchval(
            "SELECT public.compute_payroll($1,$2::date,$3::date)",
            staff, date(2026, 3, 1), date(2026, 3, 10)))
        print(f"baseline captured (pre-034): gross={BASELINE['snapshot']['gross_amount']}")
    finally:
        await conn.execute("ROLLBACK TO SAVEPOINT baseline")
        await conn.execute("RESET ROLE")


async def run_probes(conn) -> None:
    org = await conn.fetchrow("""
        SELECT o.id AS org_id, b.id AS branch_id
          FROM public.organizations o JOIN public.branches b ON b.org_id = o.id
         WHERE o.name ILIKE '%Fantastic%' LIMIT 1
    """)
    owner = await conn.fetchval("""
        SELECT m.user_id FROM public.memberships m
         WHERE m.org_id=$1 AND m.is_active AND m.role='OWNER' LIMIT 1
    """, org["org_id"])
    staff = await conn.fetchval("""
        SELECT m.user_id FROM public.memberships m
         WHERE m.org_id=$1 AND m.is_active AND m.role <> 'OWNER' LIMIT 1
    """, org["org_id"])
    if not (org and owner and staff):
        print("  ....  fixtures unavailable; probes skipped")
        return

    # A 10-day period with a Rs.5,000 base and a per-item rule, so both a prorated and a
    # never-prorated step are present in the same run.
    await conn.execute("""
        INSERT INTO public.staff_salary_rules
            (org_id, branch_id, user_id, rules, effective_from, created_by_user_id)
        VALUES ($1,$2,$3,$4::jsonb,'2026-03-01',$5)
        ON CONFLICT DO NOTHING
    """, org["org_id"], org["branch_id"], staff,
        json.dumps([{"kind": "flat_base", "amount": 5000},
                    {"kind": "per_item", "group": "haircut", "amount": 10}]), owner)

    claims = json.dumps({
        "sub": str(owner), "role": "authenticated", "aud": "authenticated",
        "app_metadata": {"org_id": str(org["org_id"]), "branch_id": str(org["branch_id"]),
                         "role": "OWNER"},
    })
    # asyncpg infers a date parameter from the ::date cast and wants real date
    # objects, not ISO strings.
    P_FROM, P_TO = date(2026, 3, 1), date(2026, 3, 10)

    await conn.execute("SAVEPOINT probes_owner")
    try:
        await conn.execute("SET LOCAL ROLE authenticated")
        await conn.execute("SELECT set_config('request.jwt.claims', $1, true)", claims)

        print("\n-- 1. NON-REGRESSION: proration off means nothing changes --")
        # Compared against the output captured BEFORE the migration ran, not against
        # compute_payroll_core — which 034 deliberately revokes from `authenticated`, since callers
        # are supposed to go through the wrapper. Comparing to a real pre-034 baseline is the
        # stronger assertion anyway: it would catch the wrapper changing behaviour even if the core
        # were somehow altered too.
        core = BASELINE["snapshot"]
        wrapped = json.loads(await conn.fetchval(
            "SELECT public.compute_payroll($1,$2::date,$3::date)", staff, P_FROM, P_TO))
        record(core["gross_amount"] == wrapped["gross_amount"],
               "gross identical to pre-034",
               f"before={core['gross_amount']} after={wrapped['gross_amount']}")
        record(core["steps_snapshot"] == wrapped["steps_snapshot"],
               "steps byte-identical to pre-034")
        att = wrapped["anomalies"].get("attendance", {})
        record(att.get("prorated") is False and att.get("reason") == "proration_off",
               "explains WHY it did not prorate", str(att.get("reason")))

        # From here on, proration is ON for this branch.
        await conn.execute("""
            INSERT INTO public.salon_settings (branch_id, org_id, base_proration)
            VALUES ($1,$2,true)
            ON CONFLICT (branch_id) DO UPDATE SET base_proration = true
        """, org["branch_id"], org["org_id"])

        print("\n-- 2. NO attendance at all is NOT absence --")
        w = json.loads(await conn.fetchval(
            "SELECT public.compute_payroll($1,$2::date,$3::date)", staff, P_FROM, P_TO))
        att = w["anomalies"]["attendance"]
        record(att["prorated"] is False and att["reason"] == "attendance_incomplete",
               "unmarked period refuses to prorate", att["reason"])
        record(float(w["gross_amount"]) == float(core["gross_amount"]),
               "the FULL base is still paid", str(w["gross_amount"]))

        print("\n-- 3. PARTIAL attendance still pays in full --")
        await conn.execute("""
            INSERT INTO public.attendance_days
                (org_id, branch_id, user_id, work_date, status, marked_by_user_id)
            SELECT $1,$2,$3,d::date,'PRESENT',$4
              FROM generate_series('2026-03-01'::date,'2026-03-05'::date,interval '1 day') d
            ON CONFLICT (user_id, work_date) DO NOTHING
        """, org["org_id"], org["branch_id"], staff, owner)
        w = json.loads(await conn.fetchval(
            "SELECT public.compute_payroll($1,$2::date,$3::date)", staff, P_FROM, P_TO))
        att = w["anomalies"]["attendance"]
        record(att["complete"] is False and att["prorated"] is False,
               "5 of 10 days marked -> still full base",
               f"marked={att['days_marked']} unmarked={att['days_unmarked']}")
        record(float(w["gross_amount"]) == float(core["gross_amount"]), "full base paid")

        print("\n-- 4. COMPLETE attendance prorates: 8 present + 1 half + 1 absent --")
        await conn.execute("""
            INSERT INTO public.attendance_days
                (org_id, branch_id, user_id, work_date, status, marked_by_user_id)
            SELECT $1,$2,$3,d::date,'PRESENT',$4
              FROM generate_series('2026-03-06'::date,'2026-03-08'::date,interval '1 day') d
            ON CONFLICT (user_id, work_date) DO NOTHING
        """, org["org_id"], org["branch_id"], staff, owner)
        await conn.execute("""
            INSERT INTO public.attendance_days
                (org_id, branch_id, user_id, work_date, status, marked_by_user_id)
            VALUES ($1,$2,$3,'2026-03-09','HALF_DAY',$4),
                   ($1,$2,$3,'2026-03-10','ABSENT',$4)
            ON CONFLICT (user_id, work_date) DO UPDATE SET status = EXCLUDED.status
        """, org["org_id"], org["branch_id"], staff, owner)

        summary = json.loads(await conn.fetchval(
            "SELECT public.attendance_summary($1,$2::date,$3::date)", staff, P_FROM, P_TO))
        record(summary["complete"] is True, "all 10 days marked")
        record(float(summary["expected_days"]) == 10, "expected_days 10",
               str(summary["expected_days"]))
        record(float(summary["present_equivalent"]) == 8.5,
               "present_equivalent 8.5 (8 + half + absent)",
               str(summary["present_equivalent"]))

        w = json.loads(await conn.fetchval(
            "SELECT public.compute_payroll($1,$2::date,$3::date)", staff, P_FROM, P_TO))
        att = w["anomalies"]["attendance"]
        record(att["prorated"] is True, "prorated once complete")
        base_step = next(s for s in w["steps_snapshot"] if s["kind"] == "flat_base")
        record(float(base_step["amount"]) == 4250.0,
               "base 5000 × 8.5/10 = 4250", str(base_step["amount"]))
        record("days present" in base_step["formula"],
               "the payslip explains the proration", base_step["formula"])

        print("\n-- 6. COMMISSION IS NEVER PRORATED --")
        core_items = [s for s in core["steps_snapshot"] if s["kind"] != "flat_base"]
        new_items = [s for s in w["steps_snapshot"] if s["kind"] != "flat_base"]
        record([s["amount"] for s in core_items] == [s["amount"] for s in new_items],
               "per_item / percent_of_value untouched by attendance",
               f"{[s['amount'] for s in new_items]}")

        print("\n-- 5. WEEKLY_OFF leaves the denominator --")
        await conn.execute("""
            UPDATE public.attendance_days SET status='WEEKLY_OFF'
             WHERE user_id=$1 AND work_date IN ('2026-03-09','2026-03-10')
        """, staff)
        summary = json.loads(await conn.fetchval(
            "SELECT public.attendance_summary($1,$2::date,$3::date)", staff, P_FROM, P_TO))
        record(float(summary["expected_days"]) == 8 and float(summary["present_equivalent"]) == 8,
               "2 weekly offs -> 8 expected, 8 present, factor 1",
               f"expected={summary['expected_days']} present={summary['present_equivalent']}")
        w = json.loads(await conn.fetchval(
            "SELECT public.compute_payroll($1,$2::date,$3::date)", staff, P_FROM, P_TO))
        base_step = next(s for s in w["steps_snapshot"] if s["kind"] == "flat_base")
        record(float(base_step["amount"]) == 5000.0,
               "a week off does not cut the base", str(base_step["amount"]))

        print("\n-- 7. PAID_LEAVE pays, UNPAID_LEAVE does not --")
        await conn.execute("""
            UPDATE public.attendance_days SET status='PAID_LEAVE'
             WHERE user_id=$1 AND work_date='2026-03-09'
        """, staff)
        await conn.execute("""
            UPDATE public.attendance_days SET status='UNPAID_LEAVE'
             WHERE user_id=$1 AND work_date='2026-03-10'
        """, staff)
        summary = json.loads(await conn.fetchval(
            "SELECT public.attendance_summary($1,$2::date,$3::date)", staff, P_FROM, P_TO))
        record(float(summary["expected_days"]) == 10 and float(summary["present_equivalent"]) == 9,
               "paid leave counts, unpaid does not",
               f"expected={summary['expected_days']} present={summary['present_equivalent']}")
    finally:
        await conn.execute("ROLLBACK TO SAVEPOINT probes_owner")
        await conn.execute("RESET ROLE")

    print("\n-- 8. RLS --")
    staff_claims = json.dumps({
        "sub": str(staff), "role": "authenticated", "aud": "authenticated",
        "app_metadata": {"org_id": str(org["org_id"]), "branch_id": str(org["branch_id"]),
                         "role": "STAFF"},
    })
    await conn.execute("SAVEPOINT probes_rls")
    try:
        await conn.execute("SET LOCAL ROLE authenticated")
        await conn.execute("SELECT set_config('request.jwt.claims', $1, true)", claims)
        await conn.execute("""
            INSERT INTO public.attendance_days
                (org_id, branch_id, user_id, work_date, status, marked_by_user_id)
            VALUES ($1,$2,$3,'2026-02-02','PRESENT',$4)
        """, org["org_id"], org["branch_id"], staff, owner)
        await conn.execute("""
            INSERT INTO public.attendance_days
                (org_id, branch_id, user_id, work_date, status, marked_by_user_id)
            VALUES ($1,$2,$3,'2026-02-02','PRESENT',$3)
        """, org["org_id"], org["branch_id"], owner)

        await conn.execute("SELECT set_config('request.jwt.claims', $1, true)", staff_claims)
        mine = await conn.fetchval(
            "SELECT count(*) FROM public.attendance_days WHERE work_date='2026-02-02'")
        record(mine == 1,
               "a staff member sees their OWN day and not a colleague's", f"rows={mine}")

        await expect_raise(
            conn, "a staff member cannot mark attendance",
            "new row violates row-level security",
            "INSERT INTO public.attendance_days"
            " (org_id, branch_id, user_id, work_date, status, marked_by_user_id)"
            " VALUES ($1,$2,$3,'2026-02-03','PRESENT',$3) RETURNING id",
            org["org_id"], org["branch_id"], staff)
    finally:
        await conn.execute("ROLLBACK TO SAVEPOINT probes_rls")
        await conn.execute("RESET ROLE")


async def main(do_apply: bool) -> None:
    sql = MIGRATION.read_text(encoding="utf-8")
    conn = await asyncpg.connect(load_dsn(), statement_cache_size=0)
    try:
        tx = conn.transaction()
        await tx.start()
        committed = False
        try:
            await capture_baseline(conn)
            print(f"applying 034 ({'APPLY' if do_apply else 'dry run'})...")
            await conn.execute(sql)
            print("  DDL applied cleanly\n")
            print("-- objects --")
            for label, check in OBJECTS:
                try:
                    record(bool(await conn.fetchval(check)), label)
                except Exception as exc:  # noqa: BLE001
                    record(False, label, f"{type(exc).__name__}: {exc}")

            await conn.execute("SAVEPOINT probes")
            try:
                await run_probes(conn)
            finally:
                await conn.execute("ROLLBACK TO SAVEPOINT probes")
                print("\n  (probe rows discarded)")

            if do_apply and not failures:
                await tx.commit()
                committed = True
                print("\n*** COMMITTED ***")
        finally:
            if not committed:
                await tx.rollback()
                print("\nROLLED BACK — database unchanged")
    finally:
        await conn.close()

    print("\n" + "=" * 62)
    if failures:
        print(f"{len(failures)} FAILURE(S): " + "; ".join(failures))
        sys.exit(1)
    print("ALL CHECKS PASSED" + ("  — migration is live" if do_apply else "  — dry run only"))


if __name__ == "__main__":
    asyncio.run(main("--apply" in sys.argv))
