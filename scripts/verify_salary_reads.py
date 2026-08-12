"""Read-only: prove the DB layer get_staff_salary depends on works under real RLS.

The unit tests stub Supabase, so they verify the composition but not that an OWNER can actually
read another person's earnings and rules on the live database. This does that, with claims
injected exactly as app/db/gateway.py injects them (app_metadata-nested — the only shape the RLS
helpers read).

Everything called here is STABLE / SELECT-only.
"""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import asyncpg

ROOT = Path(__file__).resolve().parent.parent

# The Windows console defaults to cp1252, which cannot encode the rupee sign — so a successful
# query would report as a UnicodeEncodeError from print() and look like a database failure.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def load_dsn() -> str:
    for raw in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            if k.strip() in ("AI_DATABASE_URL", "CONNECTION_STRING"):
                return v.strip().strip('"').strip("'")
    sys.exit("FATAL: CONNECTION_STRING not in .env")


async def probe_org(conn, org_name: str) -> None:
    org = await conn.fetchrow("""
        SELECT o.id AS org_id, o.name, b.id AS branch_id
          FROM public.organizations o JOIN public.branches b ON b.org_id = o.id
         WHERE o.name ILIKE $1 LIMIT 1
    """, f"%{org_name}%")
    if org is None:
        print(f"  !! {org_name} not found")
        return

    owner = await conn.fetchrow("""
        SELECT m.user_id, u.full_name FROM public.memberships m
          JOIN public.users u ON u.id = m.user_id
         WHERE m.org_id = $1 AND m.is_active AND m.role = 'OWNER' LIMIT 1
    """, org["org_id"])
    if owner is None:
        print(f"  !! {org['name']}: no active OWNER")
        return

    print(f"\n=== {org['name']} — acting as OWNER {owner['full_name']} ===")

    claims = json.dumps({
        "sub": str(owner["user_id"]),
        "role": "authenticated",
        "aud": "authenticated",
        "app_metadata": {
            "org_id": str(org["org_id"]),
            "branch_id": str(org["branch_id"]),
            "role": "OWNER",
        },
    })

    await conn.execute("SAVEPOINT probe")
    try:
        await conn.execute("SET LOCAL ROLE authenticated")
        await conn.execute("SELECT set_config('request.jwt.claims', $1, true)", claims)

        # 1. The roster the tool resolves names against.
        members = await conn.fetch("""
            SELECT m.user_id, m.role, u.full_name
              FROM public.memberships m JOIN public.users u ON u.id = m.user_id
             WHERE m.is_active ORDER BY u.full_name
        """)
        print(f"  roster readable: {len(members)} active member(s)")
        for m in members:
            print(f"    - {m['full_name']} ({m['role']})")

        # 2. line_economics under security_invoker — the disclosure layer.
        try:
            n = await conn.fetchval("SELECT count(*) FROM public.line_economics")
            print(f"  line_economics readable as owner: {n} line(s)")
        except Exception as exc:
            print(f"  !! line_economics NOT readable: {type(exc).__name__}: {exc}")

        # 3. The two owner-facing RPCs, per payable person.
        payable = [m for m in members if m["role"] != "OWNER"]
        if not payable:
            print("  (no payable staff — nothing further to check)")
            return

        first = await conn.fetchval(
            "SELECT date_trunc('month', now())::date")
        today = await conn.fetchval("SELECT now()::date")

        for m in payable:
            print(f"\n  -- {m['full_name']} --")
            try:
                rule = await conn.fetchrow(
                    "SELECT rules, effective_from FROM public.get_effective_salary_rules($1,$2)",
                    m["user_id"], today)
                if rule:
                    print(f"     rule: {rule['rules']}  (from {rule['effective_from']})")
                else:
                    print("     rule: NONE recorded -> tool returns reason='no_rule', no figure")
            except Exception as exc:
                print(f"     !! rules read failed: {type(exc).__name__}: {exc}")

            try:
                rows = await conn.fetch(
                    "SELECT item_name, quantity, revenue"
                    " FROM public.get_staff_earnings($1,$2,$3) ORDER BY revenue DESC",
                    m["user_id"], first, today)
                total = sum(float(r["revenue"]) for r in rows)
                print(f"     earnings rows (month to date): {len(rows)}, "
                      f"billed value ₹{total:,.2f}")
                for r in rows[:5]:
                    print(f"       {r['quantity']}x {r['item_name']} = ₹{float(r['revenue']):,.2f}")
            except Exception as exc:
                print(f"     !! OWNER could not read this person's earnings: "
                      f"{type(exc).__name__}: {exc}")
    finally:
        await conn.execute("ROLLBACK TO SAVEPOINT probe")
        await conn.execute("RESET ROLE")


async def main() -> None:
    conn = await asyncpg.connect(load_dsn(), statement_cache_size=0)
    try:
        tx = conn.transaction()
        await tx.start()
        try:
            # Sayali = the paying customer (no rules yet, so the no_rule path).
            # Fantastic HairSalon = holds the only saved rule, so the computed path.
            for name in ("sayali", "Fantastic"):
                await probe_org(conn, name)
        finally:
            await tx.rollback()
            print("\nrolled back — nothing written")
    finally:
        await conn.close()


if __name__ == "__main__":
    asyncio.run(main())
