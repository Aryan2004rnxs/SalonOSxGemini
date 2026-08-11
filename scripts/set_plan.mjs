/**
 * Change a branch's billing plan.
 *
 *   node scripts/set_plan.mjs --list
 *   node scripts/set_plan.mjs --branch <uuid> --plan BILLING_ONLY
 *   node scripts/set_plan.mjs --org <uuid>    --plan FULL
 *
 * ── WHY THIS IS A SCRIPT AND NOT A SCREEN ─────────────────────────────────────────────────
 *
 * branches.plan_code is what the salon pays for, so it must not be writable by the salon.
 * Migration 027 enforces that with a BEFORE UPDATE trigger that raises for any caller carrying
 * JWT claims — which is every app session, and no backend one. The service role has no claims,
 * so this script is the only way to change a plan after signup.
 *
 * Signup itself does NOT go through here: create_new_salon_v2 INSERTs the branch rows, and the
 * trigger only guards UPDATE. That asymmetry is deliberate and is explained in the migration.
 *
 * Reads SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY from the root .env and never prints them.
 * When Razorpay lands, its webhook does exactly what this script does; until then this is the
 * provisioning step after payment arrives.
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
const url = (env.SUPABASE_URL || '').replace(/\/+$/, '');
const key = env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !key) {
  console.error('FATAL: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing from .env');
  process.exit(1);
}

const VALID_PLANS = ['FULL', 'BILLING_ONLY'];

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function rest(path, init = {}) {
  const res = await fetch(`${url}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

async function list() {
  const rows = await rest(
    'branches?select=id,name,plan_code,workflow_mode,is_active,organizations(name)&order=created_at'
  );
  if (!rows.length) {
    console.log('No branches found.');
    return;
  }
  const width = Math.max(...rows.map(r => (r.organizations?.name || '').length), 12);
  console.log('');
  console.log(`${'SALON'.padEnd(width)}  ${'BRANCH'.padEnd(18)}  ${'PLAN'.padEnd(12)}  BRANCH ID`);
  console.log('-'.repeat(width + 60));
  for (const r of rows) {
    const salon = (r.organizations?.name || '—').padEnd(width);
    const branch = (r.name || '—').slice(0, 18).padEnd(18);
    const plan = (r.plan_code || 'FULL').padEnd(12);
    const inactive = r.is_active === false ? '  (inactive)' : '';
    console.log(`${salon}  ${branch}  ${plan}  ${r.id}${inactive}`);
  }
  console.log('');
}

async function setPlan({ branchId, orgId, plan }) {
  const filter = branchId ? `id=eq.${branchId}` : `org_id=eq.${orgId}`;

  const before = await rest(`branches?${filter}&select=id,name,plan_code`);
  if (!before.length) {
    console.error(`FATAL: no branch matched ${filter}`);
    process.exit(1);
  }

  // Shown before the write, not after, because this is the moment somebody either gains or
  // loses access to their customer list. A one-line confirmation of WHICH salon is about to
  // change is cheap; explaining a wrongly-downgraded salon to its owner is not.
  console.log('');
  console.log(`Changing ${before.length} branch(es) to ${plan}:`);
  for (const b of before) {
    console.log(`  ${b.name}  ${b.plan_code || 'FULL'} -> ${plan}`);
  }

  const after = await rest(`branches?${filter}`, {
    method: 'PATCH',
    body: JSON.stringify({ plan_code: plan }),
  });

  console.log('');
  console.log(`Done. ${after.length} row(s) updated.`);

  // The claim, not the column, is what the client reads to pick a shell. RLS reads the column
  // (public.current_plan_code() deliberately does not trust the claim), so data access changes
  // immediately — but the UI will keep showing the old shell on any device whose token predates
  // this until set_user_context re-stamps it.
  console.log('');
  console.log('NOTE: data access changed immediately (RLS reads the branch row, not the token).');
  console.log('      The app UI switches shells only after that user signs out and back in,');
  console.log('      or otherwise re-runs set_user_context. Tell them to reopen the app.');
  console.log('');
}

const plan = (arg('plan') || '').toUpperCase();
const branchId = arg('branch');
const orgId = arg('org');

if (process.argv.includes('--list')) {
  await list();
} else if (!plan || !VALID_PLANS.includes(plan) || (!branchId && !orgId)) {
  console.error('');
  console.error('Usage:');
  console.error('  node scripts/set_plan.mjs --list');
  console.error('  node scripts/set_plan.mjs --branch <uuid> --plan BILLING_ONLY');
  console.error('  node scripts/set_plan.mjs --org <uuid>    --plan FULL');
  console.error('');
  console.error(`  --plan must be one of: ${VALID_PLANS.join(' | ')}`);
  console.error('  BILLING_ONLY = Counter (₹199): billing, finance, staff, AI.');
  console.error('  FULL         = everything, incl. customers, bookings, WhatsApp.');
  console.error('');
  process.exit(1);
} else {
  await setPlan({ branchId, orgId, plan });
}
