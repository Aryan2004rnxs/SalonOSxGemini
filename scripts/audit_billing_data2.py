"""Read-only follow-up audit. Same safety posture as audit_billing_data.py."""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import asyncpg

ROOT = Path(__file__).resolve().parent.parent


def load_dsn() -> str:
    for raw in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            if k.strip() in ("AI_DATABASE_URL", "CONNECTION_STRING"):
                return v.strip().strip('"').strip("'")
    sys.exit("FATAL: CONNECTION_STRING not in .env")


QUERIES: list[tuple[str, str]] = [
    ("A1 attendance_logs shape", """
        SELECT column_name, data_type, is_nullable, column_default
          FROM information_schema.columns
         WHERE table_schema='public' AND table_name='attendance_logs'
         ORDER BY ordinal_position
    """),
    ("A2 attendance_logs usage", """
        SELECT count(*) AS rows FROM public.attendance_logs
    """),
    ("A3 memberships.base_salary in use?", """
        SELECT count(*) AS members,
               count(*) FILTER (WHERE COALESCE(base_salary,0) <> 0) AS with_base_salary,
               COALESCE(max(base_salary),0) AS max_base
          FROM public.memberships
    """),
    ("A4 Sayali specifically", """
        SELECT o.name AS org,
               (SELECT count(*) FROM public.memberships m WHERE m.org_id=o.id AND m.is_active) AS active_members,
               (SELECT count(*) FROM public.invoices i WHERE i.org_id=o.id) AS invoices,
               (SELECT count(*) FROM public.invoice_line_items li
                  JOIN public.invoices i2 ON i2.id=li.invoice_id WHERE i2.org_id=o.id) AS line_items,
               (SELECT count(*) FROM public.catalog_items c WHERE c.org_id=o.id AND c.is_active) AS active_services,
               (SELECT count(*) FROM public.customers cu WHERE cu.org_id=o.id) AS customers,
               (SELECT count(*) FROM public.invoices i3
                  WHERE i3.org_id=o.id AND COALESCE(i3.discount_amount,0)<>0) AS discounted_bills
          FROM public.organizations o
         WHERE o.name ILIKE '%sayali%'
    """),
    ("A5 catalog size per org (search-bar decision)", """
        SELECT o.name AS org, count(c.id) AS services,
               count(DISTINCT c.category) AS categories
          FROM public.organizations o
          LEFT JOIN public.catalog_items c ON c.org_id=o.id AND c.is_active
         GROUP BY o.name HAVING count(c.id) > 0 ORDER BY services DESC
    """),
    ("A6 payments vs invoice totals (reconciliation gap)", """
        SELECT i.status,
               count(DISTINCT i.id) AS invoices,
               COALESCE(sum(DISTINCT_total),0) AS invoice_total,
               COALESCE(sum(p.amount),0) AS payments_total
          FROM public.invoices i
          LEFT JOIN LATERAL (SELECT i.total_amount AS DISTINCT_total) x ON true
          LEFT JOIN public.invoice_payments p ON p.invoice_id = i.id
         GROUP BY i.status ORDER BY 1
    """),
    ("A7 categories present on catalog?", """
        SELECT COALESCE(category,'(null)') AS category, count(*) AS n
          FROM public.catalog_items WHERE is_active
         GROUP BY category ORDER BY n DESC LIMIT 25
    """),
    ("A8 the one salary rule that exists", """
        SELECT r.effective_from, r.rules, r.note IS NOT NULL AS has_note, o.name AS org
          FROM public.staff_salary_rules r
          JOIN public.organizations o ON o.id = r.org_id
    """),
    ("A9 lines per invoice distribution", """
        SELECT lines_on_bill, count(*) AS invoices FROM (
          SELECT i.id, count(li.id) AS lines_on_bill
            FROM public.invoices i LEFT JOIN public.invoice_line_items li ON li.invoice_id=i.id
           GROUP BY i.id) t
        GROUP BY lines_on_bill ORDER BY lines_on_bill
    """),
    ("A10 invoice_payments shape (split payments?)", """
        SELECT count(*) AS payment_rows, count(DISTINCT invoice_id) AS invoices_paid
          FROM public.invoice_payments
    """),
]


async def main() -> None:
    conn = await asyncpg.connect(load_dsn(), statement_cache_size=0)
    try:
        await conn.execute("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
        for label, sql in QUERIES:
            print("=" * 78)
            print(label)
            print("-" * 78)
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
        print("=" * 78)
    finally:
        await conn.close()


if __name__ == "__main__":
    asyncio.run(main())
