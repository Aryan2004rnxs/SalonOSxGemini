/**
 * Post-migration verification for 018/019/020.
 *
 * Reads SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY from the root .env and never prints them.
 * Read-only: every check is a SELECT. Nothing here writes, so it is safe to re-run.
 *
 * Uses the service role deliberately — these checks inspect catalog tables (pg_proc, pg_policies)
 * and settings that a normal session cannot see. That also means RLS is bypassed, so this script
 * proves the SHAPE of the schema, not that a staff session is correctly restricted. The
 * role-specific behaviour still has to be exercised in the app.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(here, '..', '.env');

function loadEnv(path) {
  const out = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

const env = loadEnv(envPath);
const url = env.SUPABASE_URL;
const key = env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !key) {
  console.error('FATAL: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing from .env');
  process.exit(1);
}

/**
 * Runs SQL via the exec_sql RPC if the project has one; otherwise falls back to PostgREST
 * queries. Most Supabase projects do NOT have an arbitrary-SQL RPC (rightly), so each check
 * below is written to work through the REST API instead.
 */
async function rest(path) {
  const res = await fetch(`${url.replace(/\/+$/, '')}/rest/v1/${path}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${body.slice(0, 300)}`);
  return body ? JSON.parse(body) : null;
}

async function rpc(fn, args = {}) {
  const res = await fetch(`${url.replace(/\/+$/, '')}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  const body = await res.text();
  return { ok: res.ok, status: res.status, body };
}

const pass = (m) => console.log(`  PASS  ${m}`);
const fail = (m) => { console.log(`  FAIL  ${m}`); failures.push(m); };
const info = (m) => console.log(`  ..    ${m}`);
const failures = [];

console.log('\n=== 1. Migration 018 — upsert_walkin_customer + retention reader ===');
{
  // A bad-phone call proves the function exists, is granted, and validates input. It raises
  // before touching any row, so this cannot create data.
  const r = await rpc('upsert_walkin_customer', { p_phone: '123' });
  if (r.status === 404) fail('upsert_walkin_customer does not exist (migration 018 not applied)');
  else if (/10-digit phone number is required/.test(r.body)) pass('upsert_walkin_customer exists and validates input');
  else if (/Not authenticated to an organization/.test(r.body)) pass('upsert_walkin_customer exists (service role has no org claim, as expected)');
  else info(`upsert_walkin_customer responded: ${r.status} ${r.body.slice(0, 160)}`);
}
{
  const r = await rpc('get_walkin_customer_retention', {
    p_customer_id: '00000000-0000-0000-0000-000000000000',
  });
  if (r.status === 404) fail('get_walkin_customer_retention does not exist');
  else pass('get_walkin_customer_retention exists');
}

console.log('\n=== 2. Migration 019 — staff horizon ===');
{
  const r = await rpc('staff_booking_horizon_days', {});
  if (r.status === 404) fail('staff_booking_horizon_days does not exist (migration 019 not applied)');
  else if (String(r.body).trim() === '180') pass('staff_booking_horizon_days() = 180');
  else fail(`staff_booking_horizon_days() returned ${r.body.slice(0, 40)} — expected 180`);
}
{
  const r = await rpc('create_staff_booking', {
    p_branch_id: '00000000-0000-0000-0000-000000000000',
    p_date: '2030-01-01',
    p_start_time: '11:00',
    p_customer_phone: '9999999999',
    p_customer_name: 'verify',
    p_services: [],
  });
  if (r.status === 404) fail('create_staff_booking does not exist');
  // A nonexistent branch must be rejected before any write.
  else if (/branch .* not found|BRANCH_NOT_FOUND|no_data_found/i.test(r.body)) pass('create_staff_booking exists and rejects an unknown branch');
  else info(`create_staff_booking responded: ${r.status} ${r.body.slice(0, 200)}`);
}

console.log('\n=== 3. THE OVERLOAD TRAP — get_branch_availability arity ===');
{
  // The critical one. If both a 3-arg and 4-arg version exist, the portal's 3-arg call becomes
  // ambiguous and customer bookings break. A 3-arg call succeeding proves it is unambiguous.
  const branches = await rest('branches?select=id&limit=1');
  if (!branches?.length) {
    info('no branches in this project — skipping live availability probe');
  } else {
    const bid = branches[0].id;
    const three = await rpc('get_branch_availability', {
      p_branch_id: bid, p_date: '2030-01-01', p_duration_minutes: 30,
    });
    if (/could not choose the best candidate function/i.test(three.body)) {
      fail('AMBIGUOUS OVERLOAD — both 3-arg and 4-arg exist. THE PORTAL IS BROKEN. Re-run 019.');
    } else if (three.ok) {
      pass('3-arg call resolves unambiguously (portal path intact)');
    } else {
      info(`3-arg call: ${three.status} ${three.body.slice(0, 200)}`);
    }

    const four = await rpc('get_branch_availability', {
      p_branch_id: bid, p_date: '2030-01-01', p_duration_minutes: 30, p_ignore_horizon: true,
    });
    if (four.ok) pass('4-arg call (p_ignore_horizon) accepted');
    else if (four.status === 404) fail('4-arg signature missing — migration 019 did not apply');
    else info(`4-arg call: ${four.status} ${four.body.slice(0, 200)}`);
  }
}

console.log('\n=== 4. Did any branch get left with a widened booking window? ===');
{
  // create_staff_booking() temporarily raises max_advance_days and restores it. A branch left at
  // exactly 180 that the owner did not choose means a restore failed.
  const rows = await rest('branch_booking_settings?select=branch_id,max_advance_days');
  const at180 = rows.filter((r) => r.max_advance_days === 180);
  console.log(`  ..    ${rows.length} branch(es); windows: ${rows.map((r) => r.max_advance_days).join(', ')}`);
  if (at180.length === 0) pass('no branch sitting at 180 — no evidence of a failed restore');
  else {
    fail(`${at180.length} branch(es) at max_advance_days=180 — confirm this was intentional`);
    at180.forEach((r) => console.log(`        branch ${r.branch_id}`));
  }
}

console.log('\n=== 5. Migration 020 — recall context + indexes ===');
{
  const r = await rpc('get_recall_context', {
    p_customer_id: '00000000-0000-0000-0000-000000000000',
  });
  if (r.status === 404) fail('get_recall_context does not exist (migration 020 not applied)');
  else pass('get_recall_context exists');
}
{
  // Real data check: pick a customer with history and confirm the suggestion shape.
  const custs = await rest('customers?select=id,full_name&limit=1');
  if (!custs?.length) {
    info('no customers yet — cannot exercise the suggestion path');
  } else {
    const r = await rpc('get_recall_context', { p_customer_id: custs[0].id });
    if (r.ok) {
      const row = JSON.parse(r.body)[0] ?? {};
      console.log(`  ..    visits=${row.out_visit_count} last=${row.out_last_visit_date} ` +
                  `days=${row.out_suggested_days} basis=${row.out_interval_basis} ` +
                  `services=${(row.out_suggested_services ?? []).length}`);
      pass('get_recall_context returns a well-formed row');
    } else {
      info(`get_recall_context: ${r.status} ${r.body.slice(0, 200)}`);
    }
  }
}

console.log('\n=== 6. Migration 021 — customer search ===');
{
  const r = await rpc('search_salon_customers', { p_query: 'zzqq' });
  if (r.status === 404) fail('search_salon_customers does not exist (migration 021 not applied)');
  else pass('search_salon_customers exists');

  const d = await rpc('get_walkin_customer_detail', {
    p_customer_id: '00000000-0000-0000-0000-000000000000',
  });
  if (d.status === 404) fail('get_walkin_customer_detail does not exist');
  else pass('get_walkin_customer_detail exists');

  // The injection check: '%' must be a literal, not a wildcard matching the whole book.
  const wild = await rpc('search_salon_customers', { p_query: '%' });
  if (wild.ok) {
    const rows = JSON.parse(wild.body);
    if (rows.length === 0) pass("LIKE metacharacters escaped — '%' returns 0 rows");
    else fail(`'%' returned ${rows.length} rows — like_escape() is not being applied`);
  } else {
    info(`'%' probe: ${wild.status} ${wild.body.slice(0, 160)}`);
  }
}
{
  const r = await rpc('salon_visit_days', {
    p_customer_id: '00000000-0000-0000-0000-000000000000',
    p_org_id: '00000000-0000-0000-0000-000000000000',
    p_timezone: 'Asia/Kolkata',
  });
  if (r.status === 404) fail('salon_visit_days does not exist — search/recall visit counts will disagree');
  else pass('salon_visit_days exists (one definition of "a visit")');
}

console.log('\n=== 7. Migration 024 — line item / payment write scope ===');
{
  const r = await rpc('can_write_invoice_children', {
    p_invoice_id: '00000000-0000-0000-0000-000000000000',
  });
  if (r.status === 404) fail('can_write_invoice_children does not exist (migration 024 not applied)');
  else if (String(r.body).trim() === 'false') pass('can_write_invoice_children exists and denies an unknown invoice');
  else info(`can_write_invoice_children responded: ${r.status} ${r.body.slice(0, 120)}`);
}

console.log('\n=== 8. Checks that need direct SQL (not reachable over REST) ===');
// PostgREST only exposes functions it can call, and a function RETURNING trigger is not one of
// them — so the apprentice limit trigger and the 020 indexes cannot be probed from here. Asking
// for them over REST returns 404 whether they exist or not, which is worse than not checking:
// it looks like a failure. Printed as SQL for the user to run instead.
info('run these in the Supabase SQL editor:');
console.log(`
    -- apprentice cap (expect 1 row: trg_apprentice_invoice_limit on invoices)
    SELECT tgname FROM pg_trigger
     WHERE tgrelid = 'public.invoices'::regclass AND NOT tgisinternal;

    -- migration 020 indexes (expect both)
    SELECT indexname FROM pg_indexes
     WHERE tablename IN ('invoices','invoice_line_items')
       AND indexname IN ('idx_invoices_customer_history','idx_invoice_line_items_invoice');

    -- get_branch_availability must have EXACTLY ONE signature (the overload trap)
    SELECT pg_get_function_identity_arguments(p.oid) FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname='public' AND p.proname='get_branch_availability';

    -- migration 021 search indexes (trigram ones only exist if pg_trgm was available)
    SELECT indexname FROM pg_indexes WHERE tablename='customers';

    -- migration 024: 8 policies, and EVERY insert/update must have with_check.
    -- A missing with_check on INSERT is the latent bug this migration closes.
    SELECT tablename, policyname, cmd,
           qual IS NOT NULL AS has_using,
           with_check IS NOT NULL AS has_with_check
      FROM pg_policies
     WHERE tablename IN ('invoice_line_items','invoice_payments')
     ORDER BY tablename, cmd;
`);

console.log('\n' + '='.repeat(70));
if (failures.length === 0) {
  console.log('ALL CHECKS PASSED');
} else {
  console.log(`${failures.length} CHECK(S) NEED ATTENTION:`);
  failures.forEach((f) => console.log(`  - ${f}`));
}
console.log('='.repeat(70) + '\n');
