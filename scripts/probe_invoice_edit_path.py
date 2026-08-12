"""Does an invoice EDIT / VOID / REFUND still behave correctly after migrations 032-034?

The concern is specific. 032's reapportion triggers guard against their own recursion with
`pg_trigger_depth() > 1`. But `auto_apply_approved_invoice_edit()` is ITSELF a trigger — so the
UPDATE/DELETE/INSERT it performs on invoices and invoice_line_items run at depth 2, and my guard
would skip them. If that is what happens, an edited invoice ends up with bill_discount_share = 0
on every line while invoices.discount_amount is unchanged, silently breaking the apportionment
invariant for exactly the invoices somebody went back and corrected.

Read-mostly: every write is inside a transaction that is rolled back.
"""
from __future__ import annotations

import asyncio
import json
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


async def main() -> None:
    conn = await asyncpg.connect(load_dsn(), statement_cache_size=0)
    try:
        print("=" * 74)
        print("1. What triggers exist on the invoice tables?")
        print("=" * 74)
        for r in await conn.fetch("""
            SELECT c.relname AS tbl, t.tgname,
                   CASE t.tgtype & 1 WHEN 1 THEN 'ROW' ELSE 'STATEMENT' END AS level,
                   CASE WHEN t.tgtype & 2 = 2 THEN 'BEFORE' ELSE 'AFTER' END AS timing
              FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
             WHERE NOT t.tgisinternal
               AND c.relname IN ('invoices','invoice_line_items','invoice_payments',
                                 'invoice_edit_requests')
             ORDER BY c.relname, t.tgname
        """):
            print(f"  {r['tbl']:<22} {r['tgname']:<42} {r['timing']} {r['level']}")

        print()
        print("=" * 74)
        print("2. Is auto_apply_approved_invoice_edit present, and is it a trigger?")
        print("=" * 74)
        fn = await conn.fetchval("""
            SELECT to_regprocedure('public.auto_apply_approved_invoice_edit()') IS NOT NULL
        """)
        print(f"  function exists: {fn}")

        print()
        print("=" * 74)
        print("3. THE TEST — edit an invoice that carries a bill-level discount")
        print("=" * 74)
        tx = conn.transaction()
        await tx.start()
        try:
            inv = await conn.fetchrow("""
                SELECT i.id, i.org_id, i.branch_id, i.discount_amount, i.subtotal_amount,
                       i.total_amount, i.created_by_user_id,
                       (SELECT count(*) FROM public.invoice_line_items li
                         WHERE li.invoice_id = i.id) AS lines,
                       (SELECT round(SUM(li.bill_discount_share),2) FROM public.invoice_line_items li
                         WHERE li.invoice_id = i.id) AS shared
                  FROM public.invoices i
                 WHERE COALESCE(i.discount_amount,0) <> 0 AND i.status='COMPLETED'
                 ORDER BY i.created_at DESC LIMIT 1
            """)
            if inv is None:
                print("  no discounted invoice to test with")
                return
            print(f"  invoice        : {inv['id']}")
            print(f"  discount       : {inv['discount_amount']}")
            print(f"  lines          : {inv['lines']}")
            print(f"  shares BEFORE  : {inv['shared']}  (should equal the discount)")

            # Simulate exactly what the edit trigger does: header update, then delete + reinsert
            # the lines. Done as separate statements at TOP level first, to prove the triggers do
            # fire when not nested.
            lines = await conn.fetch("""
                SELECT catalog_item_id, item_name, staff_user_id, quantity, unit_price,
                       line_discount_amount
                  FROM public.invoice_line_items WHERE invoice_id=$1
            """, inv["id"])

            await conn.execute("DELETE FROM public.invoice_line_items WHERE invoice_id=$1", inv["id"])
            for ln in lines:
                await conn.execute("""
                    INSERT INTO public.invoice_line_items
                        (invoice_id, catalog_item_id, item_name, staff_user_id, quantity,
                         unit_price, line_discount_amount)
                    VALUES ($1,$2,$3,$4,$5,$6,$7)
                """, inv["id"], ln["catalog_item_id"], ln["item_name"], ln["staff_user_id"],
                    ln["quantity"], ln["unit_price"], ln["line_discount_amount"])

            after_top = await conn.fetchval("""
                SELECT round(COALESCE(SUM(bill_discount_share),0),2)
                  FROM public.invoice_line_items WHERE invoice_id=$1
            """, inv["id"])
            ok_top = float(after_top) == float(inv["discount_amount"])
            print(f"  shares AFTER a TOP-LEVEL delete+reinsert: {after_top}  "
                  f"-> {'OK' if ok_top else 'BROKEN'}")

            # Now the nested case: run the same delete+reinsert from INSIDE a trigger, which is
            # what auto_apply_approved_invoice_edit is.
            await conn.execute("""
                CREATE TABLE IF NOT EXISTS _probe_edit_trigger (id serial primary key, inv uuid)
            """)
            await conn.execute("""
                CREATE OR REPLACE FUNCTION _probe_apply_edit() RETURNS TRIGGER
                LANGUAGE plpgsql AS $fn$
                DECLARE r RECORD; v_rows JSONB;
                BEGIN
                    SELECT jsonb_agg(jsonb_build_object(
                             'catalog_item_id', li.catalog_item_id, 'item_name', li.item_name,
                             'staff_user_id', li.staff_user_id, 'quantity', li.quantity,
                             'unit_price', li.unit_price,
                             'line_discount_amount', li.line_discount_amount))
                      INTO v_rows FROM public.invoice_line_items li WHERE li.invoice_id = NEW.inv;

                    DELETE FROM public.invoice_line_items WHERE invoice_id = NEW.inv;

                    INSERT INTO public.invoice_line_items
                        (invoice_id, catalog_item_id, item_name, staff_user_id, quantity,
                         unit_price, line_discount_amount)
                    SELECT NEW.inv, (x->>'catalog_item_id')::uuid, x->>'item_name',
                           (x->>'staff_user_id')::uuid, (x->>'quantity')::int,
                           (x->>'unit_price')::numeric, (x->>'line_discount_amount')::numeric
                      FROM jsonb_array_elements(v_rows) x;
                    RETURN NEW;
                END $fn$;
            """)
            await conn.execute("""
                DROP TRIGGER IF EXISTS _probe_t ON _probe_edit_trigger;
                CREATE TRIGGER _probe_t BEFORE INSERT ON _probe_edit_trigger
                    FOR EACH ROW EXECUTE FUNCTION _probe_apply_edit();
            """)
            await conn.execute("INSERT INTO _probe_edit_trigger (inv) VALUES ($1)", inv["id"])

            after_nested = await conn.fetchval("""
                SELECT round(COALESCE(SUM(bill_discount_share),0),2)
                  FROM public.invoice_line_items WHERE invoice_id=$1
            """, inv["id"])
            ok_nested = float(after_nested) == float(inv["discount_amount"])
            print(f"  shares AFTER a NESTED (in-trigger) delete+reinsert: {after_nested}  "
                  f"-> {'OK' if ok_nested else 'BROKEN'}")

            print()
            if ok_top and not ok_nested:
                print("  VERDICT: the pg_trigger_depth() guard is too broad. Reapportionment is")
                print("           skipped whenever the write comes from inside another trigger —")
                print("           which is exactly how invoice edits are applied.")
            elif ok_top and ok_nested:
                print("  VERDICT: both paths reapportion correctly. No defect.")
            else:
                print("  VERDICT: unexpected — investigate before pushing.")

            print()
            print("=" * 74)
            print("4. VOID / REFUND — a status change only")
            print("=" * 74)
            await conn.execute(
                "UPDATE public.invoices SET status='CANCELLED' WHERE id=$1", inv["id"])
            still = await conn.fetchval("""
                SELECT round(COALESCE(SUM(bill_discount_share),0),2)
                  FROM public.invoice_line_items WHERE invoice_id=$1""", inv["id"])
            tax = await conn.fetchval(
                "SELECT tax_amount FROM public.invoices WHERE id=$1", inv["id"])
            print(f"  after VOID: shares={still} tax={tax}")
            print("  (status is not a trigger column for reapportion, so nothing recomputes —")
            print("   and line_economics filters on status, so a void drops out of pay anyway)")
        finally:
            await tx.rollback()
            print("\nrolled back — database unchanged")
    finally:
        await conn.close()


if __name__ == "__main__":
    asyncio.run(main())
