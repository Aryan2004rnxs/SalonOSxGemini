"""Read-only production audit — grounds the payroll/discount/commission redesign in real data.

Every query runs inside an explicit `BEGIN READ ONLY` transaction, so this
physically cannot write, even by mistake. Nothing here selects a customer name,
a phone number, or any other PII — only counts, sums and shapes.

Run:  python scripts/audit_billing_data.py
Reads CONNECTION_STRING from the repo-root .env (same as scripts/verify_ai_access.mjs).
"""
from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path

import asyncpg

ROOT = Path(__file__).resolve().parent.parent


def load_dsn() -> str:
    env = ROOT / ".env"
    if not env.exists():
        sys.exit("FATAL: repo-root .env not found")
    for raw in env.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        if key.strip() in ("AI_DATABASE_URL", "CONNECTION_STRING"):
            return val.strip().strip('"').strip("'")
    sys.exit("FATAL: CONNECTION_STRING not in .env")


# (label, sql) — each runs independently so one failure never aborts the audit.
QUERIES: list[tuple[str, str]] = [
    ("orgs / branches / plan", """
        SELECT o.name AS org, b.name AS branch, b.plan_code,
               (SELECT count(*) FROM public.memberships m WHERE m.org_id = o.id) AS members
          FROM public.organizations o
          LEFT JOIN public.branches b ON b.org_id = o.id
         ORDER BY o.name
    """),
    ("data volume", """
        SELECT
          (SELECT count(*) FROM public.invoices)            AS invoices,
          (SELECT count(*) FROM public.invoice_line_items)  AS line_items,
          (SELECT count(*) FROM public.customers)           AS customers,
          (SELECT count(*) FROM public.catalog_items)       AS catalog_items,
          (SELECT count(*) FROM public.users)               AS users
    """),
    ("invoice status mix", """
        SELECT status, count(*) AS n, sum(total_amount) AS total
          FROM public.invoices GROUP BY status ORDER BY n DESC
    """),
    ("date span of billing", """
        SELECT min(created_at) AS first_bill, max(created_at) AS last_bill,
               count(DISTINCT date_trunc('day', created_at)) AS distinct_days
          FROM public.invoices
    """),
    ("Q1 commission_earned written?", """
        SELECT count(*) AS lines_total,
               count(*) FILTER (WHERE commission_earned <> 0) AS nonzero,
               COALESCE(sum(commission_earned), 0) AS sum_commission,
               COALESCE(max(commission_earned), 0) AS max_commission
          FROM public.invoice_line_items
    """),
    ("Q2 catalog default_commission_percent set?", """
        SELECT count(*) AS items,
               count(*) FILTER (WHERE COALESCE(default_commission_percent,0) <> 0) AS nonzero_pct,
               COALESCE(max(default_commission_percent),0) AS max_pct
          FROM public.catalog_items
    """),
    ("Q3 unit_price vs catalog price (the override exploit)", """
        SELECT count(*) AS lines_with_catalog,
               count(*) FILTER (WHERE li.unit_price <> ci.default_price) AS price_differs,
               count(*) FILTER (WHERE li.unit_price >  ci.default_price) AS priced_above,
               count(*) FILTER (WHERE li.unit_price <  ci.default_price) AS priced_below
          FROM public.invoice_line_items li
          JOIN public.catalog_items ci ON ci.id = li.catalog_item_id
    """),
    ("Q4 line-level discounts", """
        SELECT count(*) FILTER (WHERE COALESCE(line_discount_amount,0) <> 0) AS lines_discounted,
               COALESCE(sum(line_discount_amount),0) AS sum_line_discount
          FROM public.invoice_line_items
    """),
    ("Q5 bill-level discounts (the ignored column)", """
        SELECT count(*) FILTER (WHERE COALESCE(discount_amount,0) <> 0) AS invoices_discounted,
               COALESCE(sum(discount_amount),0) AS sum_bill_discount
          FROM public.invoices
    """),
    ("Q6 tax in use?", """
        SELECT count(*) FILTER (WHERE COALESCE(tax_amount,0) <> 0) AS invoices_with_tax,
               COALESCE(sum(tax_amount),0) AS sum_tax
          FROM public.invoices
    """),
    ("Q7 custom lines (no rate card)", """
        SELECT count(*) FILTER (WHERE catalog_item_id IS NULL) AS no_catalog_item,
               count(*) FILTER (WHERE staff_user_id  IS NULL) AS no_staff_attributed,
               count(*) AS total
          FROM public.invoice_line_items
    """),
    ("Q8 THE ATTRIBUTION BUG: performer vs biller", """
        SELECT count(*) AS lines,
               count(*) FILTER (WHERE li.staff_user_id = i.created_by_user_id) AS same_person,
               count(*) FILTER (WHERE li.staff_user_id <> i.created_by_user_id) AS different_person,
               count(DISTINCT li.staff_user_id) AS distinct_performers,
               count(DISTINCT i.created_by_user_id) AS distinct_billers
          FROM public.invoice_line_items li
          JOIN public.invoices i ON i.id = li.invoice_id
         WHERE li.staff_user_id IS NOT NULL
    """),
    ("Q9 multi-staff invoices (shared discount case)", """
        SELECT count(*) AS invoices_with_lines,
               count(*) FILTER (WHERE staff_count > 1) AS multi_staff_invoices,
               count(*) FILTER (WHERE staff_count > 1 AND bill_discount <> 0) AS multi_staff_AND_bill_discount
          FROM (
            SELECT i.id, COALESCE(i.discount_amount,0) AS bill_discount,
                   count(DISTINCT li.staff_user_id) AS staff_count
              FROM public.invoices i
              JOIN public.invoice_line_items li ON li.invoice_id = i.id
             GROUP BY i.id, i.discount_amount
          ) t
    """),
    ("Q10 salary rules configured?", """
        SELECT count(*) AS rule_rows, count(DISTINCT user_id) AS people_with_rules
          FROM public.staff_salary_rules
    """),
    ("Q11 catalog size (decides the search bar)", """
        SELECT type, count(*) AS n, count(*) FILTER (WHERE is_active) AS active
          FROM public.catalog_items GROUP BY type ORDER BY n DESC
    """),
    ("Q12 reconciliation: subtotal - discount + tax = total?", """
        SELECT count(*) AS invoices,
               count(*) FILTER (
                 WHERE round(COALESCE(subtotal_amount,0) - COALESCE(discount_amount,0)
                             + COALESCE(tax_amount,0), 2) <> round(total_amount, 2)
               ) AS header_mismatch
          FROM public.invoices
    """),
    ("Q13 reconciliation: sum(line_net) = subtotal?", """
        SELECT count(*) AS invoices,
               count(*) FILTER (WHERE round(line_sum,2) <> round(COALESCE(subtotal,0),2)) AS line_vs_subtotal_mismatch
          FROM (
            SELECT i.id, i.subtotal_amount AS subtotal,
                   COALESCE(sum(li.quantity * li.unit_price - COALESCE(li.line_discount_amount,0)),0) AS line_sum
              FROM public.invoices i
              LEFT JOIN public.invoice_line_items li ON li.invoice_id = i.id
             GROUP BY i.id, i.subtotal_amount
          ) t
    """),
    ("Q14 memberships: is there a base_salary column already?", """
        SELECT column_name, data_type, is_nullable, column_default
          FROM information_schema.columns
         WHERE table_schema='public' AND table_name='memberships'
         ORDER BY ordinal_position
    """),
    ("Q15 does any attendance-like table exist?", """
        SELECT table_schema, table_name
          FROM information_schema.tables
         WHERE table_name ILIKE '%attend%' OR table_name ILIKE '%shift%'
            OR table_name ILIKE '%roster%' OR table_name ILIKE '%leave%'
         ORDER BY 1,2
    """),
    ("Q16 payment method mix", """
        SELECT payment_method, count(*) AS n, COALESCE(sum(amount),0) AS total
          FROM public.invoice_payments GROUP BY payment_method ORDER BY n DESC
    """),
    ("Q17 ai schema present?", """
        SELECT count(*) AS ai_tables FROM information_schema.tables WHERE table_schema='ai'
    """),
]


async def main() -> None:
    dsn = load_dsn()
    conn = await asyncpg.connect(dsn, statement_cache_size=0)
    try:
        # Belt and braces: this session cannot write, whatever the queries say.
        await conn.execute("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
        who = await conn.fetchrow("SELECT current_user, current_database(), version()")
        print(f"connected as {who['current_user']} @ {who['current_database']}")
        print(f"{who['version'].split(',')[0]}\n")

        for label, sql in QUERIES:
            print("=" * 78)
            print(label)
            print("-" * 78)
            try:
                rows = await conn.fetch(sql)
            except Exception as exc:  # noqa: BLE001 - one bad query must not abort the audit
                print(f"  !! {type(exc).__name__}: {exc}")
                continue
            if not rows:
                print("  (no rows)")
                continue
            for r in rows:
                print("  " + " | ".join(f"{k}={v}" for k, v in dict(r).items()))
        print("=" * 78)
    finally:
        await conn.close()


if __name__ == "__main__":
    asyncio.run(main())
