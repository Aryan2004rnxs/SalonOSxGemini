/**
 * verify_ai_access.mjs — the ten assertions from
 * docs/architecture/02-identity-and-data-access.md §8.
 *
 * Track S row S12. Run in CI. Every check maps to a specific failure named in that
 * document, and the failure each one catches is written next to it — a check whose
 * purpose nobody remembers is a check somebody deletes.
 *
 * WHY THIS EXISTS AS A SCRIPT AND NOT A REVIEW CHECKLIST
 * -----------------------------------------------------------------------------------
 * Six of the ten are properties of live database state (RLS flags, policy presence,
 * role attributes, grant sets, function config). Those cannot be asserted by reading
 * the migrations, because the migrations are what you would be reading — and the
 * question is whether the database actually looks like them. The other four are source
 * lints, which catch the regression at the commit that introduces it rather than at the
 * incident.
 *
 * READ-ONLY. Every query is a SELECT; nothing here writes.
 *
 * USAGE
 * -----------------------------------------------------------------------------------
 *   cd scripts && npm install          # once; pg is scoped to this directory
 *   node verify_ai_access.mjs          # reads CONNECTION_STRING from the root .env
 *
 * Exit: 0 = all ten pass · 1 = at least one failed · 2 = could not run.
 *
 * The connection string belongs to a privileged role on purpose: these checks inspect
 * catalog tables a normal session cannot see. That also means RLS is bypassed for the
 * script itself, so it proves the SHAPE of the access model, not that a staff session
 * is correctly restricted — the latter is what tests/test_gateway_isolation.py exercises
 * with real claims injection. The two are complementary and neither replaces the other.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join, relative } from 'node:path';
import pg from 'pg';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');

// ---------------------------------------------------------------------------
// env + tiny assertion harness
// ---------------------------------------------------------------------------

function loadEnv(path) {
  const out = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

const results = [];
function check(n, name, passed, detail = '') {
  results.push({ n, name, passed, detail });
  const tag = passed ? 'PASS' : 'FAIL';
  console.log(`  [${tag}] ${String(n).padStart(2)}. ${name}${detail ? `\n         ${detail}` : ''}`);
  return passed;
}

// ---------------------------------------------------------------------------
// source-lint helpers (checks 8, 9, 10 — no database needed)
// ---------------------------------------------------------------------------

function walk(dir, filter, acc = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return acc; // directory not created yet in this session; callers treat as "nothing to lint"
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === '__pycache__' || entry === '.git') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, filter, acc);
    else if (filter(entry)) acc.push(full);
  }
  return acc;
}

function grepFiles(files, regex, { stripSqlComments = false } = {}) {
  const hits = [];
  for (const file of files) {
    let text = readFileSync(file, 'utf8');
    if (stripSqlComments) {
      // Block comments first, then line comments. Without this, check 8 flags the
      // migrations' own prose -- ai_01 says "NEVER `GRANT ... ON ALL TABLES`" twice, in
      // comments, explaining exactly the rule the check enforces. A lint that fires on
      // the documentation of the rule it enforces trains people to ignore it.
      //
      // Newlines are preserved (replaced 1:1) so reported line numbers stay accurate.
      text = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
      text = text
        .split(/\r?\n/)
        .map((line) => {
          const i = line.indexOf('--');
          return i === -1 ? line : line.slice(0, i);
        })
        .join('\n');
    }
    text.split(/\r?\n/).forEach((line, i) => {
      if (regex.test(line)) hits.push(`${relative(repoRoot, file)}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  return hits;
}

// ---------------------------------------------------------------------------
// the enumerated ai_worker grant list — check 5's expected value
// ---------------------------------------------------------------------------
// Kept here, in the checker, deliberately duplicated from ai_01_schema_and_roles.sql
// SECTION 3. A checker that derives its expectation from the same file it is checking
// asserts nothing. Adding a grant means editing BOTH, and that second edit is the
// review moment this check exists to create.
const EXPECTED_WORKER_PUBLIC_GRANTS = {
  organizations: ['SELECT'],
  branches: ['SELECT'],
  memberships: ['SELECT'],
  staff_branch_assignments: ['SELECT'],
  customers: ['SELECT'],
  customer_notes: ['SELECT'],
  invoices: ['SELECT'],
  invoice_line_items: ['SELECT'],
  invoice_payments: ['SELECT'],
  appointments: ['SELECT'],
  catalog_items: ['SELECT'],
  salon_profiles: ['SELECT'],
  branch_operating_hours: ['SELECT'],
  branch_hour_overrides: ['SELECT'],
  branch_closures: ['SELECT'],
  branch_booking_settings: ['SELECT'],
  active_campaigns: ['SELECT'],
  campaign_offers: ['SELECT'],
  offer_services: ['SELECT'],
  campaign_delivery_logs: ['SELECT', 'INSERT'],
};

// The one ai function anon may execute (Mode C, doc 02 §3). Anything else reachable by
// anon is a finding.
const ANON_ALLOWED_AI_FUNCTIONS = new Set(['resolve_offer_token']);

async function main() {
  const env = loadEnv(resolve(repoRoot, '.env'));
  const dsn = env.AI_DATABASE_URL || env.CONNECTION_STRING;
  if (!dsn) {
    console.error('FATAL: neither AI_DATABASE_URL nor CONNECTION_STRING is set in the root .env');
    process.exit(2);
  }

  const client = new pg.Client({ connectionString: dsn, ssl: { rejectUnauthorized: false } });
  try {
    await client.connect();
  } catch (e) {
    console.error(`FATAL: could not connect. ${e.message}`);
    process.exit(2);
  }

  const q = async (sql, params = []) => (await client.query(sql, params)).rows;

  console.log('\ndocs/architecture/02-identity-and-data-access.md §8 — ten assertions\n');

  try {
    // -------------------------------------------------------------------
    // 1. `ai` is NOT in Supabase's Exposed schemas.
    //    Catches: the whole point of doc 02 §2 — a UI change re-exposing it turns every
    //    ai table into browser-reachable API surface, permanently.
    //
    //    Asserted over HTTP, not SQL: "exposed schemas" is PostgREST configuration, not
    //    a catalog row, so the only honest test is to ask PostgREST itself. A request
    //    carrying `Accept-Profile: ai` returns 406 (schema not served) when correct, and
    //    200 when someone has exposed it.
    // -------------------------------------------------------------------
    if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
      const base = env.SUPABASE_URL.replace(/\/+$/, '');
      let verdict, detail;
      try {
        const res = await fetch(`${base}/rest/v1/proposals?limit=1`, {
          headers: {
            apikey: env.SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
            'Accept-Profile': 'ai',
          },
        });
        // 406 = schema not in the exposed list (correct). 404 on the table with a 200-ish
        // schema resolution would also mean the schema IS served, so only an explicit
        // schema-level rejection counts as a pass.
        verdict = res.status === 406 || res.status === 400;
        detail = `PostgREST returned ${res.status} for Accept-Profile: ai` +
          (verdict ? ' (schema not served — correct)' : ' — `ai` APPEARS TO BE EXPOSED');
      } catch (e) {
        verdict = false;
        detail = `could not reach PostgREST: ${e.message}`;
      }
      check(1, '`ai` is not in Supabase Exposed schemas', verdict, detail);
    } else {
      check(1, '`ai` is not in Supabase Exposed schemas', false,
        'SKIPPED-AS-FAIL: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY absent from .env, so this ' +
        'could not be verified. Treated as a failure rather than a skip: doc 02 §2 depends on it.');
    }

    // -------------------------------------------------------------------
    // 2. Every `ai` table has relrowsecurity = true.
    //    Catches: RLS is NOT automatic for SQL-created tables. A table added without
    //    `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` is readable by any role holding a
    //    grant, with no policy evaluation at all.
    // -------------------------------------------------------------------
    const noRls = await q(`
      SELECT c.relname FROM pg_class c
       WHERE c.relnamespace = 'ai'::regnamespace AND c.relkind = 'r' AND NOT c.relrowsecurity
       ORDER BY c.relname
    `);
    check(2, 'every ai table has RLS enabled', noRls.length === 0,
      noRls.length ? `RLS DISABLED on: ${noRls.map((r) => r.relname).join(', ')}` : 'all tables');

    // -------------------------------------------------------------------
    // 3. Every `ai` table has >= 1 policy.
    //    Catches: RLS enabled with no policy denies everything — it fails closed, which
    //    is safe, but silently breaks the feature and looks like an empty database.
    // -------------------------------------------------------------------
    const noPolicy = await q(`
      SELECT c.relname FROM pg_class c
       WHERE c.relnamespace = 'ai'::regnamespace AND c.relkind = 'r'
         AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname='ai' AND p.tablename = c.relname)
       ORDER BY c.relname
    `);
    check(3, 'every ai table has at least one policy', noPolicy.length === 0,
      noPolicy.length ? `no policy on: ${noPolicy.map((r) => r.relname).join(', ')}` : 'all tables');

    // -------------------------------------------------------------------
    // 4. No role in the AI path has rolbypassrls.
    //    Catches: "the single worst possible regression" (doc 02 §8). BYPASSRLS removes
    //    the only real tenant boundary in the system.
    // -------------------------------------------------------------------
    const bypass = await q(`
      SELECT rolname FROM pg_roles
       WHERE rolname IN ('ai_gateway','ai_worker','authenticated','anon') AND rolbypassrls
    `);
    check(4, 'no AI-path role has BYPASSRLS', bypass.length === 0,
      bypass.length ? `BYPASSRLS set on: ${bypass.map((r) => r.rolname).join(', ')}` : 'ai_gateway, ai_worker, authenticated, anon all clean');

    // -------------------------------------------------------------------
    // 5. ai_worker's public grants match the enumerated list EXACTLY.
    //    Catches: grant creep. Both directions matter — an extra grant widens the
    //    service path silently, and a missing one breaks a finder in a way that looks
    //    like a data problem.
    // -------------------------------------------------------------------
    const workerGrants = await q(`
      SELECT table_name, privilege_type FROM information_schema.role_table_grants
       WHERE grantee = 'ai_worker' AND table_schema = 'public'
    `);
    const actual = {};
    for (const g of workerGrants) (actual[g.table_name] ??= []).push(g.privilege_type);
    const drift = [];
    for (const [t, privs] of Object.entries(EXPECTED_WORKER_PUBLIC_GRANTS)) {
      const got = (actual[t] ?? []).slice().sort();
      const want = privs.slice().sort();
      if (got.join(',') !== want.join(',')) drift.push(`${t}: expected [${want}], got [${got}]`);
    }
    for (const t of Object.keys(actual)) {
      if (!(t in EXPECTED_WORKER_PUBLIC_GRANTS)) drift.push(`${t}: UNEXPECTED grant [${actual[t].sort()}]`);
    }
    check(5, "ai_worker's public grants match the enumerated list exactly", drift.length === 0,
      drift.length ? drift.join('\n         ') : `${Object.keys(EXPECTED_WORKER_PUBLIC_GRANTS).length} tables, as enumerated in ai_01 SECTION 3`);

    // -------------------------------------------------------------------
    // 6. ai_gateway holds no direct table privileges.
    //    Catches: forgetting the role switch must FAIL, not silently read with ambient
    //    authority. This is the property D-052's `INHERIT FALSE` buys, checked from the
    //    other side.
    // -------------------------------------------------------------------
    const gatewayPrivs = await q(`
      SELECT table_schema, table_name, privilege_type FROM information_schema.table_privileges
       WHERE grantee = 'ai_gateway'
    `);
    check(6, 'ai_gateway holds no direct table privileges', gatewayPrivs.length === 0,
      gatewayPrivs.length
        ? gatewayPrivs.map((r) => `${r.table_schema}.${r.table_name}:${r.privilege_type}`).join(', ')
        : 'none — authority comes only from an explicit SET LOCAL ROLE');

    // 6b. The PG16+ membership options are what D-052 requires. Not one of the ten, but
    //     the ten are meaningless if this drifted: without set_option the gateway cannot
    //     switch at all, and with inherit_option it never fails closed.
    const membership = await q(`
      SELECT roleid::regrole::text AS into_role, set_option, inherit_option
        FROM pg_auth_members WHERE member = 'ai_gateway'::regrole ORDER BY 1
    `);
    const membershipOk = membership.length === 2 &&
      membership.every((m) => m.set_option === true && m.inherit_option === false);
    check('6b', 'ai_gateway membership is WITH SET TRUE, INHERIT FALSE (D-052)', membershipOk,
      membership.map((m) => `${m.into_role}: set=${m.set_option} inherit=${m.inherit_option}`).join(', ') || 'no memberships found');

    // -------------------------------------------------------------------
    // 7. Every SECURITY DEFINER function in `ai` pins search_path.
    //    Catches: schema shadowing — a caller who can create objects in an earlier
    //    schema could shadow a table the function references, and it would execute as
    //    the owner.
    // -------------------------------------------------------------------
    const unpinned = await q(`
      SELECT p.proname FROM pg_proc p
       WHERE p.pronamespace = 'ai'::regnamespace AND p.prosecdef
         AND (p.proconfig IS NULL OR NOT EXISTS (
               SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'))
       ORDER BY p.proname
    `);
    check(7, 'every SECURITY DEFINER function in ai pins search_path', unpinned.length === 0,
      unpinned.length ? `unpinned: ${unpinned.map((r) => r.proname).join(', ')}` : 'all pinned');

    // 7b. Only Mode C's resolver is reachable by anon/PUBLIC. Added because ai_08 had to
    //     grant anon USAGE on the schema for Mode C to work at all, which makes "what
    //     else can anon now reach" a question worth answering mechanically.
    const anonFns = await q(`
      SELECT DISTINCT routine_name, grantee FROM information_schema.role_routine_grants
       WHERE routine_schema = 'ai' AND grantee IN ('PUBLIC','anon')
    `);
    const anonViolations = anonFns.filter((r) => !ANON_ALLOWED_AI_FUNCTIONS.has(r.routine_name));
    check('7b', 'only ai.resolve_offer_token is reachable by anon/PUBLIC', anonViolations.length === 0,
      anonViolations.length
        ? anonViolations.map((r) => `${r.routine_name} -> ${r.grantee}`).join(', ')
        : 'resolve_offer_token only (Mode C)');

    // -------------------------------------------------------------------
    // 8. No `GRANT ... ON ALL TABLES` in any ai_*.sql.
    //    Catches: future tables inheriting access silently — "which is exactly when
    //    nobody is looking".
    // -------------------------------------------------------------------
    const migrationDir = resolve(repoRoot, 'salon-erp-base', 'docs', 'migrations', 'ai');
    const migrationFiles = walk(migrationDir, (f) => f.endsWith('.sql'));
    const blanketGrants = grepFiles(migrationFiles, /GRANT\s+[^;]*\bON\s+ALL\s+TABLES\b/i, {
      stripSqlComments: true,
    });
    check(8, 'no GRANT ... ON ALL TABLES in any ai_*.sql', blanketGrants.length === 0,
      blanketGrants.length ? blanketGrants.join('\n         ') : `${migrationFiles.length} migration file(s) clean`);

    // -------------------------------------------------------------------
    // 9. No bare `SET` (without LOCAL) under app/db/.
    //    Catches: D-006 — a session-scoped SET on a pooled connection leaks identity to
    //    the next tenant's request. No error, no log line, no reproduction unless two
    //    orgs land on the same connection.
    //
    //    Duplicated deliberately from tests/test_architecture.py's own lint: that test
    //    runs in the Python suite, this runs in the schema CI job, and the failure is
    //    bad enough to be worth catching in whichever one happens to run.
    // -------------------------------------------------------------------
    const dbDir = resolve(repoRoot, 'gemini-orchestrator', 'app', 'db');
    const dbFiles = walk(dbDir, (f) => f.endsWith('.py'));
    const bareSet = grepFiles(dbFiles, /\bSET\s+(?!LOCAL\b)/);
    check(9, 'no bare SET (only SET LOCAL) under app/db/', bareSet.length === 0,
      bareSet.length ? bareSet.join('\n         ') : `${dbFiles.length} file(s) clean`);

    // -------------------------------------------------------------------
    // 10. `service_role` / `SUPABASE_SERVICE_KEY` appear nowhere under app/.
    //     Catches: D-008/I3 — a BYPASSRLS credential in a process that also runs
    //     model-influenced code paths. Absence is the control, so that adding it is a
    //     deliberate, visible act.
    // -------------------------------------------------------------------
    const appDir = resolve(repoRoot, 'gemini-orchestrator', 'app');
    const appFiles = walk(appDir, (f) => f.endsWith('.py'));
    const serviceKey = grepFiles(appFiles, /service_role|SUPABASE_SERVICE_KEY/);
    check(10, 'no service_role / SUPABASE_SERVICE_KEY under app/', serviceKey.length === 0,
      serviceKey.length ? serviceKey.join('\n         ') : `${appFiles.length} file(s) clean`);
  } finally {
    await client.end();
  }

  const failed = results.filter((r) => !r.passed);
  console.log(`\n${'='.repeat(72)}`);
  console.log(`  ${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log('\n  FAILED:');
    for (const f of failed) console.log(`    ${f.n}. ${f.name}`);
    console.log('\n  Each failure above maps to a named failure in doc 02 §8. Fix the cause,');
    console.log('  not the check.');
    process.exit(1);
  }
  console.log('\n  The access model matches doc 02: `ai` is unexposed, RLS is on and policed');
  console.log('  everywhere, no role bypasses it, the gateway fails closed, and no');
  console.log('  service-role credential exists in the orchestrator.');
  process.exit(0);
}

main().catch((e) => {
  console.error(`\nFATAL: ${e.stack || e.message}`);
  process.exit(2);
});
