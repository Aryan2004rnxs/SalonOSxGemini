"""Validate — and optionally apply — migration 032.

    python scripts/validate_migration_032.py            # dry run, always rolls back
    python scripts/validate_migration_032.py --apply    # commits IFF every invariant passes

One script for both, deliberately: an apply path that differs from the path you tested is not
a tested apply path.

Structure inside the single transaction:

    1. apply the migration DDL
    2. run the MUTATING probes (rounding, trigger coverage, retroactive tax, the RPC) inside a
       savepoint that is ALWAYS rolled back, so their test rows never reach the real table
    3. run the read-only invariant checks against the clean, migrated state
    4. commit only with --apply and only if nothing failed; otherwise roll back

Postgres DDL is transactional, so a failed run leaves absolutely nothing behind.
"""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import asyncpg

ROOT = Path(__file__).resolve().parent.parent
MIGRATION = ROOT / "salon-erp-base" / "docs" / "migrations" / "032_tax_and_line_economics.sql"


def load_dsn() -> str:
    for raw in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            if k.strip() in ("AI_DATABASE_URL", "CONNECTION_STRING"):
                return v.strip().strip('"').strip("'")
    sys.exit("FATAL: CONNECTION_STRING not in .env")


# Read-only invariants. These run against the migrated state and gate the commit.
CHECKS: list[tuple[str, str, object]] = [
    ("header maths still reconciles", """
        SELECT count(*) FROM public.invoices
         WHERE round(COALESCE(subtotal_amount,0) - COALESCE(discount_amount,0)
                     + COALESCE(tax_amount,0), 2) <> round(total_amount, 2)
    """, 0),
    ("no invoice gained tax", """
        SELECT count(*) FROM public.invoices WHERE tax_amount <> 0
    """, 0),
    ("every invoice stamped NONE, none left NULL", """
        SELECT count(*) FROM public.invoices WHERE tax_mode IS DISTINCT FROM 'NONE'
    """, 0),
    ("no line gained tax", """
        SELECT count(*) FROM public.invoice_line_items WHERE tax_amount <> 0 OR tax_rate_pct <> 0
    """, 0),
    ("APPORTIONMENT: shares sum to bill discount", """
        SELECT count(*) FROM (
          SELECT i.id FROM public.invoices i
            JOIN public.invoice_line_items li ON li.invoice_id = i.id
           GROUP BY i.id, i.discount_amount
          HAVING round(SUM(li.bill_discount_share),2) <> round(COALESCE(i.discount_amount,0),2)
        ) t
    """, 0),
    ("taxable_value sums to subtotal - discount", """
        SELECT count(*) FROM (
          SELECT i.id FROM public.invoices i
            JOIN public.invoice_line_items li ON li.invoice_id = i.id
           GROUP BY i.id, i.subtotal_amount, i.discount_amount
          HAVING round(SUM(li.taxable_value),2)
                 <> round(COALESCE(i.subtotal_amount,0) - COALESCE(i.discount_amount,0),2)
        ) t
    """, 0),
    ("backfill reached the 14 discounted invoices", """
        SELECT count(DISTINCT invoice_id) FROM public.invoice_line_items
         WHERE bill_discount_share <> 0
    """, 14),
    ("line_economics returns every line", """
        SELECT count(*) FROM public.line_economics
    """, 113),
    ("commission_base defaults to rate card, untaxed", """
        SELECT count(*) FROM public.line_economics WHERE commission_base <> rate_card_value
    """, 0),
    ("price_deviates finds the 2 known rows", """
        SELECT count(*) FROM public.line_economics WHERE price_deviates
    """, 2),
    ("is_custom_line finds the 6 known rows", """
        SELECT count(*) FROM public.line_economics WHERE is_custom_line
    """, 6),
    ("commission_earned still all zero", """
        SELECT count(*) FROM public.invoice_line_items WHERE commission_earned <> 0
    """, 0),
]

failures: list[str] = []


def record(ok: bool, label: str, detail: str = "") -> None:
    print(f"  {'PASS' if ok else 'FAIL'}   {label}{(': ' + detail) if detail else ''}")
    if not ok:
        failures.append(label)


async def run_probes(conn) -> None:
    """Mutating tests. Caller wraps these in a savepoint that is always rolled back."""
    print("\n-- rounding property (whole-paise largest remainder) --")
    target = await conn.fetchrow("""
        SELECT i.id, i.subtotal_amount, count(li.id) AS n FROM public.invoices i
          JOIN public.invoice_line_items li ON li.invoice_id = i.id
         GROUP BY i.id, i.subtotal_amount HAVING count(li.id) >= 3 LIMIT 1
    """)
    if target is None:
        print("  ....   no invoice with 3+ lines; skipped")
    else:
        for disc in (1, 7, 20, 99, 100, 333):
            if disc > float(target["subtotal_amount"]):
                continue
            await conn.execute(
                "UPDATE public.invoices SET discount_amount=$2 WHERE id=$1", target["id"], disc)
            shared = await conn.fetchval(
                "SELECT round(SUM(bill_discount_share),2) FROM public.invoice_line_items"
                " WHERE invoice_id=$1", target["id"])
            record(float(shared) == float(disc),
                   f"discount {disc} over {target['n']} lines", f"shares sum {shared}")

    org = await conn.fetchrow("""
        SELECT o.id AS org_id, b.id AS branch_id, m.user_id
          FROM public.organizations o
          JOIN public.branches b ON b.org_id=o.id
          JOIN public.memberships m ON m.org_id=o.id AND m.is_active
         WHERE o.name ILIKE '%sayali%' LIMIT 1
    """)
    if org is None:
        print("\n  ....   Sayali not found; remaining probes skipped")
        return

    print("\n-- trigger coverage: a direct insert (the NewWalkInPage pattern) --")
    await conn.execute("""
        INSERT INTO public.salon_settings (branch_id, org_id, tax_enabled)
        VALUES ($1,$2,true) ON CONFLICT (branch_id) DO UPDATE SET tax_enabled=true
    """, org["branch_id"], org["org_id"])
    inv = await conn.fetchval("SELECT gen_random_uuid()")
    await conn.execute("""
        INSERT INTO public.invoices (id, org_id, branch_id, subtotal_amount,
            discount_amount, tax_amount, total_amount, status, created_by_user_id)
        VALUES ($1,$2,$3,236.00,0,0,236.00,'COMPLETED',$4)
    """, inv, org["org_id"], org["branch_id"], org["user_id"])
    await conn.execute("""
        INSERT INTO public.invoice_line_items (invoice_id, item_name, quantity, unit_price, staff_user_id)
        VALUES ($1,'Probe Haircut',1,118.00,$2), ($1,'Probe Trim',1,118.00,$2)
    """, inv, org["user_id"])
    hdr = await conn.fetchrow(
        "SELECT tax_amount, tax_mode, total_amount FROM public.invoices WHERE id=$1", inv)
    record(float(hdr["tax_amount"]) == 36.00 and float(hdr["total_amount"]) == 236.00,
           "inclusive carve on a direct insert",
           f"tax={hdr['tax_amount']} total={hdr['total_amount']} (total must be unchanged)")

    print("\n-- retroactive tax must be impossible --")
    old = await conn.fetchval("""
        SELECT li.invoice_id FROM public.invoice_line_items li
          JOIN public.invoices i ON i.id=li.invoice_id
         WHERE i.branch_id=$1 AND i.tax_mode='NONE' AND i.id<>$2 LIMIT 1
    """, org["branch_id"], inv)
    if old is None:
        print("  ....   no pre-existing invoice on that branch; skipped")
    else:
        await conn.execute(
            "UPDATE public.invoice_line_items SET quantity=quantity WHERE invoice_id=$1", old)
        t = await conn.fetchval("SELECT tax_amount FROM public.invoices WHERE id=$1", old)
        record(float(t) == 0.0, "pre-existing invoice stayed untaxed", f"tax={t}")

    print("\n-- create_walkin_bill under injected JWT claims --")
    owner = await conn.fetchrow("""
        SELECT m.user_id FROM public.memberships m
         WHERE m.org_id=$1 AND m.is_active AND m.role='OWNER' LIMIT 1
    """, org["org_id"])
    if owner is None:
        print("  ....   no OWNER membership; skipped")
        return

    # app_metadata-nested, the shape app/db/gateway.py injects and the only one the RLS
    # helpers actually read (G1).
    claims = (
        '{"sub":"%s","role":"authenticated","aud":"authenticated",'
        '"app_metadata":{"org_id":"%s","branch_id":"%s","role":"OWNER"}}'
        % (owner["user_id"], org["org_id"], org["branch_id"])
    )
    await conn.execute("SAVEPOINT rpc_probe")
    try:
        await conn.execute("SET LOCAL ROLE authenticated")
        await conn.execute("SELECT set_config('request.jwt.claims', $1, true)", claims)

        res = await conn.fetchval("""
            SELECT public.create_walkin_bill(
              gen_random_uuid(),
              jsonb_build_array(jsonb_build_object(
                'item_name','Probe Attributed','unit_price',118,'quantity',1,
                'staff_user_id',$1::text)),
              jsonb_build_array(jsonb_build_object('payment_method','CASH','amount',118)),
              0, NULL)
        """, str(owner["user_id"]))
        record(res is not None, "RPC accepted a properly attributed line")

        comm = await conn.fetchval("""
            SELECT COALESCE(SUM(commission_earned),0) FROM public.invoice_line_items
             WHERE item_name='Probe Attributed'
        """)
        record(float(comm) == 0.0, "commission_earned not written by the RPC", f"{comm}")

        await conn.execute("SAVEPOINT orphan_probe")
        try:
            await conn.fetchval("""
                SELECT public.create_walkin_bill(
                  gen_random_uuid(),
                  jsonb_build_array(jsonb_build_object(
                    'item_name','Probe Orphan','unit_price',100,'quantity',1)),
                  jsonb_build_array(jsonb_build_object('payment_method','CASH','amount',100)),
                  0, NULL)
            """)
            record(False, "RPC refused a line with no stylist", "it was ACCEPTED")
        except asyncpg.exceptions.PostgresError as exc:
            record("needs a stylist" in str(exc), "RPC refused a line with no stylist",
                   str(exc).split("\n")[0][:80])
        finally:
            await conn.execute("ROLLBACK TO SAVEPOINT orphan_probe")
    finally:
        await conn.execute("ROLLBACK TO SAVEPOINT rpc_probe")
        await conn.execute("RESET ROLE")


# Objects the migration must have created. Checked in --verify mode, because applying the raw
# SQL by hand (in the Supabase editor, say) does not run the invariants below.
OBJECTS: list[tuple[str, str]] = [
    ("table salon_settings", "SELECT to_regclass('public.salon_settings') IS NOT NULL"),
    ("view line_economics", "SELECT to_regclass('public.line_economics') IS NOT NULL"),
    ("fn reapportion_invoice", "SELECT to_regprocedure('public.reapportion_invoice(uuid)') IS NOT NULL"),
    ("fn resolve_salon_settings", "SELECT to_regprocedure('public.resolve_salon_settings(uuid)') IS NOT NULL"),
    ("col invoices.tax_mode", """
        SELECT EXISTS (SELECT 1 FROM information_schema.columns
         WHERE table_schema='public' AND table_name='invoices' AND column_name='tax_mode')
    """),
    ("col line_items.taxable_value is GENERATED", """
        SELECT COALESCE((SELECT is_generated FROM information_schema.columns
         WHERE table_schema='public' AND table_name='invoice_line_items'
           AND column_name='taxable_value'), 'NEVER') = 'ALWAYS'
    """),
    ("col line_items.bill_discount_share", """
        SELECT EXISTS (SELECT 1 FROM information_schema.columns
         WHERE table_schema='public' AND table_name='invoice_line_items'
           AND column_name='bill_discount_share')
    """),
    ("col catalog_items.tax_rate_pct", """
        SELECT EXISTS (SELECT 1 FROM information_schema.columns
         WHERE table_schema='public' AND table_name='catalog_items' AND column_name='tax_rate_pct')
    """),
    ("4 reapportion triggers installed", """
        SELECT count(*) = 4 FROM pg_trigger
         WHERE NOT tgisinternal AND tgname LIKE 'trg_reapportion%'
    """),
    ("create_walkin_bill no longer writes commission_earned", """
        SELECT position('commission_earned' in pg_get_functiondef(
                 'public.create_walkin_bill(uuid,jsonb,jsonb,numeric,uuid)'::regprocedure)) = 0
    """),
]


async def verify_only() -> None:
    """Read-only confirmation that an already-applied 032 is in the state we expect."""
    conn = await asyncpg.connect(load_dsn(), statement_cache_size=0)
    try:
        await conn.execute("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
        print("-- objects created --")
        for label, sql in OBJECTS:
            try:
                record(bool(await conn.fetchval(sql)), label)
            except Exception as exc:  # noqa: BLE001
                record(False, label, f"{type(exc).__name__}: {exc}")

        print("\n-- invariants against live data --")
        for label, sql, expected in CHECKS:
            try:
                got = await conn.fetchval(sql)
                record(got == expected, label, f"{got} (want {expected})")
            except Exception as exc:  # noqa: BLE001
                record(False, label, f"{type(exc).__name__}: {exc}")
    finally:
        await conn.close()

    print("\n" + "=" * 62)
    if failures:
        print(f"{len(failures)} FAILURE(S): " + "; ".join(failures))
        sys.exit(1)
    print("032 IS CORRECTLY APPLIED")


async def main(do_apply: bool) -> None:
    sql = MIGRATION.read_text(encoding="utf-8")
    conn = await asyncpg.connect(load_dsn(), statement_cache_size=0)
    try:
        tx = conn.transaction()
        await tx.start()
        committed = False
        try:
            print(f"applying 032 ({'APPLY' if do_apply else 'dry run'})...")
            await conn.execute(sql)
            print("  DDL applied cleanly")

            # Mutating probes, always discarded.
            await conn.execute("SAVEPOINT probes")
            try:
                await run_probes(conn)
            finally:
                await conn.execute("ROLLBACK TO SAVEPOINT probes")
                print("\n  (probe rows discarded)")

            print("\n-- invariants against the migrated state --")
            for label, check_sql, expected in CHECKS:
                got = await conn.fetchval(check_sql)
                record(got == expected, label, f"{got} (want {expected})")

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
