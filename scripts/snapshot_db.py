#!/usr/bin/env python3
"""
snapshot_db.py — regenerate `db-snapshot/`, a complete description of live Postgres.

WHY THIS EXISTS
================================================================================
The database is the authority for this system, and until now nothing described it.
`salon-erp-base/docs/structre.md` was the last attempt: dated 23 June, predating
migration 024, and migration 027's own header says its silence "proves nothing either
way". The 58 SQL files under docs/migrations record HISTORY, not STATE, and there is no
ledger saying which were applied.

Two consequences, both of which this script removes:

  * Questions about live behaviour get answered by reading a migration file and
    inferring. That is how a wrong premise propagates — "this project has 361
    functions" is false (223 of them belong to btree_gist/pg_trgm/unaccent; 150 are
    hand-written), and any artifact repeating the raw count would keep the error alive.
  * A change to one policy silently breaks three screens, because nothing enumerates
    what depends on it. That is the exact failure migration 036 was written to fix.

The output is COMMITTED to git. The diff between two runs is the cause-and-effect view:
apply a migration, re-run, and the diff is precisely what moved.

READ-ONLY, STRUCTURALLY
================================================================================
The session is opened read-only and the script ABORTS if Postgres does not confirm it.
Every SQL string here is a SELECT or a SHOW. The DDL keywords that appear in this file
(CREATE/ALTER/DROP/INSERT/...) live exclusively inside regex patterns used to parse
migration FILES — grep for them and check: none is ever sent to the server.

Secrets are never emitted. The connection string is read from .env and not echoed; the
literal-secret scanner reports the NAME of an offending function, never the value.

USAGE
================================================================================
    python scripts/snapshot_db.py              # regenerate everything
    python scripts/snapshot_db.py --check      # drift gate; exit 1 if stale
    python scripts/snapshot_db.py --json-only  # skip the markdown renderers
    python scripts/snapshot_db.py --out DIR    # write somewhere else

Run --check before writing any migration, to prove the snapshot you are reasoning from
still matches production. See db-snapshot/AI_PROTOCOL.md.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

try:
    import psycopg2
    import psycopg2.extras
except ImportError:  # pragma: no cover
    sys.exit("FATAL: psycopg2 is required.  pip install psycopg2-binary")


# ══════════════════════════════════════════════════════════════════════════════
# CONFIGURATION
# ══════════════════════════════════════════════════════════════════════════════

REPO_ROOT = Path(__file__).resolve().parent.parent

#: Schemas we describe in full. Platform schemas (auth, storage, realtime, vault,
#: extensions) are recorded as present but never dumped — they are Supabase's, not ours,
#: and dumping them would bury 150 hand-written functions under a thousand of theirs.
OWNED_SCHEMAS = ("public", "ai")

#: Where migration files live. Order matters for drift: later files supersede earlier.
MIGRATION_GLOBS = (
    "salon-erp-base/docs/migrations/*.sql",
    "salon-erp-base/docs/migrations/ai/*.sql",
    "salon-erp-base/docs/*.sql",
)

#: Application source scanned for callers, so a function invoked only from the client
#: (`supabase.rpc('name')`) is not misreported as dead.
SOURCE_EXTS = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"}
SOURCE_EXCLUDE_DIRS = {
    "node_modules", "dist", "build", ".git", ".next", ".venv", "venv",
    "__pycache__", ".firebase", ".cache", "HIVANCE_XPRIZE_EVIDENCE",
    ".pytest_cache", ".mypy_cache", ".ruff_cache", "db-snapshot",
}

#: Prefixes stripped when clustering function names, so `get_walkin_customer_detail`
#: and `upsert_walkin_customer` land in the same cluster.
NAME_PREFIXES = (
    "get_", "set_", "create_", "upsert_", "is_", "has_", "current_", "verify_",
    "enforce_", "resolve_", "compute_", "evaluate_", "mark_", "cancel_", "generate_",
    "search_", "build_", "expire_", "notify_", "require_", "claim_", "finalise_",
    "finalize_", "switch_", "check_", "guard_", "issue_", "reschedule_", "release_",
    "record_", "apply_", "list_", "count_", "fetch_", "update_", "delete_", "add_",
)

#: Words that make a literal look like a credential rather than a message.
SECRET_HINT = re.compile(r"pepper|secret|password|passwd|api[_-]?key|token|salt|credential",
                         re.IGNORECASE)


# ══════════════════════════════════════════════════════════════════════════════
# PLUMBING
# ══════════════════════════════════════════════════════════════════════════════

def load_env(path: Path) -> dict[str, str]:
    """Parse .env the way every other script in scripts/ does. Values are never logged."""
    out: dict[str, str] = {}
    if not path.exists():
        return out
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        m = re.match(r"^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$", line)
        if m:
            out[m.group(1)] = m.group(2).strip().strip("\"'")
    return out


def connect(dsn: str):
    """Open a session Postgres itself confirms is read-only, or die."""
    conn = psycopg2.connect(dsn, connect_timeout=20)
    conn.set_session(readonly=True, autocommit=True)
    cur = conn.cursor()
    cur.execute("SHOW transaction_read_only")
    if (cur.fetchone()[0] or "").lower() != "on":
        conn.close()
        sys.exit("FATAL: server did not confirm a read-only session. Refusing to continue.")
    cur.close()
    return conn


def q(conn, sql: str, params: tuple | None = None) -> list[dict]:
    """Run one SELECT and return dict rows. Every caller supplies a total ORDER BY.

    params is passed as None rather than () when there is nothing to bind: psycopg2 only
    treats `%` as a placeholder when it is given a parameter sequence, and several of
    these queries contain a literal `%` inside a LIKE pattern.
    """
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        if params is None:
            cur.execute(sql)
        else:
            cur.execute(sql, params)
        return [dict(r) for r in cur.fetchall()]


def git_sha() -> str:
    try:
        return subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=REPO_ROOT,
            capture_output=True, text=True, timeout=15, check=True,
        ).stdout.strip()
    except Exception:
        return "unknown"


def sha256_text(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def finalize(body: str) -> str:
    """The exact text that gets written, so hashing and writing can never disagree.

    Some function definitions stored in Postgres contain CRLF (pasted into the SQL editor
    from Windows at some point). Those bytes are preserved verbatim — this is a record of
    what is actually in the database — but it means the hash MUST be taken over the same
    string that reaches disk, and the read-back in --check must not let Python's
    universal-newline translation quietly rewrite them. Getting this wrong made --check
    report two files as hand-edited on a snapshot generated seconds earlier.
    """
    return body if body.endswith("\n") else body + "\n"


def write(path: Path, body: str) -> str:
    """Always LF for content we generate, always UTF-8 — the artifact is committed and
    must diff identically whichever platform regenerated it. Returns what was written."""
    text = finalize(body)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as fh:
        fh.write(text)
    return text


def read_exact(path: Path) -> str:
    """Read back byte-for-byte, with newline translation disabled — see finalize()."""
    with open(path, "r", encoding="utf-8", newline="") as fh:
        return fh.read()


def row_bucket(reltuples) -> str:
    """Approximate row counts, bucketed.

    reltuples is the one genuinely unstable number in the whole snapshot — it moves
    every time autovacuum runs. Exact values would churn the diff on every regeneration
    and drown the schema changes we actually want to read. A bucket is enough to spot a
    table nobody writes to, which is the only question this field is here to answer.
    """
    try:
        n = int(float(reltuples))
    except (TypeError, ValueError):
        return "unknown"
    if n < 0:
        return "unknown"          # never ANALYZEd
    if n == 0:
        return "0"
    if n < 100:
        return "1-99"
    if n < 1_000:
        return "100-1k"
    if n < 10_000:
        return "1k-10k"
    return "10k+"


def ident_re(name: str) -> re.Pattern:
    """Match a call to `name`, optionally schema-qualified, not as a substring."""
    return re.compile(r"(?<![A-Za-z0-9_.])(?:public\.|ai\.)?" + re.escape(name) + r"\s*\(")


def strip_sql_comments(sql: str) -> str:
    sql = re.sub(r"/\*.*?\*/", " ", sql, flags=re.DOTALL)
    sql = re.sub(r"--[^\n]*", " ", sql)
    return sql


def normalise_body(defn: str) -> str:
    """Collapse a function definition to a comparable shape, for duplicate detection."""
    body = defn
    m = re.search(r"\bAS\b\s*(\$[A-Za-z_]*\$)", defn)
    if m:                                    # keep only what's inside the dollar quotes
        tag = m.group(1)
        parts = defn.split(tag)
        if len(parts) >= 3:
            body = tag.join(parts[1:-1])
    body = strip_sql_comments(body)
    return re.sub(r"\s+", " ", body).strip().lower()


# ══════════════════════════════════════════════════════════════════════════════
# COLLECTORS  —  one function per catalog area, all deterministically ordered
# ══════════════════════════════════════════════════════════════════════════════

def collect_server(conn) -> dict:
    row = q(conn, "SELECT current_database() AS db, version() AS version")[0]
    exts = q(conn, """
        SELECT e.extname, n.nspname AS schema, e.extversion
          FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
         ORDER BY e.extname
    """)
    schemas = q(conn, """
        SELECT n.nspname AS schema,
               count(c.oid) FILTER (WHERE c.relkind = 'r') AS tables
          FROM pg_namespace n
          LEFT JOIN pg_class c ON c.relnamespace = n.oid
         WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
         GROUP BY n.nspname ORDER BY n.nspname
    """)
    return {
        "database": row["db"],
        "postgres_version": row["version"].split(" on ")[0],
        "extensions": exts,
        "schemas": schemas,
        "owned_schemas": list(OWNED_SCHEMAS),
    }


def collect_tables(conn) -> list[dict]:
    tables = q(conn, """
        SELECT n.nspname AS schema, c.relname AS name, c.oid,
               c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced,
               c.reltuples, obj_description(c.oid, 'pg_class') AS comment
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = ANY(%s) AND c.relkind = 'r'
         ORDER BY n.nspname, c.relname
    """, (list(OWNED_SCHEMAS),))

    cols = q(conn, """
        SELECT n.nspname AS schema, c.relname AS table, a.attnum,
               a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
               a.attnotnull AS not_null,
               pg_get_expr(d.adbin, d.adrelid) AS default,
               col_description(c.oid, a.attnum) AS comment
          FROM pg_attribute a
          JOIN pg_class c ON c.oid = a.attrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
         WHERE n.nspname = ANY(%s) AND c.relkind = 'r'
           AND a.attnum > 0 AND NOT a.attisdropped
         ORDER BY n.nspname, c.relname, a.attnum
    """, (list(OWNED_SCHEMAS),))

    cons = q(conn, """
        SELECT n.nspname AS schema, c.relname AS table, con.conname AS name,
               con.contype AS kind, pg_get_constraintdef(con.oid) AS definition,
               fn.nspname AS ref_schema, fc.relname AS ref_table
          FROM pg_constraint con
          JOIN pg_class c ON c.oid = con.conrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          LEFT JOIN pg_class fc ON fc.oid = con.confrelid
          LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace
         WHERE n.nspname = ANY(%s)
         ORDER BY n.nspname, c.relname, con.contype, con.conname
    """, (list(OWNED_SCHEMAS),))

    idx = q(conn, """
        SELECT schemaname AS schema, tablename AS table,
               indexname AS name, indexdef AS definition
          FROM pg_indexes WHERE schemaname = ANY(%s)
         ORDER BY schemaname, tablename, indexname
    """, (list(OWNED_SCHEMAS),))

    by_table: dict[tuple, dict] = {}
    for t in tables:
        key = (t["schema"], t["name"])
        by_table[key] = {
            "schema": t["schema"], "name": t["name"],
            "rls_enabled": t["rls_enabled"], "rls_forced": t["rls_forced"],
            "approx_rows": row_bucket(t["reltuples"]),
            "comment": t["comment"],
            "columns": [], "primary_key": [], "foreign_keys": [],
            "unique": [], "checks": [], "indexes": [], "referenced_by": [],
        }

    for c in cols:
        key = (c["schema"], c["table"])
        if key in by_table:
            by_table[key]["columns"].append({
                "name": c["name"], "type": c["type"],
                "not_null": c["not_null"], "default": c["default"],
                "comment": c["comment"],
            })

    for c in cons:
        key = (c["schema"], c["table"])
        if key not in by_table:
            continue
        entry = {"name": c["name"], "definition": c["definition"]}
        if c["kind"] == "p":
            by_table[key]["primary_key"].append(entry)
        elif c["kind"] == "f":
            entry["references"] = f'{c["ref_schema"]}.{c["ref_table"]}'
            by_table[key]["foreign_keys"].append(entry)
            ref = (c["ref_schema"], c["ref_table"])
            if ref in by_table:
                by_table[ref]["referenced_by"].append({
                    "from": f'{c["schema"]}.{c["table"]}',
                    "constraint": c["name"],
                })
        elif c["kind"] == "u":
            by_table[key]["unique"].append(entry)
        elif c["kind"] == "c":
            by_table[key]["checks"].append(entry)

    for i in idx:
        key = (i["schema"], i["table"])
        if key in by_table:
            by_table[key]["indexes"].append({"name": i["name"], "definition": i["definition"]})

    for t in by_table.values():
        t["referenced_by"].sort(key=lambda r: (r["from"], r["constraint"]))
    return [by_table[k] for k in sorted(by_table)]


def collect_views(conn) -> list[dict]:
    return q(conn, """
        SELECT schemaname AS schema, viewname AS name, definition
          FROM pg_views WHERE schemaname = ANY(%s)
         ORDER BY schemaname, viewname
    """, (list(OWNED_SCHEMAS),))


def collect_policies(conn) -> list[dict]:
    rows = q(conn, """
        SELECT schemaname AS schema, tablename AS table, policyname AS name,
               permissive, roles, cmd, qual AS using_expr, with_check
          FROM pg_policies WHERE schemaname = ANY(%s)
         ORDER BY schemaname, tablename, cmd, policyname
    """, (list(OWNED_SCHEMAS),))
    for r in rows:
        r["roles"] = sorted(r["roles"] or [])
    return rows


def collect_functions(conn) -> list[dict]:
    """Hand-written and extension-owned functions, classified.

    The `pg_depend deptype='e'` join is the whole point: without it this reports 373
    functions in public+ai and every downstream consumer inherits the false premise
    that the application defines them. It defines 150.

    pg_get_functiondef() is only requested for hand-written objects — it raises on
    aggregates and window functions, and there is no reason to carry 223 extension
    bodies. prokind is filtered to ('f','p') for the same reason.
    """
    return q(conn, """
        SELECT n.nspname AS schema, p.proname AS name,
               pg_get_function_identity_arguments(p.oid) AS identity_args,
               pg_get_function_arguments(p.oid) AS args,
               pg_get_function_result(p.oid) AS returns,
               l.lanname AS language, p.prokind AS kind,
               p.provolatile AS volatility, p.prosecdef AS security_definer,
               p.proconfig AS config,
               obj_description(p.oid, 'pg_proc') AS comment,
               e.extname AS extension,
               CASE WHEN d.objid IS NULL THEN pg_get_functiondef(p.oid) END AS definition
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          JOIN pg_language l ON l.oid = p.prolang
          LEFT JOIN pg_depend d
                 ON d.objid = p.oid AND d.deptype = 'e'
                AND d.classid = 'pg_proc'::regclass
          LEFT JOIN pg_extension e ON e.oid = d.refobjid
         WHERE n.nspname = ANY(%s) AND p.prokind IN ('f', 'p')
         ORDER BY n.nspname, p.proname,
                  pg_get_function_identity_arguments(p.oid)
    """, (list(OWNED_SCHEMAS),))


def collect_triggers(conn) -> list[dict]:
    return q(conn, """
        SELECT n.nspname AS schema, c.relname AS table, t.tgname AS name,
               pg_get_triggerdef(t.oid) AS definition,
               t.tgenabled AS enabled,
               tn.nspname AS function_schema, tp.proname AS function
          FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_proc tp ON tp.oid = t.tgfoid
          JOIN pg_namespace tn ON tn.oid = tp.pronamespace
         WHERE NOT t.tgisinternal AND n.nspname = ANY(%s)
         ORDER BY n.nspname, c.relname, t.tgname
    """, (list(OWNED_SCHEMAS),))


def collect_types(conn) -> dict:
    enums_raw = q(conn, """
        SELECT n.nspname AS schema, t.typname AS name, e.enumlabel AS label
          FROM pg_type t
          JOIN pg_namespace n ON n.oid = t.typnamespace
          JOIN pg_enum e ON e.enumtypid = t.oid
         WHERE n.nspname = ANY(%s)
         ORDER BY n.nspname, t.typname, e.enumsortorder
    """, (list(OWNED_SCHEMAS),))
    grouped: dict[tuple, list[str]] = defaultdict(list)
    for r in enums_raw:
        grouped[(r["schema"], r["name"])].append(r["label"])
    enums = [{"schema": s, "name": n, "values": v} for (s, n), v in sorted(grouped.items())]

    others = q(conn, """
        SELECT n.nspname AS schema, t.typname AS name,
               CASE t.typtype WHEN 'd' THEN 'domain' WHEN 'c' THEN 'composite' END AS kind,
               CASE WHEN t.typtype = 'd'
                    THEN format_type(t.typbasetype, t.typtypmod) END AS base_type
          FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
         WHERE n.nspname = ANY(%s) AND t.typtype IN ('d', 'c')
           AND NOT EXISTS (SELECT 1 FROM pg_class c
                            WHERE c.reltype = t.oid AND c.relkind <> 'c')
         ORDER BY n.nspname, t.typname
    """, (list(OWNED_SCHEMAS),))
    return {"enums": enums, "domains_and_composites": others}


def collect_global_names(conn) -> dict:
    """Object names across EVERY schema, for drift comparison only.

    The deep dump is deliberately scoped to public+ai, but migration files are not:
    005_salon_media_bucket.sql creates four policies on `storage.objects`. Comparing a
    migration's claims against the scoped dump reported all four as absent when they
    exist — a false "this migration was never applied", which is precisely the wrong
    premise this whole artifact exists to prevent. Names are compared unqualified and
    the schema where each was found is reported, so a claim can never be missed just
    because it landed outside the dumped scope.
    """
    def names(sql: str) -> dict[str, list[str]]:
        out: dict[str, set[str]] = defaultdict(set)
        for r in q(conn, sql):
            out[r["name"]].add(r["schema"])
        return {k: sorted(v) for k, v in out.items()}

    return {
        "functions": names("""
            SELECT n.nspname AS schema, p.proname AS name
              FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
             ORDER BY 1, 2"""),
        "policies": names("""
            SELECT schemaname AS schema, policyname AS name
              FROM pg_policies ORDER BY 1, 2"""),
        "tables": names("""
            SELECT schemaname AS schema, tablename AS name
              FROM pg_tables
             WHERE schemaname NOT LIKE 'pg\\_%' AND schemaname <> 'information_schema'
             ORDER BY 1, 2"""),
        "triggers": names("""
            SELECT n.nspname AS schema, t.tgname AS name
              FROM pg_trigger t
              JOIN pg_class c ON c.oid = t.tgrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE NOT t.tgisinternal ORDER BY 1, 2"""),
        "types": names("""
            SELECT n.nspname AS schema, t.typname AS name
              FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
             WHERE t.typtype IN ('e', 'd', 'c')
               AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
             ORDER BY 1, 2"""),
        "columns": {
            f'{r["table"]}.{r["name"]}': [r["schema"]]
            for r in q(conn, """
                SELECT table_schema AS schema, table_name AS table, column_name AS name
                  FROM information_schema.columns
                 WHERE table_schema NOT LIKE 'pg\\_%' AND table_schema <> 'information_schema'
                 ORDER BY 1, 2, 3""")
        },
    }


def collect_grants(conn) -> dict:
    tables = q(conn, """
        SELECT table_schema AS schema, table_name AS table, grantee,
               string_agg(DISTINCT privilege_type, ', ' ORDER BY privilege_type) AS privileges
          FROM information_schema.role_table_grants
         WHERE table_schema = ANY(%s)
         GROUP BY table_schema, table_name, grantee
         ORDER BY table_schema, table_name, grantee
    """, (list(OWNED_SCHEMAS),))

    # proacl IS NULL means "no explicit ACL", i.e. the built-in default. 002d ran
    # ALTER DEFAULT PRIVILEGES ... REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, so on this
    # database a NULL acl is normal for objects created after it — but on any function
    # created BEFORE that statement, NULL means PUBLIC can execute. Recorded, not
    # interpreted, so 11-security.md can flag it.
    funcs = q(conn, """
        SELECT n.nspname AS schema, p.proname AS name,
               pg_get_function_identity_arguments(p.oid) AS identity_args,
               CASE WHEN a.grantee = 0 THEN 'PUBLIC'
                    ELSE a.grantee::regrole::text END AS grantee,
               a.privilege_type AS privilege,
               (p.proacl IS NULL) AS acl_is_default
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          LEFT JOIN pg_depend d
                 ON d.objid = p.oid AND d.deptype = 'e'
                AND d.classid = 'pg_proc'::regclass
          LEFT JOIN LATERAL aclexplode(p.proacl) a ON TRUE
         WHERE n.nspname = ANY(%s) AND p.prokind IN ('f', 'p')
           AND d.objid IS NULL
         ORDER BY n.nspname, p.proname,
                  pg_get_function_identity_arguments(p.oid), 4, 5
    """, (list(OWNED_SCHEMAS),))
    return {"tables": tables, "functions": funcs}


# ══════════════════════════════════════════════════════════════════════════════
# DERIVATIONS  —  the analysis that makes the dump useful
# ══════════════════════════════════════════════════════════════════════════════

def scan_repo_sources() -> dict[str, list[str]]:
    """Map every identifier appearing in a quoted string in app source -> files.

    Catches `supabase.rpc('get_my_bill_feed')`, `.from('invoices')` and the Python
    equivalents in one pass. Quoted-string-only on purpose: a bare `invoices` in a
    comment is noise, `'invoices'` almost never is.
    """
    hits: dict[str, set[str]] = defaultdict(set)
    pattern = re.compile(r"""['"]([a-z][a-z0-9_]{2,63})['"]""")

    # os.walk with in-place pruning of dirnames, NOT rglob: this repo carries four
    # node_modules trees and rglob would stat every file in them before the filter ran.
    for root, dirnames, filenames in os.walk(REPO_ROOT):
        dirnames[:] = [d for d in dirnames if d not in SOURCE_EXCLUDE_DIRS]
        for fn in filenames:
            path = Path(root) / fn
            if path.suffix not in SOURCE_EXTS:
                continue
            try:
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            rel = path.relative_to(REPO_ROOT).as_posix()
            for m in pattern.finditer(text):
                hits[m.group(1)].add(rel)
    return {k: sorted(v) for k, v in hits.items()}


def derive_impact(snapshot: dict, repo_hits: dict[str, list[str]]) -> dict:
    """Who depends on what. This is the file you read before changing anything.

    Function -> function edges come from regex over bodies, NOT pg_depend: Postgres
    does not record calls made from inside a plpgsql body, so the catalog simply does
    not know that compute_payroll calls attendance_summary.
    """
    own = [f for f in snapshot["functions"] if not f["extension"]]
    fn_names = sorted({f["name"] for f in own})
    table_names = {t["name"] for t in snapshot["tables"]}
    patterns = {n: ident_re(n) for n in fn_names}

    # A function's own definition contains its own name; exclude self-edges.
    body_of = {}
    for f in own:
        body_of.setdefault(f["name"], "")
        body_of[f["name"]] += "\n" + (f["definition"] or "")

    calls: dict[str, set[str]] = defaultdict(set)
    for caller, body in body_of.items():
        stripped = strip_sql_comments(body)
        for callee, pat in patterns.items():
            if callee != caller and pat.search(stripped):
                calls[caller].add(callee)

    # Tables read/written, taken from FROM/JOIN/INTO/UPDATE positions so that a common
    # word like `users` is not matched out of prose.
    ref_re = re.compile(r"\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:ONLY\s+)?(?:public\.|ai\.)?\"?(\w+)\"?",
                        re.IGNORECASE)
    fn_tables: dict[str, set[str]] = defaultdict(set)
    for name, body in body_of.items():
        for m in ref_re.finditer(strip_sql_comments(body)):
            if m.group(1) in table_names:
                fn_tables[name].add(m.group(1))

    # Policies and views that invoke a function.
    policy_uses: dict[str, set[str]] = defaultdict(set)
    for p in snapshot["policies"]:
        expr = f'{p["using_expr"] or ""}\n{p["with_check"] or ""}'
        for fname, pat in patterns.items():
            if pat.search(expr):
                policy_uses[fname].add(f'{p["schema"]}.{p["table"]} :: {p["name"]}')
    view_uses: dict[str, set[str]] = defaultdict(set)
    for v in snapshot["views"]:
        for fname, pat in patterns.items():
            if pat.search(v["definition"] or ""):
                view_uses[fname].add(f'{v["schema"]}.{v["name"]}')

    trigger_uses: dict[str, set[str]] = defaultdict(set)
    for t in snapshot["triggers"]:
        trigger_uses[t["function"]].add(f'{t["schema"]}.{t["table"]} :: {t["name"]}')

    callers: dict[str, set[str]] = defaultdict(set)
    for caller, callees in calls.items():
        for callee in callees:
            callers[callee].add(caller)

    functions = {}
    for name in fn_names:
        functions[name] = {
            "calls": sorted(calls.get(name, ())),
            "called_by_functions": sorted(callers.get(name, ())),
            "used_by_policies": sorted(policy_uses.get(name, ())),
            "used_by_triggers": sorted(trigger_uses.get(name, ())),
            "used_by_views": sorted(view_uses.get(name, ())),
            "tables_touched": sorted(fn_tables.get(name, ())),
            "app_source_refs": repo_hits.get(name, []),
        }

    # Reverse view, per table: everything that could change when this table changes.
    tables: dict[str, dict] = {}
    for t in snapshot["tables"]:
        nm = t["name"]
        tables[nm] = {
            "policies": [p["name"] for p in snapshot["policies"]
                         if p["table"] == nm and p["schema"] == t["schema"]],
            "triggers": [x["name"] for x in snapshot["triggers"]
                         if x["table"] == nm and x["schema"] == t["schema"]],
            "functions_touching": sorted(n for n, s in fn_tables.items() if nm in s),
            "foreign_keys_out": [fk["references"] for fk in t["foreign_keys"]],
            "referenced_by": [r["from"] for r in t["referenced_by"]],
            "app_source_refs": repo_hits.get(nm, []),
        }
    return {"functions": functions, "tables": tables}


def derive_role_matrix(snapshot: dict) -> dict:
    """Every place a role name is tested, and how the test behaves if a role is added.

    Adding a value to user_role is not additive in this schema, and the direction of
    breakage depends entirely on how the test was SPELLED:

      GRANT_POSITIVE  an allow-list (`role IN ('OWNER','MANAGER')`). A new role is
                      denied. Safe, but the feature does not work for it.
      DENY_WHITELIST  `role NOT IN (<every current role>) THEN RAISE`. A new role is
                      refused outright. Safe, and blocking.
      GUARD_POSITIVE  a check that only RUNS for enumerated roles
                      (`IF role IN ('MANAGER','STAFF','APPRENTICE') THEN <enforce>`).
                      A new role SKIPS the check. This is the unsafe one — it is how
                      set_user_context would let a new role stamp any branch.
      ELSE_SHAPED     `IF role = 'OWNER' ... ELSE <restrict>`. New roles fall to the
                      restrictive branch. Fails closed.
      REVIEW          not confidently classifiable by pattern. Snippet emitted; a human
                      or an AI reads it. Deliberately not guessed.

    Classification is a heuristic over text. The verbatim snippet is always included so
    the reader never has to trust the label.
    """
    role_enum = next(
        (e for e in snapshot["types"]["enums"]
         if e["name"] == "user_role" and e["schema"] == "public"), None)
    roles = role_enum["values"] if role_enum else []
    if not roles:
        return {"roles": [], "note": "public.user_role not found", "policies": [], "functions": []}

    role_alt = "|".join(re.escape(r) for r in roles)
    any_role = re.compile(r"'(" + role_alt + r")'")

    def roles_in(text: str) -> list[str]:
        return sorted(set(any_role.findall(text or "")))

    pol_rows = []
    for p in snapshot["policies"]:
        expr = f'{p["using_expr"] or ""}\n{p["with_check"] or ""}'
        found = roles_in(expr)
        if not found:
            continue
        missing = [r for r in roles if r not in found]
        pol_rows.append({
            "object": f'{p["schema"]}.{p["table"]}',
            "policy": p["name"], "cmd": p["cmd"], "permissive": p["permissive"],
            "roles_named": found,
            "roles_absent": missing,
            "classification": "GRANT_POSITIVE" if missing else "NAMES_EVERY_ROLE",
            "effect_of_new_role": (
                "denied by this policy (fails closed)" if missing
                else "review: policy enumerates every current role"),
        })

    in_subset = re.compile(r"\bIN\s*\(", re.IGNORECASE)
    not_in = re.compile(r"\bNOT\s+IN\s*\(", re.IGNORECASE)

    fn_rows = []
    for f in snapshot["functions"]:
        if f["extension"] or not f["definition"]:
            continue
        body = f["definition"]
        if not any_role.search(body):
            continue

        # Pull the statement-ish window around each role mention, for the snippet and
        # for shape detection.
        windows = []
        for m in any_role.finditer(body):
            start = max(0, body.rfind("\n", 0, max(0, m.start() - 160)))
            end = body.find("\n", m.end() + 160)
            windows.append(body[start:(end if end != -1 else len(body))].strip())
        seen, snippets = set(), []
        for w in windows:
            key = re.sub(r"\s+", " ", w)
            if key not in seen:
                seen.add(key)
                snippets.append(w)

        found = roles_in(body)
        missing = [r for r in roles if r not in found]

        # Classify each snippet on its own and keep the worst, rather than testing a
        # concatenation of all of them.
        #
        # The concatenated form had a real bug: it only reached DENY_WHITELIST when EVERY
        # current role was named, so `NOT IN ('OWNER','MANAGER','STAFF')` — which leaves
        # APPRENTICE unnamed — fell through to the positive-IN branch and was reported as
        # GUARD_POSITIVE. That mislabelled five functions as escalations when a new role
        # would in fact be REFUSED by them. Order matters: a negated membership test is a
        # deny-guard whatever subset it names, so it must be checked BEFORE the positive one.
        def classify(sn: str) -> tuple[str, str]:
            if not_in.search(sn) or re.search(r"(?:<>|!=)\s*'", sn):
                return ("DENY_WHITELIST",
                        "REFUSED — a new role fails this negated test and the feature errors")
            if in_subset.search(sn) and missing and re.search(r"\bIF\b", sn, re.I):
                return ("GUARD_POSITIVE",
                        "CHECK SKIPPED — a new role is not enumerated, so the guarded "
                        "branch does not run. Verify by hand.")
            if re.search(r"=\s*'OWNER'", sn) and re.search(r"\bELSE\b", sn, re.I):
                return ("ELSE_SHAPED", "falls to the restrictive branch (fails closed)")
            if missing:
                return ("GRANT_POSITIVE", "not enumerated, so not granted (fails closed)")
            return ("REVIEW", "not classifiable by pattern — read the snippet")

        SEVERITY = {"GUARD_POSITIVE": 0, "REVIEW": 1, "DENY_WHITELIST": 2,
                    "GRANT_POSITIVE": 3, "ELSE_SHAPED": 4}
        verdicts = [classify(sn) for sn in snippets] or [("REVIEW", "no snippet extracted")]
        cls, effect = min(verdicts, key=lambda v: SEVERITY.get(v[0], 9))

        fn_rows.append({
            "object": f'{f["schema"]}.{f["name"]}',
            "security_definer": f["security_definer"],
            "roles_named": found, "roles_absent": missing,
            "classification": cls, "effect_of_new_role": effect,
            "snippets": snippets[:6],
        })

    order = {"GUARD_POSITIVE": 0, "DENY_WHITELIST": 1, "REVIEW": 2,
             "GRANT_POSITIVE": 3, "ELSE_SHAPED": 4, "NAMES_EVERY_ROLE": 5}
    fn_rows.sort(key=lambda r: (order.get(r["classification"], 9), r["object"]))
    pol_rows.sort(key=lambda r: (order.get(r["classification"], 9), r["object"], r["policy"]))
    return {"roles": roles, "policies": pol_rows, "functions": fn_rows}


def derive_reuse(snapshot: dict, impact: dict) -> dict:
    """Candidates for consolidation, so "150 functions feels like too many" becomes a list.

    Everything here is a CANDIDATE, never a verdict. A function reached only through a
    dynamically-built RPC name is invisible to any static scan, so "no known caller"
    means exactly that and nothing stronger.
    """
    own = [f for f in snapshot["functions"] if not f["extension"] and f["definition"]]

    by_hash: dict[str, list[str]] = defaultdict(list)
    for f in own:
        by_hash[sha256_text(normalise_body(f["definition"]))].append(
            f'{f["schema"]}.{f["name"]}({f["identity_args"]})')
    duplicates = [{"normalised_body_sha256": h[:16], "functions": sorted(v)}
                  for h, v in sorted(by_hash.items()) if len(v) > 1]

    by_name: dict[str, list[str]] = defaultdict(list)
    for f in own:
        by_name[f'{f["schema"]}.{f["name"]}'].append(f["identity_args"])
    overloads = [{"function": k, "signatures": sorted(v)}
                 for k, v in sorted(by_name.items()) if len(v) > 1]

    def core_tokens(name: str) -> frozenset:
        stem = name
        for p in NAME_PREFIXES:
            if stem.startswith(p):
                stem = stem[len(p):]
                break
        return frozenset(t for t in stem.split("_") if len(t) > 2)

    clusters: dict[frozenset, set[str]] = defaultdict(set)
    names = sorted({f["name"] for f in own})
    for i, a in enumerate(names):
        ta = core_tokens(a)
        for b in names[i + 1:]:
            shared = ta & core_tokens(b)
            if len(shared) >= 2:
                clusters[frozenset(shared)].update((a, b))
    name_clusters = [{"shared_tokens": sorted(k), "functions": sorted(v)}
                     for k, v in sorted(clusters.items(), key=lambda kv: sorted(kv[0]))
                     if len(v) > 1]

    unreferenced = []
    for f in own:
        info = impact["functions"].get(f["name"], {})
        if any((info.get("called_by_functions"), info.get("used_by_policies"),
                info.get("used_by_triggers"), info.get("used_by_views"),
                info.get("app_source_refs"))):
            continue
        unreferenced.append({
            "function": f'{f["schema"]}.{f["name"]}({f["identity_args"]})',
            "returns": f["returns"],
            "security_definer": f["security_definer"],
            "comment": (f["comment"] or "")[:160] or None,
        })
    unreferenced.sort(key=lambda r: r["function"])

    unread_tables = sorted(
        t["name"] for t in snapshot["tables"]
        if t["approx_rows"] == "0"
        and not impact["tables"][t["name"]]["app_source_refs"]
        and not impact["tables"][t["name"]]["functions_touching"]
    )

    return {
        "identical_bodies": duplicates,
        "overloads": overloads,
        "name_clusters": name_clusters,
        "no_known_caller": unreferenced,
        "empty_and_unreferenced_tables": unread_tables,
    }


def derive_drift(snapshot: dict, global_names: dict) -> dict:
    """Which migration files are reflected in live Postgres.

    There is no schema_migrations ledger, so "applied" is INFERRED from whether a
    file's objects exist. Every verdict is labelled with its confidence, and files that
    create nothing introspectable are reported UNDETECTABLE rather than guessed. That
    bucket is the argument for adding a real ledger.

    Existence is tested against EVERY schema, not the dumped subset, and the schema
    where an object was found is recorded. Anything found only outside public+ai is
    reported as `outside dumped scope` rather than counted as missing.
    """
    # Optional schema qualifier on every pattern. Not anchored to public|ai: migration
    # 005 targets storage.objects, and hardcoding the owned schemas made the regex
    # capture "storage" as the table name.
    re_fn = re.compile(r"CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:(\w+)\.)?(\w+)", re.I)
    re_pol = re.compile(
        r"CREATE\s+POLICY\s+(?:\"([^\"]+)\"|(\w+))\s+ON\s+(?:(\w+)\.)?(\w+)", re.I)
    re_drop_pol = re.compile(r"DROP\s+POLICY\s+(?:IF\s+EXISTS\s+)?(?:\"([^\"]+)\"|(\w+))", re.I)
    re_tbl = re.compile(r"CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(\w+)\.)?(\w+)", re.I)
    re_trg = re.compile(r"CREATE\s+TRIGGER\s+(\w+)", re.I)
    re_typ = re.compile(r"CREATE\s+TYPE\s+(?:(\w+)\.)?(\w+)", re.I)
    re_alter = re.compile(
        r"ALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?(?:(\w+)\.)?(\w+)([\s\S]*?);", re.I)
    re_addcol = re.compile(r"ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)", re.I)

    files = []
    for pattern in MIGRATION_GLOBS:
        files.extend(sorted(REPO_ROOT.glob(pattern)))
    seen_paths, ordered = set(), []
    for f in files:
        if f not in seen_paths:
            seen_paths.add(f)
            ordered.append(f)

    results = []
    for path in ordered:
        sql = strip_sql_comments(path.read_text(encoding="utf-8", errors="replace"))
        claimed, present, absent, offscope = [], [], [], []

        def note(kind: str, ident: str, lookup: str):
            """Record one claimed object, resolved against every schema."""
            label = f"{kind}:{ident}"
            claimed.append(label)
            found_in = global_names[kind].get(lookup, [])
            if not found_in:
                absent.append(label)
            elif any(s in OWNED_SCHEMAS for s in found_in):
                present.append(label)
            else:
                present.append(label)
                offscope.append(f'{label} (in {", ".join(found_in)})')

        for m in re_fn.finditer(sql):
            note("functions", m.group(2), m.group(2))
        dropped = {(m.group(1) or m.group(2)) for m in re_drop_pol.finditer(sql)}
        for m in re_pol.finditer(sql):
            name = m.group(1) or m.group(2)
            table = m.group(4)
            note("policies", f"{table}.{name}", name)
        for m in re_tbl.finditer(sql):
            note("tables", m.group(2), m.group(2))
        for m in re_trg.finditer(sql):
            note("triggers", m.group(1), m.group(1))
        for m in re_typ.finditer(sql):
            note("types", m.group(2), m.group(2))
        for m in re_alter.finditer(sql):
            tbl, tail = m.group(2), m.group(3)
            for cm in re_addcol.finditer(tail):
                note("columns", f"{tbl}.{cm.group(1)}", f"{tbl}.{cm.group(1)}")

        if not claimed:
            verdict, confidence = "UNDETECTABLE", (
                "file creates nothing introspectable (grants, comments, DO blocks, or "
                "data-only) — cannot be verified without a migration ledger")
        elif not absent:
            verdict, confidence = "CONFIRMED_PRESENT", "every claimed object exists live"
        elif not present:
            verdict, confidence = "CONFIRMED_ABSENT", "no claimed object exists live"
        else:
            verdict, confidence = "PARTIAL", (
                "some objects exist: either half-applied, or a later migration "
                "superseded part of this one")

        results.append({
            "file": path.relative_to(REPO_ROOT).as_posix(),
            "verdict": verdict, "confidence": confidence,
            "claimed": len(claimed),
            "present": sorted(present), "absent": sorted(absent),
            "outside_dumped_scope": sorted(offscope),
            "policies_dropped_in_file": sorted(x for x in dropped if x),
        })

    claimed_pol_names, claimed_fn_names = set(), set()
    for r in results:
        for item in r["present"] + r["absent"]:
            kind, ident = item.split(":", 1)
            if kind == "policies":
                claimed_pol_names.add(ident.split(".", 1)[-1])
            elif kind == "functions":
                claimed_fn_names.add(ident)

    orphan_policies = sorted(
        f'{p["schema"]}.{p["table"]} :: {p["name"]}'
        for p in snapshot["policies"] if p["name"] not in claimed_pol_names)
    orphan_functions = sorted(
        {f["name"] for f in snapshot["functions"] if not f["extension"]} - claimed_fn_names)

    counts = defaultdict(int)
    for r in results:
        counts[r["verdict"]] += 1
    return {
        "summary": dict(sorted(counts.items())),
        "files": results,
        "live_policies_no_migration_claims": orphan_policies,
        "live_functions_no_migration_claims": orphan_functions,
    }


def derive_security(snapshot: dict, grants: dict) -> dict:
    """Findings that are true of the schema regardless of what anyone intended."""
    own = [f for f in snapshot["functions"] if not f["extension"]]

    unpinned = [
        {"function": f'{f["schema"]}.{f["name"]}({f["identity_args"]})',
         "language": f["language"]}
        for f in own
        if f["security_definer"]
        and not any((c or "").startswith("search_path=") for c in (f["config"] or []))
    ]

    # SECURITY DEFINER bypasses RLS, so each one is its own boundary and must authorize
    # its callers. This is exactly the class migration 002d was written to close.
    authz_tokens = ("current_role_name", "require_branch_role", "auth.uid",
                    "is_current_org_owner", "current_org_id", "RAISE")
    unguarded = [
        {"function": f'{f["schema"]}.{f["name"]}({f["identity_args"]})',
         "comment": (f["comment"] or "")[:140] or None}
        for f in own
        if f["security_definer"] and f["definition"]
        and not any(t in f["definition"] for t in authz_tokens)
    ]

    policy_tables = {(p["schema"], p["table"]) for p in snapshot["policies"]}
    rls_off = [f'{t["schema"]}.{t["name"]}' for t in snapshot["tables"] if not t["rls_enabled"]]
    rls_on_no_policy = [
        f'{t["schema"]}.{t["name"]}' for t in snapshot["tables"]
        if t["rls_enabled"] and (t["schema"], t["name"]) not in policy_tables
    ]

    anon_tables = [g for g in grants["tables"] if g["grantee"] == "anon"]
    anon_functions = [g for g in grants["functions"]
                      if g["grantee"] in ("anon", "PUBLIC") and g["privilege"] == "EXECUTE"]

    # Policies that trust a JWT claim rather than reading the table. Access tokens are
    # minted with a 48h lifetime (services/auth-bridge), so a claim-reading policy keeps
    # a revoked grant alive for up to two days with no error. Migration 037 introduced
    # is_current_org_owner() for exactly this reason.
    claim_reading, table_reading = [], []
    for p in snapshot["policies"]:
        expr = f'{p["using_expr"] or ""} {p["with_check"] or ""}'
        ref = f'{p["schema"]}.{p["table"]} :: {p["name"]}'
        if "app_metadata" in expr:
            claim_reading.append(ref)
        elif re.search(r"current_(org_id|branch_id|role_name|plan_code)\(\)|is_current_org_owner\(\)", expr):
            table_reading.append(ref)

    literal = re.compile(r"'([^'\n]{12,})'")
    secret_hits = []
    for f in own:
        if not f["definition"]:
            continue
        for m in literal.finditer(f["definition"]):
            val = m.group(1)
            window = f["definition"][max(0, m.start() - 90):m.end() + 40]
            looks_secret = SECRET_HINT.search(window) and not re.search(r"\s", val)
            high_entropy = len(val) >= 28 and not re.search(r"\s", val) and \
                len(set(val)) >= 14
            if looks_secret or high_entropy:
                secret_hits.append({
                    "function": f'{f["schema"]}.{f["name"]}({f["identity_args"]})',
                    "why": "keyword-adjacent literal" if looks_secret else "high-entropy literal",
                    "length": len(val),
                    "note": "VALUE DELIBERATELY NOT RECORDED — read the function body",
                })
                break

    return {
        "security_definer_without_pinned_search_path": unpinned,
        "security_definer_without_internal_authorization": unguarded,
        "tables_with_rls_disabled": rls_off,
        "tables_with_rls_but_no_policy_fully_denied": rls_on_no_policy,
        "anon_table_grants": anon_tables,
        "anon_or_public_function_execute": anon_functions,
        "policies_reading_jwt_claims_48h_staleness": claim_reading,
        "policies_reading_tables_immediate_revocation": table_reading,
        "possible_hardcoded_secrets": secret_hits,
    }


# ══════════════════════════════════════════════════════════════════════════════
# RENDERERS
# ══════════════════════════════════════════════════════════════════════════════

BANNER = (
    "<!-- GENERATED by scripts/snapshot_db.py from live Postgres. Do not hand-edit:\n"
    "     the next run overwrites it and --check will report the edit as drift.\n"
    "     Generation time and git SHA live in manifest.json, kept out of this file so\n"
    "     the diff shows schema changes only. -->\n"
)


def md_escape(s) -> str:
    if s is None:
        return ""
    return str(s).replace("|", "\\|").replace("\n", " ").replace("\r", "")


def fence(text, lang: str = "sql") -> str:
    return f"```{lang}\n{(text or '').strip()}\n```"


def render_index(snap: dict, counts: dict) -> str:
    L = [BANNER, "# db-snapshot — what is actually in the database\n",
         "Generated from live Postgres. **This is the only admissible evidence about",
         "database state.** The 58 files under `salon-erp-base/docs/migrations/` are",
         "history: they record what was *attempted*, not what is *there*. See",
         "`AI_PROTOCOL.md` before changing anything.\n",
         "## Headline counts\n",
         "| | |", "|---|---:|",
         f'| Database | `{snap["server"]["database"]}` |',
         f'| Postgres | {md_escape(snap["server"]["postgres_version"])} |',
         f'| Tables | {counts["tables"]} |',
         f'| RLS policies | {counts["policies"]} |',
         f'| **Functions, hand-written** | **{counts["functions_own"]}** |',
         f'| Functions, extension-owned | {counts["functions_extension"]} |',
         f'| Triggers | {counts["triggers"]} |',
         f'| Views | {counts["views"]} |',
         f'| Enum types | {counts["enums"]} |', ""]

    ext = defaultdict(int)
    for f in snap["functions"]:
        if f["extension"]:
            ext[f["extension"]] += 1
    if ext:
        L += ["Extension-owned functions live in `public` because that is where Supabase",
              "installs them. They are **not** application code and are excluded from every",
              "other file here:", ""]
        L += [f'- `{k}` — {v}' for k, v in sorted(ext.items(), key=lambda kv: -kv[1])]
        L.append("")

    L += ["## Which file answers which question\n",
          "| I need to know... | Read |", "|---|---|",
          "| What columns/keys/indexes does a table have? | `01-tables.md` |",
          "| What exactly does an RLS policy allow? | `02-policies.md` |",
          "| Does a function for this already exist? | `03-functions.md`, then `10-reuse.md` |",
          "| What does a function actually do? | `03b-function-bodies.sql` (grep it) |",
          "| What fires on insert/update? | `04-triggers.md` |",
          "| What values does an enum have? | `05-types.md` |",
          "| Who can execute/select what? | `06-grants.md` |",
          "| **What breaks if I add a role?** | `07-role-matrix.md` |",
          "| **What else must change if I touch X?** | `08-impact.md` |",
          "| Was migration NNN applied? | `09-drift.md` |",
          "| Why are there so many functions? | `10-reuse.md` |",
          "| What is unsafe right now? | `11-security.md` |",
          "| How am I allowed to change this? | `AI_PROTOCOL.md` |", ""]
    return "\n".join(L)


def render_tables(snap: dict) -> str:
    L = [BANNER, "# Tables\n",
         "`approx_rows` is bucketed from `reltuples`: exact values churn on every",
         "autovacuum and would drown the schema diff. It answers one question — does",
         "anything write here.\n"]
    for t in snap["tables"]:
        L.append(f'## `{t["schema"]}.{t["name"]}`\n')
        flags = [f'RLS **{"on" if t["rls_enabled"] else "OFF"}**']
        if t["rls_forced"]:
            flags.append("FORCED")
        flags.append(f'rows ~ {t["approx_rows"]}')
        L.append(" · ".join(flags) + "\n")
        if t["comment"]:
            L.append(f'> {md_escape(t["comment"])}\n')
        L += ["| Column | Type | Null | Default |", "|---|---|---|---|"]
        for c in t["columns"]:
            L.append(f'| `{c["name"]}` | `{md_escape(c["type"])}` | '
                     f'{"NOT NULL" if c["not_null"] else "null"} | '
                     f'{("`" + md_escape(c["default"]) + "`") if c["default"] else ""} |')
        L.append("")
        for label, items in (("Primary key", t["primary_key"]), ("Unique", t["unique"]),
                             ("Checks", t["checks"])):
            if items:
                L.append(f'**{label}**')
                L += [f'- `{i["name"]}` — `{md_escape(i["definition"])}`' for i in items]
                L.append("")
        if t["foreign_keys"]:
            L.append("**Foreign keys out**")
            L += [f'- `{fk["name"]}` → `{fk["references"]}` — `{md_escape(fk["definition"])}`'
                  for fk in t["foreign_keys"]]
            L.append("")
        if t["referenced_by"]:
            L.append("**Referenced by** (deleting a row here cascades into these)")
            L += [f'- `{r["from"]}` via `{r["constraint"]}`' for r in t["referenced_by"]]
            L.append("")
        if t["indexes"]:
            L.append("**Indexes**")
            L += [f'- `{i["name"]}` — `{md_escape(i["definition"])}`' for i in t["indexes"]]
            L.append("")
    return "\n".join(L)


def render_policies(snap: dict) -> str:
    L = [BANNER, "# RLS policies, verbatim\n",
         "PERMISSIVE policies are OR'd together; a RESTRICTIVE policy is AND'd with the",
         "result. A table with RLS on and no policy denies everything.\n"]
    by_table: dict[tuple, list] = defaultdict(list)
    for p in snap["policies"]:
        by_table[(p["schema"], p["table"])].append(p)
    for (schema, table), rows in sorted(by_table.items()):
        L.append(f'## `{schema}.{table}` — {len(rows)} policies\n')
        for p in rows:
            L.append(f'### {p["name"]}\n')
            L.append(f'`{p["cmd"]}` · **{p["permissive"]}** · roles: '
                     f'{", ".join("`" + r + "`" for r in p["roles"]) or "—"}\n')
            if p["using_expr"]:
                L += ["USING", fence(p["using_expr"]), ""]
            if p["with_check"]:
                L += ["WITH CHECK", fence(p["with_check"]), ""]
            if not p["using_expr"] and not p["with_check"]:
                L.append("_no expression recorded_\n")
    return "\n".join(L)


def render_functions(snap: dict, impact: dict) -> str:
    own = [f for f in snap["functions"] if not f["extension"]]
    vol = {"i": "IMMUTABLE", "s": "STABLE", "v": "VOLATILE"}
    L = [BANNER, f"# Functions — {len(own)} hand-written\n",
         "Extension-owned functions are excluded; see `00-INDEX.md` for their counts.",
         "Bodies are in `03b-function-bodies.sql` — grep that file rather than trusting",
         "recall. `SECDEF` marks `SECURITY DEFINER`, which **bypasses RLS** and therefore",
         "must authorize its own callers.\n",
         "| Function | Returns | Lang | Vol | SECDEF | search_path | Callers | Tables |",
         "|---|---|---|---|---|---|---:|---|"]
    for f in own:
        info = impact["functions"].get(f["name"], {})
        ncallers = (len(info.get("called_by_functions", [])) +
                    len(info.get("used_by_policies", [])) +
                    len(info.get("used_by_triggers", [])) +
                    len(info.get("used_by_views", [])) +
                    len(info.get("app_source_refs", [])))
        pinned = any((c or "").startswith("search_path=") for c in (f["config"] or []))
        L.append(
            f'| `{f["schema"]}.{f["name"]}({md_escape(f["identity_args"])})` '
            f'| `{md_escape(f["returns"])}` | {f["language"]} '
            f'| {vol.get(f["volatility"], f["volatility"])} '
            f'| {"**yes**" if f["security_definer"] else "no"} '
            f'| {"pinned" if pinned else ("**UNPINNED**" if f["security_definer"] else "—")} '
            f'| {ncallers} '
            f'| {", ".join("`" + t + "`" for t in info.get("tables_touched", [])[:6])} |')
    L.append("")

    L.append("## Comments\n")
    for f in own:
        if f["comment"]:
            L.append(f'**`{f["name"]}`** — {md_escape(f["comment"])}\n')
    return "\n".join(L)


def render_function_bodies(snap: dict) -> str:
    own = [f for f in snap["functions"] if not f["extension"] and f["definition"]]
    L = ["-- GENERATED by scripts/snapshot_db.py from live Postgres. Do not hand-edit.",
         "-- Verbatim definitions of every hand-written function, for grepping.",
         f"-- {len(own)} functions.",
         "-- This file is a RECORD, not a migration: do not execute it.", ""]
    for f in own:
        L += [
            "-- " + "=" * 76,
            f'-- {f["schema"]}.{f["name"]}({f["identity_args"]})',
            f'--   returns {f["returns"]} | {f["language"]}'
            f'{" | SECURITY DEFINER" if f["security_definer"] else ""}'
            f'{" | " + ", ".join(f["config"]) if f["config"] else ""}',
            "-- " + "=" * 76,
            f["definition"].strip(), "",
        ]
    return "\n".join(L)


def render_triggers(snap: dict) -> str:
    state = {"O": "enabled", "D": "DISABLED", "R": "replica only", "A": "always"}
    L = [BANNER, f'# Triggers — {len(snap["triggers"])}\n',
         "A trigger runs on every matching write, including writes from",
         "`SECURITY DEFINER` functions that bypass RLS.\n",
         "| Table | Trigger | Function | State |", "|---|---|---|---|"]
    for t in snap["triggers"]:
        L.append(f'| `{t["schema"]}.{t["table"]}` | `{t["name"]}` '
                 f'| `{t["function_schema"]}.{t["function"]}` '
                 f'| {state.get(t["enabled"], t["enabled"])} |')
    L.append("\n## Definitions\n")
    for t in snap["triggers"]:
        L += [f'### `{t["name"]}` on `{t["schema"]}.{t["table"]}`\n',
              fence(t["definition"]), ""]
    return "\n".join(L)


def render_types(snap: dict) -> str:
    L = [BANNER, "# Enums and custom types\n",
         "Enum values are listed in `enumsortorder`. **Adding a value is not an additive",
         "change** where code enumerates the values positively — see `07-role-matrix.md`.\n"]
    for e in snap["types"]["enums"]:
        L.append(f'## `{e["schema"]}.{e["name"]}`\n')
        L.append(", ".join(f'`{v}`' for v in e["values"]) + "\n")
    others = snap["types"]["domains_and_composites"]
    if others:
        L += ["## Domains and composites\n", "| Type | Kind | Base |", "|---|---|---|"]
        L += [f'| `{o["schema"]}.{o["name"]}` | {o["kind"]} | `{md_escape(o["base_type"]) or ""}` |'
              for o in others]
        L.append("")
    return "\n".join(L)


def render_grants(snap: dict) -> str:
    g = snap["grants"]
    L = [BANNER, "# Grants\n",
         "`anon` is the public booking portal's identity. Migration 002d revoked every",
         "table privilege from it; anything listed under `anon` below is either",
         "intentional or a regression.\n",
         "## Table privileges\n", "| Table | Grantee | Privileges |", "|---|---|---|"]
    for r in g["tables"]:
        L.append(f'| `{r["schema"]}.{r["table"]}` | `{r["grantee"]}` | {md_escape(r["privileges"])} |')
    L.append("\n## Function EXECUTE grants\n")
    L += ["| Function | Grantee | Privilege | ACL |", "|---|---|---|---|"]
    for r in g["functions"]:
        L.append(f'| `{r["schema"]}.{r["name"]}({md_escape(r["identity_args"])})` '
                 f'| `{r["grantee"] or "—"}` | {r["privilege"] or "—"} '
                 f'| {"default (no explicit ACL)" if r["acl_is_default"] else "explicit"} |')
    L.append("")
    return "\n".join(L)


def render_role_matrix(matrix: dict) -> str:
    L = [BANNER, "# Role matrix — what happens when a role is added\n"]
    if not matrix["roles"]:
        return "\n".join(L + ["`public.user_role` not found.\n"])
    L += [f'Current `public.user_role`: ' + ", ".join(f'`{r}`' for r in matrix["roles"]) + "\n",
          "Adding a value to this enum is **not additive**. What breaks depends entirely",
          "on how each test was spelled:\n",
          "| Class | Effect of a new role | Safe? |", "|---|---|---|",
          "| `GUARD_POSITIVE` | the guarded check does not run for the new role | **NO — escalation** |",
          "| `DENY_WHITELIST` | refused outright, feature errors | yes, but blocking |",
          "| `GRANT_POSITIVE` | not granted | yes, feature absent |",
          "| `ELSE_SHAPED` | falls to the restrictive branch | yes |",
          "| `REVIEW` | not classifiable by pattern | unknown — read the snippet |",
          "",
          "Classification is a text heuristic. **The verbatim snippet is always included",
          "so you never have to trust the label.**\n",
          "## Functions\n"]
    for r in matrix["functions"]:
        L.append(f'### `{r["object"]}` — `{r["classification"]}`'
                 f'{" · SECDEF" if r["security_definer"] else ""}\n')
        L.append(f'Names: {", ".join("`" + x + "`" for x in r["roles_named"])}'
                 + (f' · absent: {", ".join("`" + x + "`" for x in r["roles_absent"])}'
                    if r["roles_absent"] else "") + "\n")
        L.append(f'**{r["effect_of_new_role"]}**\n')
        for s in r["snippets"]:
            L += [fence(s), ""]
    L.append("## Policies\n")
    L += ["| Table | Policy | Cmd | Names | Absent | Class |", "|---|---|---|---|---|---|"]
    for r in matrix["policies"]:
        L.append(f'| `{r["object"]}` | {md_escape(r["policy"])} | {r["cmd"]} '
                 f'| {", ".join(r["roles_named"])} | {", ".join(r["roles_absent"])} '
                 f'| `{r["classification"]}` |')
    L.append("")
    return "\n".join(L)


def render_impact(impact: dict) -> str:
    L = [BANNER, "# Impact graph — read this before changing anything\n",
         "Function→function edges come from scanning bodies, **not** `pg_depend`:",
         "Postgres does not record calls made inside a plpgsql body, so the catalog does",
         "not know that `compute_payroll` calls `attendance_summary`.\n",
         "`app_source_refs` comes from quoted identifiers in `.ts/.tsx/.js/.mjs/.cjs/.py`,",
         "which catches `supabase.rpc('name')` and `.from('table')`. A name built at",
         "runtime is invisible to it.\n",
         "## Functions\n"]
    for name in sorted(impact["functions"]):
        i = impact["functions"][name]
        if not any(i.values()):
            continue
        L.append(f'### `{name}`\n')
        for label, key in (("calls", "calls"),
                           ("called by functions", "called_by_functions"),
                           ("used by policies", "used_by_policies"),
                           ("used by triggers", "used_by_triggers"),
                           ("used by views", "used_by_views"),
                           ("tables touched", "tables_touched"),
                           ("app source", "app_source_refs")):
            if i.get(key):
                L.append(f'- **{label}:** ' + ", ".join(f'`{x}`' for x in i[key]))
        L.append("")
    L.append("## Tables\n")
    for name in sorted(impact["tables"]):
        i = impact["tables"][name]
        L.append(f'### `{name}`\n')
        for label, key in (("policies", "policies"), ("triggers", "triggers"),
                           ("functions touching", "functions_touching"),
                           ("FKs out", "foreign_keys_out"),
                           ("referenced by", "referenced_by"),
                           ("app source", "app_source_refs")):
            if i.get(key):
                L.append(f'- **{label}:** ' + ", ".join(f'`{x}`' for x in i[key]))
        L.append("")
    return "\n".join(L)


def render_drift(drift: dict) -> str:
    L = [BANNER, "# Drift — migration files vs live Postgres\n",
         "There is no `schema_migrations` ledger, so **\"applied\" is inferred** from",
         "whether a file's objects exist live. Confidence is labelled per file. Files",
         "that create nothing introspectable are `UNDETECTABLE` rather than guessed —",
         "that bucket is the argument for adding a real ledger.\n",
         "| Verdict | Files |", "|---|---:|"]
    L += [f'| `{k}` | {v} |' for k, v in drift["summary"].items()]
    L += ["", "Existence is checked across **every** schema, not just `public`/`ai`, so a",
          "migration targeting `storage.objects` is not misreported as unapplied.\n",
          "## Per file\n",
          "| File | Verdict | Claimed | Absent |", "|---|---|---:|---|"]
    for f in drift["files"]:
        L.append(f'| `{f["file"]}` | `{f["verdict"]}` | {f["claimed"]} '
                 f'| {", ".join("`" + a + "`" for a in f["absent"][:8])} |')
    L.append("\n## Detail for anything not CONFIRMED_PRESENT\n")
    for f in drift["files"]:
        if f["verdict"] == "CONFIRMED_PRESENT" and not f["outside_dumped_scope"]:
            continue
        L += [f'### `{f["file"]}` — `{f["verdict"]}`\n', f'{f["confidence"]}\n']
        if f["absent"]:
            L.append("**Absent live:** " + ", ".join(f'`{a}`' for a in f["absent"]))
        if f["outside_dumped_scope"]:
            L.append("**Present, outside the dumped schemas:** "
                     + ", ".join(f'`{a}`' for a in f["outside_dumped_scope"]))
        if f["present"] and f["verdict"] != "CONFIRMED_PRESENT":
            L.append("**Present live:** " + ", ".join(f'`{a}`' for a in f["present"][:20]))
        L.append("")
    L += ["## Live objects no migration file claims\n",
          "Created by hand, by a file outside the scanned globs, or by an older schema",
          "dump. Each is a thing whose origin is unrecorded.\n"]
    if drift["live_functions_no_migration_claims"]:
        L.append("**Functions:** " + ", ".join(
            f'`{x}`' for x in drift["live_functions_no_migration_claims"]) + "\n")
    if drift["live_policies_no_migration_claims"]:
        L.append("**Policies:** " + ", ".join(
            f'`{x}`' for x in drift["live_policies_no_migration_claims"]) + "\n")
    return "\n".join(L)


def render_reuse(reuse: dict) -> str:
    L = [BANNER, "# Reuse and consolidation candidates\n",
         "Everything here is a **candidate**, never a verdict. Before adding a function,",
         "check whether one of these already does the job — `CREATE OR REPLACE` with an",
         "unchanged signature preserves grants, which is how migration 034 extended",
         "`compute_payroll` without re-granting anything.\n"]

    L.append("## Identical bodies\n")
    if reuse["identical_bodies"]:
        for d in reuse["identical_bodies"]:
            L.append(f'- {", ".join("`" + f + "`" for f in d["functions"])}')
        L.append("")
    else:
        L.append("_None — no two functions share a normalised body._\n")

    L.append("## Overloads (same name, different signatures)\n")
    if reuse["overloads"]:
        for o in reuse["overloads"]:
            L.append(f'- `{o["function"]}` — {len(o["signatures"])} signatures: '
                     + "; ".join(f'`({s})`' for s in o["signatures"]))
        L.append("")
    else:
        L.append("_None._\n")

    L.append("## Name clusters — likely overlapping responsibilities\n")
    for c in reuse["name_clusters"]:
        L.append(f'- **{" + ".join(c["shared_tokens"])}** — '
                 + ", ".join(f'`{f}`' for f in c["functions"]))
    L.append("")

    L.append("## No known caller\n")
    L += ["Not referenced by another function, a policy, a trigger, a view, or any quoted",
          "identifier in app source. **This is not proof of death** — an RPC name built at",
          "runtime cannot be seen by a static scan. Treat as a review list.\n",
          "| Function | Returns | SECDEF |", "|---|---|---|"]
    for u in reuse["no_known_caller"]:
        L.append(f'| `{u["function"]}` | `{md_escape(u["returns"])}` '
                 f'| {"yes" if u["security_definer"] else "no"} |')
    L.append("")

    if reuse["empty_and_unreferenced_tables"]:
        L += ["## Empty tables nothing references\n",
              ", ".join(f'`{t}`' for t in reuse["empty_and_unreferenced_tables"]) + "\n"]
    return "\n".join(L)


def render_security(sec: dict) -> str:
    L = [BANNER, "# Security posture\n",
         "Observations about the schema as it is. Each is a fact; whether it is a problem",
         "is a judgement this file does not make.\n"]

    def block(title: str, body: list[str], empty: str):
        L.append(f'## {title}\n')
        L.extend(body if body else [f'_{empty}_'])
        L.append("")

    block("SECURITY DEFINER without a pinned search_path",
          ([f'- `{x["function"]}` ({x["language"]})'
            for x in sec["security_definer_without_pinned_search_path"]]
           + ["", "An unpinned `SECURITY DEFINER` function can be hijacked by shadowing an",
              "object in an earlier schema. Migration 002d swept these; anything listed",
              "here was created after that sweep."]
           if sec["security_definer_without_pinned_search_path"] else []),
          "None — every SECURITY DEFINER function pins search_path.")

    block("SECURITY DEFINER with no visible authorization check",
          [f'- `{x["function"]}`' + (f' — {md_escape(x["comment"])}' if x["comment"] else "")
           for x in sec["security_definer_without_internal_authorization"]],
          "None — every SECURITY DEFINER function references an authorization helper.")

    block("Tables with RLS disabled",
          [f'- `{t}`' for t in sec["tables_with_rls_disabled"]],
          "None — RLS is enabled on every table in the owned schemas.")

    block("RLS enabled but no policy (everything denied)",
          [f'- `{t}`' for t in sec["tables_with_rls_but_no_policy_fully_denied"]],
          "None.")

    block("anon table grants",
          [f'- `{g["schema"]}.{g["table"]}` — {md_escape(g["privileges"])}'
           for g in sec["anon_table_grants"]],
          "None — anon holds no table privileges.")

    block("anon / PUBLIC function EXECUTE",
          [f'- `{g["schema"]}.{g["name"]}({md_escape(g["identity_args"])})` → `{g["grantee"]}`'
           for g in sec["anon_or_public_function_execute"]],
          "None.")

    n_claim = len(sec["policies_reading_jwt_claims_48h_staleness"])
    n_table = len(sec["policies_reading_tables_immediate_revocation"])
    L += [f'## Claim-reading vs table-reading policies\n',
          f'{n_claim} policies read `app_metadata` from the JWT; {n_table} read through a',
          "helper that queries a table.\n",
          "Access tokens are minted with a **48-hour** lifetime (`services/auth-bridge`).",
          "A policy that trusts a claim therefore keeps a revoked grant alive for up to two",
          "days, with no error anywhere. This is why migration 037 added",
          "`is_current_org_owner()` instead of testing the `role` claim.\n",
          "<details><summary>Claim-reading policies</summary>\n"]
    L += [f'- `{p}`' for p in sec["policies_reading_jwt_claims_48h_staleness"]]
    L += ["", "</details>\n"]

    block("Possible hardcoded secrets in function bodies",
          [f'- `{h["function"]}` — {h["why"]}, {h["length"]} chars. {h["note"]}'
           for h in sec["possible_hardcoded_secrets"]],
          "None detected.")
    return "\n".join(L)


# ══════════════════════════════════════════════════════════════════════════════
# MAIN
# ══════════════════════════════════════════════════════════════════════════════

def build_snapshot(conn) -> dict:
    snap = {
        "server": collect_server(conn),
        "tables": collect_tables(conn),
        "views": collect_views(conn),
        "policies": collect_policies(conn),
        "functions": collect_functions(conn),
        "triggers": collect_triggers(conn),
        "types": collect_types(conn),
        "grants": collect_grants(conn),
    }
    repo_hits = scan_repo_sources()
    snap["impact"] = derive_impact(snap, repo_hits)
    snap["role_matrix"] = derive_role_matrix(snap)
    snap["reuse"] = derive_reuse(snap, snap["impact"])
    snap["drift"] = derive_drift(snap, collect_global_names(conn))
    snap["security"] = derive_security(snap, snap["grants"])
    return snap


def counts_of(snap: dict) -> dict:
    own = [f for f in snap["functions"] if not f["extension"]]
    return {
        "tables": len(snap["tables"]),
        "views": len(snap["views"]),
        "policies": len(snap["policies"]),
        "functions_own": len(own),
        "functions_extension": len(snap["functions"]) - len(own),
        "triggers": len(snap["triggers"]),
        "enums": len(snap["types"]["enums"]),
        "columns": sum(len(t["columns"]) for t in snap["tables"]),
    }


def render_all(snap: dict, counts: dict) -> dict[str, str]:
    return {
        "00-INDEX.md": render_index(snap, counts),
        "01-tables.md": render_tables(snap),
        "02-policies.md": render_policies(snap),
        "03-functions.md": render_functions(snap, snap["impact"]),
        "03b-function-bodies.sql": render_function_bodies(snap),
        "04-triggers.md": render_triggers(snap),
        "05-types.md": render_types(snap),
        "06-grants.md": render_grants(snap),
        "07-role-matrix.md": render_role_matrix(snap["role_matrix"]),
        "08-impact.md": render_impact(snap["impact"]),
        "09-drift.md": render_drift(snap["drift"]),
        "10-reuse.md": render_reuse(snap["reuse"]),
        "11-security.md": render_security(snap["security"]),
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="Snapshot live Postgres into db-snapshot/.")
    ap.add_argument("--out", default=str(REPO_ROOT / "db-snapshot"))
    ap.add_argument("--check", action="store_true",
                    help="compare live against the committed snapshot; exit 1 on drift")
    ap.add_argument("--json-only", action="store_true", help="skip the markdown renderers")
    args = ap.parse_args()

    out = Path(args.out)
    env = load_env(REPO_ROOT / ".env")
    dsn = env.get("CONNECTION_STRING") or os.environ.get("CONNECTION_STRING")
    if not dsn:
        return int(bool(sys.stderr.write(
            "FATAL: CONNECTION_STRING not found in .env or the environment.\n"))) or 1

    conn = connect(dsn)
    try:
        snap = build_snapshot(conn)
    finally:
        conn.close()

    counts = counts_of(snap)
    files = {} if args.json_only else render_all(snap, counts)
    snapshot_json = json.dumps(snap, indent=2, sort_keys=True, default=str) + "\n"

    if args.check:
        manifest_path = out / "manifest.json"
        if not manifest_path.exists():
            print(f"DRIFT: no committed snapshot at {manifest_path}. Run without --check.")
            return 1
        old = json.loads(read_exact(manifest_path))
        problems = []
        for k, v in counts.items():
            if old.get("counts", {}).get(k) != v:
                problems.append(f"  {k}: snapshot says {old.get('counts', {}).get(k)}, live has {v}")
        for name, body in files.items():
            recorded = old.get("files", {}).get(name)
            if not recorded:
                continue
            if recorded != sha256_text(finalize(body)):
                problems.append(f"  {name}: live database no longer matches the committed copy")
                continue          # a content change explains any on-disk difference too
            path = out / name
            if path.exists() and sha256_text(read_exact(path)) != recorded:
                problems.append(f"  {name}: on-disk file was hand-edited")
        if problems:
            print("DRIFT — the committed snapshot no longer matches production:")
            print("\n".join(problems))
            print("\nRegenerate with:  python scripts/snapshot_db.py")
            return 1
        print(f'Snapshot is current (generated {old.get("generated_at")}, '
              f'git {str(old.get("git_sha"))[:8]}).')
        return 0

    out.mkdir(parents=True, exist_ok=True)
    written = {"snapshot.json": write(out / "snapshot.json", snapshot_json)}
    for name, body in files.items():
        written[name] = write(out / name, body)

    manifest = {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "git_sha": git_sha(),
        "generator": "scripts/snapshot_db.py",
        "database": snap["server"]["database"],
        "postgres_version": snap["server"]["postgres_version"],
        "owned_schemas": list(OWNED_SCHEMAS),
        "counts": counts,
        # Hashed over the exact text that reached disk, so --check can compare against a
        # byte-for-byte read-back. See finalize().
        "files": {n: sha256_text(written[n]) for n in sorted(files)},
        "snapshot_json_sha256": sha256_text(written["snapshot.json"]),
    }
    write(out / "manifest.json", json.dumps(manifest, indent=2, sort_keys=True) + "\n")

    print(f'Wrote {len(files) + 2} files to {out}')
    print(f'  tables {counts["tables"]} · policies {counts["policies"]} · '
          f'functions {counts["functions_own"]} hand-written '
          f'(+{counts["functions_extension"]} from extensions) · '
          f'triggers {counts["triggers"]}')
    sec = snap["security"]
    print(f'  findings: {len(sec["security_definer_without_pinned_search_path"])} unpinned SECDEF · '
          f'{len(sec["tables_with_rls_disabled"])} RLS-off · '
          f'{len(snap["reuse"]["no_known_caller"])} functions with no known caller')
    print(f'  drift: {snap["drift"]["summary"]}')
    return 0


if __name__ == "__main__":
    sys.exit(main())
