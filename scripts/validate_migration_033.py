"""Validate — and optionally apply — migration 033 (payroll).

    python scripts/validate_migration_033.py            # dry run, always rolls back
    python scripts/validate_migration_033.py --apply    # commits IFF every assertion passes
    python scripts/validate_migration_033.py --verify    # read-only check of an applied 033

Same discipline as 032, for the same reason: that pass caught a paisa leak and retroactive
taxation of already-issued invoices, neither of which was visible in review. Payroll is where a
paisa leak becomes somebody's wage.

Every fixture is created inside the transaction and discarded with it. Nothing here writes to a
real salon's data.
"""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import asyncpg

ROOT = Path(__file__).resolve().parent.parent
MIGRATION = ROOT / "salon-erp-base" / "docs" / "migrations" / "033_payroll.sql"

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

failures: list[str] = []


def record(ok: bool, label: str, detail: str = "") -> None:
    print(f"  {'PASS' if ok else 'FAIL'}   {label}{(': ' + detail) if detail else ''}")
    if not ok:
        failures.append(label)


_sp_seq = 0


async def expect_raise(conn, label: str, needle: str, sql: str, *args) -> None:
    """Assert `sql` raises with `needle` in the message.

    Wrapped in its own savepoint because a caught error still leaves the transaction aborted in
    Postgres — every later statement would fail with InFailedSQLTransactionError, which reads like
    a cascade of real failures.
    """
    global _sp_seq
    _sp_seq += 1
    sp = f"sp_expect_{_sp_seq}"
    await conn.execute(f"SAVEPOINT {sp}")
    try:
        await conn.fetchval(sql, *args)
        record(False, label, "no exception was raised")
    except asyncpg.exceptions.PostgresError as exc:
        first = str(exc).split("\n")[0]
        record(needle in str(exc), label, first[:70])
    finally:
        await conn.execute(f"ROLLBACK TO SAVEPOINT {sp}")


def load_dsn() -> str:
    for raw in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            if k.strip() in ("AI_DATABASE_URL", "CONNECTION_STRING"):
                return v.strip().strip('"').strip("'")
    sys.exit("FATAL: CONNECTION_STRING not in .env")


OBJECTS = [
    ("table payroll_runs", "SELECT to_regclass('public.payroll_runs') IS NOT NULL"),
    ("fn get_salary_rule_segments",
     "SELECT to_regprocedure('public.get_salary_rule_segments(uuid,date,date)') IS NOT NULL"),
    ("fn evaluate_salary_rules",
     "SELECT to_regprocedure('public.evaluate_salary_rules(jsonb,jsonb)') IS NOT NULL"),
    ("fn compute_payroll",
     "SELECT to_regprocedure('public.compute_payroll(uuid,date,date)') IS NOT NULL"),
    ("fn create_payroll_draft",
     "SELECT to_regprocedure('public.create_payroll_draft(uuid,date,date)') IS NOT NULL"),
    ("fn set_payroll_adjustments",
     "SELECT to_regprocedure('public.set_payroll_adjustments(uuid,jsonb)') IS NOT NULL"),
    ("fn finalise_payroll_run",
     "SELECT to_regprocedure('public.finalise_payroll_run(uuid,boolean)') IS NOT NULL"),
    ("fn payroll_coverage",
     "SELECT to_regprocedure('public.payroll_coverage(date,date)') IS NOT NULL"),
    ("fn payroll_conflicts_for_rule",
     "SELECT to_regprocedure('public.payroll_conflicts_for_rule(uuid,date)') IS NOT NULL"),
    ("RLS enabled on payroll_runs",
     "SELECT relrowsecurity FROM pg_class WHERE oid='public.payroll_runs'::regclass"),
    ("4 RLS policies present",
     "SELECT count(*) = 4 FROM pg_policies WHERE tablename='payroll_runs'"),
    ("overlap prevented (constraint OR trigger)", """
        SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='payroll_runs_no_overlap')
            OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='trg_payroll_no_overlap')
    """),
    ("nothing outside payroll was modified", """
        -- 033 is additive. If it ever starts replacing an existing function this catches it:
        -- create_walkin_bill must still be the version 032 left behind.
        SELECT position('commission_earned' in pg_get_functiondef(
                 'public.create_walkin_bill(uuid,jsonb,jsonb,numeric,uuid)'::regprocedure)) = 0
    """),
]

# doc 07 §6's worked example, shared with test_compute.py / test_salary.py / salary.ts.
VECTOR_RULES = json.dumps([
    {"kind": "flat_base", "amount": 2000},
    {"kind": "per_item", "group": "haircut", "amount": 20},
    {"kind": "percent_of_value", "group": "facial", "percent": 50},
])
VECTOR_LINES = json.dumps([
    {"item_name": "Haircut", "quantity": 14, "value": 7000},
    {"item_name": "Gold Facial", "quantity": 4, "value": 6400},
])


async def pure_arithmetic(conn) -> None:
    print("\n-- the shared fixture: four implementations, one number --")
    res = await conn.fetchval("SELECT public.evaluate_salary_rules($1::jsonb, $2::jsonb)",
                              VECTOR_RULES, VECTOR_LINES)
    got = json.loads(res)
    record(str(got["total"]) == "5480.00" or float(got["total"]) == 5480.0,
           "Rs.5,480 vector matches test_compute / test_salary / salary.ts",
           f"total={got['total']}")
    by_kind = {s["kind"]: s["amount"] for s in got["steps"]}
    record(float(by_kind["flat_base"]) == 2000, "flat_base step", str(by_kind["flat_base"]))
    record(float(by_kind["per_item"]) == 280, "per_item = 20 x 14", str(by_kind["per_item"]))
    record(float(by_kind["percent_of_value"]) == 3200, "percent_of_value = 50% of 6400",
           str(by_kind["percent_of_value"]))

    print("\n-- substring group matching, same as salary.py:_tag_rows --")
    res = await conn.fetchval(
        "SELECT public.evaluate_salary_rules($1::jsonb, $2::jsonb)",
        json.dumps([{"kind": "per_item", "group": "haircut", "amount": 10}]),
        json.dumps([
            {"item_name": "Haircut", "quantity": 1, "value": 100},
            {"item_name": "Kids Haircut", "quantity": 2, "value": 150},
            {"item_name": "haircut + wash", "quantity": 1, "value": 200},
            {"item_name": "Beard Trim", "quantity": 5, "value": 500},
        ]))
    got = json.loads(res)
    record(float(got["total"]) == 40, "'haircut' catches Haircut/Kids Haircut/haircut + wash "
                                     "but not Beard Trim", f"total={got['total']} (want 40)")

    print("\n-- a group with regex/LIKE metacharacters is not a pattern --")
    res = await conn.fetchval(
        "SELECT public.evaluate_salary_rules($1::jsonb, $2::jsonb)",
        json.dumps([{"kind": "per_item", "group": "50% off", "amount": 5}]),
        json.dumps([{"item_name": "Wash 50% off deal", "quantity": 3, "value": 300},
                    {"item_name": "Anything", "quantity": 9, "value": 900}]))
    got = json.loads(res)
    record(float(got["total"]) == 15, "'50% off' matched literally, not as a wildcard",
           f"total={got['total']} (want 15)")

    print("\n-- no rule is NOT zero --")
    res = json.loads(await conn.fetchval(
        "SELECT public.evaluate_salary_rules('[]'::jsonb, $1::jsonb)", VECTOR_LINES))
    record(res["total"] is None, "empty rules -> total NULL, never 0", f"total={res['total']}")

    print("\n-- an unknown rule kind raises rather than being skipped --")
    await expect_raise(
        conn, "unknown kind raises", "UNSUPPORTED RULE KIND",
        "SELECT public.evaluate_salary_rules($1::jsonb, '[]'::jsonb)",
        json.dumps([{"kind": "bonus", "amount": 100}]))


async def run_probes(conn) -> None:
    await pure_arithmetic(conn)

    org = await conn.fetchrow("""
        SELECT o.id AS org_id, o.name, b.id AS branch_id
          FROM public.organizations o JOIN public.branches b ON b.org_id = o.id
         WHERE o.name ILIKE '%Fantastic%' LIMIT 1
    """)
    if org is None:
        print("\n  ....   Fantastic HairSalon not found; stateful probes skipped")
        return
    owner = await conn.fetchval("""
        SELECT m.user_id FROM public.memberships m
         WHERE m.org_id=$1 AND m.is_active AND m.role='OWNER' LIMIT 1
    """, org["org_id"])
    staff = await conn.fetchval("""
        SELECT m.user_id FROM public.memberships m
         WHERE m.org_id=$1 AND m.is_active AND m.role <> 'OWNER' LIMIT 1
    """, org["org_id"])
    if owner is None or staff is None:
        print("\n  ....   need an owner and a staff member; stateful probes skipped")
        return

    claims = json.dumps({
        "sub": str(owner), "role": "authenticated", "aud": "authenticated",
        "app_metadata": {"org_id": str(org["org_id"]), "branch_id": str(org["branch_id"]),
                         "role": "OWNER"},
    })
    staff_claims = json.dumps({
        "sub": str(staff), "role": "authenticated", "aud": "authenticated",
        "app_metadata": {"org_id": str(org["org_id"]), "branch_id": str(org["branch_id"]),
                         "role": "STAFF"},
    })

    # ── Mid-period raise splits the period ───────────────────────────────────────────
    print("\n-- a mid-period raise splits the period --")
    await conn.execute("""
        INSERT INTO public.staff_salary_rules
            (org_id, branch_id, user_id, rules, effective_from, created_by_user_id)
        VALUES ($1,$2,$3,$4::jsonb,'2026-06-01',$5),
               ($1,$2,$3,$6::jsonb,'2026-06-15',$5)
        ON CONFLICT DO NOTHING
    """, org["org_id"], org["branch_id"], staff,
        json.dumps([{"kind": "per_item", "group": "haircut", "amount": 20}]), owner,
        json.dumps([{"kind": "per_item", "group": "haircut", "amount": 25}]))

    # A June service the rule group ("haircut") does NOT cover, so the unmatched-work gate has
    # something to catch. This is Rio's real live shape — a rule for haircuts and a Beard Trim on
    # the bill — reproduced at a date this test controls.
    # invoices.id has no DEFAULT — which is why create_walkin_bill takes p_invoice_id from the
    # app (029: an id the client generates is what makes a retry idempotent).
    inv = await conn.fetchval(
        "INSERT INTO public.invoices (id, org_id, branch_id, subtotal_amount, discount_amount,"
        " tax_amount, total_amount, status, created_by_user_id, created_at)"
        " VALUES (gen_random_uuid(),$1,$2,100,0,0,100,'COMPLETED',$3,'2026-06-10 10:00:00+05:30')"
        " RETURNING id",
        org["org_id"], org["branch_id"], owner)
    await conn.execute(
        "INSERT INTO public.invoice_line_items (invoice_id, item_name, staff_user_id,"
        " quantity, unit_price, created_at)"
        " VALUES ($1,'Beard Trim',$2,1,100,'2026-06-10 10:00:00+05:30')",
        inv, staff)

    segs = await conn.fetch(
        "SELECT * FROM public.get_salary_rule_segments($1,'2026-06-01','2026-06-30')", staff)
    record(len(segs) == 2, "two segments for one raise", f"{len(segs)} segment(s)")
    if len(segs) == 2:
        record(str(segs[0]["segment_from"]) == "2026-06-01"
               and str(segs[0]["segment_to"]) == "2026-06-14",
               "first span is 1-14 June",
               f"{segs[0]['segment_from']}..{segs[0]['segment_to']}")
        record(str(segs[1]["segment_from"]) == "2026-06-15"
               and str(segs[1]["segment_to"]) == "2026-06-30",
               "second span is 15-30 June",
               f"{segs[1]['segment_from']}..{segs[1]['segment_to']}")

    print("\n-- a period with no rule change is one segment --")
    segs = await conn.fetch(
        "SELECT * FROM public.get_salary_rule_segments($1,'2026-07-01','2026-07-31')", staff)
    record(len(segs) == 1, "one span when nothing changed", f"{len(segs)} segment(s)")

    # ── As the owner, under RLS ───────────────────────────────────────────────────────
    await conn.execute("SAVEPOINT as_owner")
    try:
        await conn.execute("SET LOCAL ROLE authenticated")
        await conn.execute("SELECT set_config('request.jwt.claims', $1, true)", claims)

        print("\n-- compute_payroll never returns a figure it cannot derive --")
        snap = json.loads(await conn.fetchval(
            "SELECT public.compute_payroll($1,'2026-07-01','2026-07-31')", staff))
        record(snap["has_rule"] is True, "has_rule true when a rule exists")
        record(snap["gross_amount"] is not None, "gross computed", str(snap["gross_amount"]))

        print("\n-- a person with no rule at all --")
        norule = await conn.fetchval("""
            SELECT m.user_id FROM public.memberships m
             WHERE m.org_id=$1 AND m.is_active AND m.role <> 'OWNER'
               AND NOT EXISTS (SELECT 1 FROM public.staff_salary_rules r WHERE r.user_id=m.user_id)
             LIMIT 1
        """, org["org_id"])
        if norule is None:
            print("  ....   everyone here has a rule; skipped")
        else:
            snap2 = json.loads(await conn.fetchval(
                "SELECT public.compute_payroll($1,'2026-07-01','2026-07-31')", norule))
            record(snap2["has_rule"] is False and snap2["gross_amount"] is None,
                   "no rule -> has_rule false, gross NULL (not 0)",
                   f"gross={snap2['gross_amount']}")

        print("\n-- draft, adjust, finalise --")
        run_id = await conn.fetchval(
            "SELECT public.create_payroll_draft($1,'2026-06-01','2026-06-30')", staff)
        record(run_id is not None, "draft created")

        row = await conn.fetchrow(
            "SELECT status, gross_amount, net_amount, anomalies FROM public.payroll_runs WHERE id=$1",
            run_id)
        record(row["status"] == "DRAFT", "status DRAFT")
        record(float(row["net_amount"]) == float(row["gross_amount"]),
               "net = gross before adjustments")
        anomalies = json.loads(row["anomalies"])
        record(anomalies.get("unmatched_count") == 1,
               "the Beard Trim is flagged as work no rule covered",
               f"unmatched_count={anomalies.get('unmatched_count')}")
        record(float(anomalies.get("unmatched_value") or 0) == 100.0,
               "unmatched value is the Rs.100 that earned nothing",
               str(anomalies.get("unmatched_value")))

        total = await conn.fetchval(
            "SELECT public.set_payroll_adjustments($1,$2::jsonb)", run_id,
            json.dumps([
                {"kind": "BONUS", "label": "Diwali bonus", "amount": 100},
                {"kind": "DEDUCTION", "label": "Late arrival", "amount": 50},
                {"kind": "ADVANCE", "label": "Advance taken 5 Jun", "amount": 200},
            ]))
        record(float(total) == -150.0, "BONUS +, DEDUCTION -, ADVANCE - -> +100-50-200",
               f"{total} (want -150)")

        print("\n-- a typed sign cannot invert an adjustment's meaning --")
        total2 = await conn.fetchval(
            "SELECT public.set_payroll_adjustments($1,$2::jsonb)", run_id,
            json.dumps([{"kind": "DEDUCTION", "label": "Late", "amount": -50}]))
        record(float(total2) == -50.0, "DEDUCTION -50 still deducts 50", f"{total2}")

        print("\n-- an unlabelled adjustment is refused --")
        await conn.execute("SAVEPOINT nolabel")
        try:
            await conn.fetchval("SELECT public.set_payroll_adjustments($1,$2::jsonb)", run_id,
                                json.dumps([{"kind": "BONUS", "label": "  ", "amount": 10}]))
            record(False, "unlabelled adjustment refused", "accepted")
        except asyncpg.exceptions.PostgresError as exc:
            record("needs a label" in str(exc), "unlabelled adjustment refused",
                   str(exc).split("\n")[0][:60])
        finally:
            await conn.execute("ROLLBACK TO SAVEPOINT nolabel")

        print("\n-- unmatched work blocks finalise until acknowledged --")
        anom = json.loads(await conn.fetchval(
            "SELECT anomalies FROM public.payroll_runs WHERE id=$1", run_id))
        unmatched = anom.get("unmatched_count", 0)
        if unmatched > 0:
            await expect_raise(
                conn, "unmatched work blocks finalise", "UNMATCHED WORK",
                "SELECT public.finalise_payroll_run($1)", run_id)
            await conn.fetchval("SELECT public.finalise_payroll_run($1, true)", run_id)
            record(True, "finalise succeeds once acknowledged",
                   f"unmatched_count was {unmatched}")
        else:
            await conn.fetchval("SELECT public.finalise_payroll_run($1)", run_id)
            record(True, "finalise allowed (nothing unmatched)")

        st = await conn.fetchval("SELECT status FROM public.payroll_runs WHERE id=$1", run_id)
        record(st == "FINALISED", "status FINALISED", str(st))

        print("\n-- a published payslip is immutable --")
        await conn.execute("SAVEPOINT imm")
        try:
            await conn.fetchval("SELECT public.set_payroll_adjustments($1,'[]'::jsonb)", run_id)
            record(False, "adjusting a finalised run refused", "accepted")
        except asyncpg.exceptions.PostgresError as exc:
            record("ALREADY FINALISED" in str(exc), "adjusting a finalised run refused",
                   str(exc).split("\n")[0][:60])
        finally:
            await conn.execute("ROLLBACK TO SAVEPOINT imm")

        print("\n-- overlap is impossible --")
        await conn.execute("SAVEPOINT ovl")
        try:
            await conn.fetchval(
                "SELECT public.create_payroll_draft($1,'2026-06-10','2026-06-20')", staff)
            record(False, "overlapping range refused", "a draft was created")
        except asyncpg.exceptions.PostgresError as exc:
            record("ALREADY PAID FOR" in str(exc), "overlapping range refused up front",
                   str(exc).split("\n")[0][:60])
        finally:
            await conn.execute("ROLLBACK TO SAVEPOINT ovl")

        print("\n-- an open period cannot be finalised --")
        await conn.execute("SAVEPOINT openp")
        try:
            today_run = await conn.fetchval(
                "SELECT public.create_payroll_draft($1, (now()::date - 3), (now()::date + 3))",
                staff)
            await conn.fetchval("SELECT public.finalise_payroll_run($1, true)", today_run)
            record(False, "open period refused", "it was finalised")
        except asyncpg.exceptions.PostgresError as exc:
            record("PERIOD NOT CLOSED" in str(exc), "open period refused",
                   str(exc).split("\n")[0][:60])
        finally:
            await conn.execute("ROLLBACK TO SAVEPOINT openp")

        print("\n-- mark paid only after publishing --")
        await conn.fetchval("SELECT public.mark_payroll_paid($1)", run_id)
        st = await conn.fetchval("SELECT status FROM public.payroll_runs WHERE id=$1", run_id)
        record(st == "PAID", "status PAID", str(st))

        print("\n-- coverage --")
        cov = await conn.fetch(
            "SELECT * FROM public.payroll_coverage('2026-06-01','2026-06-30')")
        me = [c for c in cov if c["user_id"] == staff]
        record(bool(me), "the staff member appears in coverage")
        if me:
            record(me[0]["uncovered_days"] == 0,
                   "June fully covered after finalising 1-30",
                   f"uncovered_days={me[0]['uncovered_days']}")
        record(all(c["role"] != "OWNER" for c in cov),
               "the owner is excluded from coverage (draws profit, not salary)")

        print("\n-- a rule change that would touch a paid payslip is reported --")
        conflicts = await conn.fetch(
            "SELECT * FROM public.payroll_conflicts_for_rule($1,'2026-06-05')", staff)
        record(len(conflicts) >= 1, "conflict reported for a backdated rule",
               f"{len(conflicts)} run(s)")
    finally:
        await conn.execute("ROLLBACK TO SAVEPOINT as_owner")
        await conn.execute("RESET ROLE")

    # ── As the staff member: a DRAFT must be invisible ────────────────────────────────
    print("\n-- a staff member cannot see a DRAFT of their own payslip --")
    await conn.execute("SAVEPOINT as_staff")
    try:
        await conn.execute("SET LOCAL ROLE authenticated")
        await conn.execute("SELECT set_config('request.jwt.claims', $1, true)", claims)
        draft_id = await conn.fetchval(
            "SELECT public.create_payroll_draft($1,'2026-07-01','2026-07-31')", staff)
        await conn.execute("SELECT set_config('request.jwt.claims', $1, true)", staff_claims)
        seen = await conn.fetchval(
            "SELECT count(*) FROM public.payroll_runs WHERE id=$1", draft_id)
        record(seen == 0, "DRAFT invisible to the person it is about", f"rows={seen}")

        await conn.execute("SELECT set_config('request.jwt.claims', $1, true)", claims)
        await conn.fetchval("SELECT public.finalise_payroll_run($1, true)", draft_id)
        await conn.execute("SELECT set_config('request.jwt.claims', $1, true)", staff_claims)
        seen = await conn.fetchval(
            "SELECT count(*) FROM public.payroll_runs WHERE id=$1", draft_id)
        record(seen == 1, "FINALISED visible to the person it is about", f"rows={seen}")

        print("\n-- a staff member cannot create or publish payroll --")
        await conn.execute("SAVEPOINT staffwrite")
        try:
            await conn.fetchval(
                "SELECT public.create_payroll_draft($1,'2026-07-01','2026-07-31')", staff)
            record(False, "staff refused payroll creation", "accepted")
        except asyncpg.exceptions.PostgresError as exc:
            record("ACCESS DENIED" in str(exc), "staff refused payroll creation",
                   str(exc).split("\n")[0][:60])
        finally:
            await conn.execute("ROLLBACK TO SAVEPOINT staffwrite")
    finally:
        await conn.execute("ROLLBACK TO SAVEPOINT as_staff")
        await conn.execute("RESET ROLE")


async def verify_only() -> None:
    conn = await asyncpg.connect(load_dsn(), statement_cache_size=0)
    try:
        # READ ONLY at the session level, then an explicit transaction — expect_raise() needs
        # savepoints, and outside a transaction block asyncpg autocommits each statement so
        # SAVEPOINT is a syntax error. Read-only means the rollback is a formality.
        await conn.execute("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
        tx = conn.transaction()
        await tx.start()
        try:
            print("-- objects created --")
            for label, sql in OBJECTS:
                try:
                    record(bool(await conn.fetchval(sql)), label)
                except Exception as exc:  # noqa: BLE001
                    record(False, label, f"{type(exc).__name__}: {exc}")
            print("\n-- pure arithmetic against the shared fixture --")
            await pure_arithmetic(conn)
        finally:
            await tx.rollback()
    finally:
        await conn.close()
    print("\n" + "=" * 62)
    if failures:
        print(f"{len(failures)} FAILURE(S): " + "; ".join(failures))
        sys.exit(1)
    print("033 IS CORRECTLY APPLIED")


async def main(do_apply: bool) -> None:
    sql = MIGRATION.read_text(encoding="utf-8")
    conn = await asyncpg.connect(load_dsn(), statement_cache_size=0)
    try:
        tx = conn.transaction()
        await tx.start()
        committed = False
        try:
            print(f"applying 033 ({'APPLY' if do_apply else 'dry run'})...")
            await conn.execute(sql)
            print("  DDL applied cleanly")

            print("\n-- objects created --")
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
                print("\n  (all probe rows discarded)")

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
    if "--verify" in sys.argv:
        asyncio.run(verify_only())
    else:
        asyncio.run(main("--apply" in sys.argv))
