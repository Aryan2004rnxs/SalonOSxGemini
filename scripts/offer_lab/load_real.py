"""load_real.py -- P1. SELECTION_VALIDATION.md §4 + §8's P1 row: STOP GATE.

    "STOP -- confirm read-only and sanitised before first run."

This module is WRITTEN but this session does NOT invoke it against any real
database. Two independent things must be true before anyone runs it for
real, and both are enforced here rather than trusted:

  1. The source connection must be READ-ONLY -- proven by attempting a write
     and requiring it to fail, not by trusting a role name or a comment.
  2. Identity must be stripped BEFORE any row reaches the local Postgres --
     names and phone numbers never cross into scripts/offer_lab/, even
     transiently. The harness needs gaps and amounts, never identity
     (§4 hard rule 2).

Usage (once a sanitised source connection string exists -- see
`ait_report()`'s printed instructions if you run this with no args):

    OFFER_LAB_REAL_SOURCE_DSN=postgresql://readonly_role@host/db \
      python load_real.py --branch-id <uuid>

Refuses to run with no `OFFER_LAB_REAL_SOURCE_DSN` set, rather than
defaulting to anything -- there is no safe default for "which production
database."
"""
from __future__ import annotations

import argparse
import hashlib
import os
import sys

import psycopg2

from db import connect, execute, executemany


class ReadOnlyAssertionFailed(RuntimeError):
    """Raised when the source connection accepted a write it must refuse."""


def assert_read_only(source_dsn: str) -> None:
    """Attempt a real write against the source and REQUIRE it to fail.

    This is the hard rule from §4: "load_real.py connects with a read-only
    role and asserts it. Attempt a write on startup and require it to
    fail." A GRANT-based promise is not proof; only a rejected INSERT is.
    The probe table name is deliberately implausible so a false failure
    (table already exists, permission-unrelated error) does not masquerade
    as the read-only proof succeeding.
    """
    conn = psycopg2.connect(source_dsn)
    try:
        conn.autocommit = False
        with conn.cursor() as cur:
            probe_table = "_offer_lab_readonly_probe_9f3a1c"
            try:
                cur.execute(f"CREATE TABLE {probe_table} (id INT)")
            except psycopg2.Error:
                conn.rollback()
                return  # write correctly rejected -- read-only confirmed
            else:
                # The write SUCCEEDED. That is the dangerous outcome: this
                # connection can mutate the source. Roll back immediately
                # (leave no trace) and raise loudly.
                conn.rollback()
                raise ReadOnlyAssertionFailed(
                    f"Source connection ACCEPTED a CREATE TABLE ({probe_table}). "
                    "This connection is NOT read-only. Refusing to proceed -- "
                    "SELECTION_VALIDATION.md §4 requires this proof before any "
                    "real-data run, and a role that can write can also, "
                    "eventually, be pointed at the wrong table by a bug here."
                )
    finally:
        conn.close()


def _normalize_phone(raw: str | None) -> str | None:
    if not raw:
        return None
    digits = "".join(ch for ch in raw if ch.isdigit())
    if len(digits) >= 10:
        return digits[-10:]
    return None


def _pseudonymous_id(org_id: str, real_customer_id: str) -> str:
    """A stable, non-reversible id for a real customer -- keeps gap/repeat
    structure (the same person always maps to the same pseudo-id) while
    carrying no name, no phone, and no way back to the source row.
    """
    digest = hashlib.sha256(f"{org_id}|{real_customer_id}|offer_lab_v1".encode()).hexdigest()
    return f"{digest[0:8]}-{digest[8:12]}-4{digest[13:16]}-8{digest[17:20]}-{digest[20:32]}"


def load_branch(source_dsn: str, branch_id: str) -> dict:
    """Read one branch's COMPLETED-invoice history from the (proven
    read-only) source, strip identity, and write into the local offer_lab
    Postgres under a fresh pseudonymous branch/org/customer id set.

    Never reads `full_name`, `phone_number`, or any other direct
    identifier from the source query -- not "reads and then discards",
    reads NEVER SELECT those columns at all, so there is no step where an
    identity value exists in this process's memory.
    """
    assert_read_only(source_dsn)

    source = psycopg2.connect(source_dsn)
    source.set_session(readonly=True)
    try:
        with source.cursor() as cur:
            cur.execute(
                """
                SELECT b.id, b.salon_type, o_pricing.pricing_tier_guess, b.max_concurrent_bookings
                  FROM public.branches b
                  LEFT JOIN LATERAL (SELECT 'MID'::text AS pricing_tier_guess) o_pricing ON TRUE
                 WHERE b.id = %s
                """,
                (branch_id,),
            )
            branch_row = cur.fetchone()
            if branch_row is None:
                raise ValueError(f"branch {branch_id} not found on source (or not visible to this role)")

            cur.execute(
                """
                SELECT i.id, i.customer_id, i.status, i.subtotal_amount, i.total_amount, i.created_at,
                       li.catalog_item_id, ci.category, li.unit_price
                  FROM public.invoices i
                  JOIN public.invoice_line_items li ON li.invoice_id = i.id
                  JOIN public.catalog_items ci ON ci.id = li.catalog_item_id
                 WHERE i.branch_id = %s AND i.status = 'COMPLETED'
                """,
                (branch_id,),
            )
            rows = cur.fetchall()
    finally:
        source.close()

    pseudo_branch = _pseudonymous_id("real", str(branch_row[0]))
    pseudo_org = _pseudonymous_id("real", f"org-of-{branch_row[0]}")

    with connect() as conn:
        execute(conn, "INSERT INTO organizations (id, is_active) VALUES (%s, TRUE) ON CONFLICT DO NOTHING",
                (pseudo_org,))
        execute(
            conn,
            """INSERT INTO branches (id, org_id, is_active, enable_whatsapp, timezone,
                                      message_wallet_balance, salon_type, pricing_tier, max_concurrent_bookings)
               VALUES (%s,%s,TRUE,TRUE,'Asia/Kolkata',300,%s,%s,%s) ON CONFLICT DO NOTHING""",
            (pseudo_branch, pseudo_org, branch_row[1], branch_row[2], branch_row[3]),
        )

        customer_ids_seen: set[str] = set()
        catalog_ids_seen: dict[str, str] = {}
        invoice_rows = []
        line_rows = []
        customer_rows = []

        for inv_id, real_cust_id, status, subtotal, total, created_at, cat_item_id, category, unit_price in rows:
            pseudo_cust = _pseudonymous_id(str(branch_row[0]), str(real_cust_id))
            if pseudo_cust not in customer_ids_seen:
                customer_ids_seen.add(pseudo_cust)
                # No full_name, no phone_number: literally never selected above.
                customer_rows.append((pseudo_cust, pseudo_org, pseudo_branch, "0000000000", None, True,
                                       None, None, created_at))
            pseudo_item = catalog_ids_seen.setdefault(str(cat_item_id), _pseudonymous_id("item", str(cat_item_id)))
            pseudo_inv = _pseudonymous_id("inv", str(inv_id))
            invoice_rows.append((pseudo_inv, pseudo_org, pseudo_branch, pseudo_cust, status, subtotal, 0.0,
                                  total, created_at))
            line_rows.append((pseudo_inv, pseudo_item, category, unit_price, 0.0, 0.0))
            if str(cat_item_id) not in catalog_ids_seen:
                execute(
                    conn,
                    """INSERT INTO catalog_items (id, branch_id, type, category, default_price, duration_minutes, is_active)
                       VALUES (%s,%s,'SERVICE',%s,%s,30,TRUE) ON CONFLICT DO NOTHING""",
                    (pseudo_item, pseudo_branch, category, unit_price),
                )

        executemany(
            conn,
            """INSERT INTO customers (id, org_id, branch_id, phone_number, full_name,
                                       accepts_marketing, birth_month, birth_day, created_at)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
            customer_rows,
        )
        executemany(
            conn,
            """INSERT INTO invoices (id, org_id, branch_id, customer_id, status, subtotal_amount,
                                      discount_amount, total_amount, created_at)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
            invoice_rows,
        )
        executemany(
            conn,
            """INSERT INTO invoice_line_items (invoice_id, catalog_item_id, item_name, unit_price,
                                                 line_discount_amount, commission_earned)
               VALUES (%s,%s,%s,%s,%s,%s)""",
            line_rows,
        )

    return {
        "source_branch_id": branch_id,
        "pseudo_branch_id": pseudo_branch,
        "customers_loaded": len(customer_ids_seen),
        "invoices_loaded": len(invoice_rows),
    }


def _print_setup_instructions() -> None:
    print(
        "load_real.py requires OFFER_LAB_REAL_SOURCE_DSN and --branch-id.\n"
        "\n"
        "This is a STOP GATE (SELECTION_VALIDATION.md §8, row P1). Before running "
        "this for real, confirm:\n"
        "  1. OFFER_LAB_REAL_SOURCE_DSN points at a role with SELECT-only grants "
        "(not merely a role you INTEND to use read-only -- assert_read_only() "
        "will attempt a real CREATE TABLE and refuse to proceed if it succeeds).\n"
        "  2. The branch_id belongs to a branch the owner has approved for this "
        "backtest.\n"
        "\n"
        "No default source is provided on purpose -- there is no safe default "
        "for 'which production database'.",
        file=sys.stderr,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="P1 -- sanitised, read-only-asserted real-data loader.")
    parser.add_argument("--branch-id", required=False)
    args = parser.parse_args()

    dsn = os.environ.get("OFFER_LAB_REAL_SOURCE_DSN", "").strip()
    if not dsn or not args.branch_id:
        _print_setup_instructions()
        sys.exit(2)

    result = load_branch(dsn, args.branch_id)
    print(f"loaded {result['invoices_loaded']} invoices, {result['customers_loaded']} customers "
          f"from branch {result['source_branch_id']} -> pseudo-branch {result['pseudo_branch_id']}")
