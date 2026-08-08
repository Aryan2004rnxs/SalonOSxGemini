/**
 * Generates `salon-erp-base/docs/migrations/ai/ai_10_seed_festivals.sql` from the CSVs in
 * `docs/data/`.
 *
 * WHY A BUILD STEP AND NOT HAND-WRITTEN SQL
 * -----------------------------------------
 * A wrong Diwali date is a wrong campaign in front of every customer of every salon
 * simultaneously, on the busiest week of the salon year. The CSV is the interface because a
 * spreadsheet is what someone will actually edit in 2028; the SQL is a build artefact.
 *
 * The validation below — not the file format — is what keeps this correct in 2028, when
 * whoever does the annual update is in a hurry. There are five refusal conditions, and the
 * script exits non-zero without writing anything if any of them fires:
 *
 *   1. A calendar row with a blank `source_url`. Every lunar date is cited or absent; it is
 *      never inferred. "Two days before Lakshmi Puja" is reasoning, not a source.
 *   2. A `festival_code` not present in `festivals.csv`. Catches typos and renames.
 *   3. Any date in the past. A past date cannot be a campaign trigger, so its presence means
 *      the file was not actually updated.
 *   4. Runway under 18 months from today. THIS IS THE IMPORTANT ONE. A stale festival
 *      calendar fails OPEN: with no future rows, every festival gate passes and the engine
 *      discounts straight through Diwali. An alarm beside the data is not enough — the
 *      refusal has to be in the path of the person who has to fix it.
 *   5. Structural problems: duplicate (code, date), `end_date` disagreeing with `is_range`,
 *      an unknown `sensitivity_class`, a `service_categories` value outside the five in
 *      `catalog_items.category`, or a `region_scope` code with no entry in STATE_ALIASES.
 *
 * Read-only against the database — it never connects to one. It reads three CSVs and writes
 * one SQL file. Safe to re-run; the output is deterministic given the same inputs.
 *
 *   node scripts/build_festival_seed.mjs            # write the migration
 *   node scripts/build_festival_seed.mjs --check    # validate only, write nothing (CI)
 *
 * THE GENERATED SQL ALSO DEFINES A CONTRACT. `ai_07_festivals.sql` must create
 * `ai.festivals` and `ai.festival_calendar` with exactly the columns written below. If the
 * two disagree, this seed fails to apply — which is the correct place to find out.
 */
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, basename } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const dataDir = resolve(root, 'docs', 'data');
const outPath = resolve(
  root, 'salon-erp-base', 'docs', 'migrations', 'ai', 'ai_10_seed_festivals.sql',
);

const CHECK_ONLY = process.argv.includes('--check');
const RUNWAY_MONTHS = 18;

/** `catalog_items.category CHECK (...)` — 009_portal_categories_offers.sql:105. */
const CATEGORIES = new Set(['HAIR', 'COLOUR', 'SKIN', 'NAILS', 'GROOMING']);

/** Gate B of the three-gate sensitivity model. See opportunities/04-festival.md §2.5. */
const SENSITIVITY = new Set(['SECULAR', 'CULTURAL_BROAD', 'REGIONAL_ONLY', 'IDENTITY_BOUND']);

const IMPORTANCE = new Set(['NONE', 'MINOR', 'MAJOR']);

/**
 * `salon_profiles.state` is a FREE-TEXT optional input — `ProfileTab.tsx:226` renders a plain
 * 100-char text box with the placeholder "Maharashtra", saved as `state.trim() || null`. So the
 * column holds "Maharashtra", "maharashtra", "MH", or NULL, and comparing it directly against
 * a `region_scope` of {'MH'} would never match a single real row.
 *
 * Hence `ai.state_code()` in the generated SQL, built from this map. Every key is lowercased
 * and stripped of non-letters before lookup, so "Maharashtra ", "MAHARASHTRA" and "M.H." all
 * resolve. An unrecognised or NULL state returns NULL, which fails the region test — a salon
 * that never filled in its address gets capacity copy, never a regional greeting. Fail closed.
 */
const STATE_ALIASES = {
  AN: ['andamanandnicobarislands', 'andamannicobar'],
  AP: ['andhrapradesh'],
  AR: ['arunachalpradesh'],
  AS: ['assam'],
  BR: ['bihar'],
  CH: ['chandigarh'],
  CG: ['chhattisgarh', 'chattisgarh'],
  DL: ['delhi', 'newdelhi', 'nctofdelhi', 'nationalcapitalterritoryofdelhi'],
  GA: ['goa'],
  GJ: ['gujarat'],
  HR: ['haryana'],
  HP: ['himachalpradesh'],
  JK: ['jammuandkashmir', 'jammukashmir'],
  JH: ['jharkhand'],
  KA: ['karnataka'],
  KL: ['kerala'],
  LA: ['ladakh'],
  MP: ['madhyapradesh'],
  MH: ['maharashtra'],
  MN: ['manipur'],
  ML: ['meghalaya'],
  MZ: ['mizoram'],
  NL: ['nagaland'],
  OD: ['odisha', 'orissa'],
  PY: ['puducherry', 'pondicherry'],
  PB: ['punjab'],
  RJ: ['rajasthan'],
  SK: ['sikkim'],
  TN: ['tamilnadu'],
  TG: ['telangana'],
  TR: ['tripura'],
  UP: ['uttarpradesh'],
  UK: ['uttarakhand', 'uttaranchal'],
  WB: ['westbengal'],
};

/* ─── CSV ────────────────────────────────────────────────────────── */

/**
 * RFC4180-ish: quoted fields, embedded commas, doubled quotes. Deliberately not a regex split
 * — `source_note` is free text an author will eventually put a comma in, and a silently
 * misaligned row is the one failure mode this whole script exists to prevent.
 */
function parseCsv(text, file) {
  const rows = [];
  let field = '';
  let row = [];
  let quoted = false;
  let i = 0;

  const endField = () => { row.push(field); field = ''; };
  const endRow = () => { endField(); rows.push(row); row = []; };

  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i += 1; continue;
      }
      field += c; i += 1; continue;
    }
    if (c === '"') { quoted = true; i += 1; continue; }
    if (c === ',') { endField(); i += 1; continue; }
    if (c === '\r') { i += 1; continue; }
    if (c === '\n') { endRow(); i += 1; continue; }
    field += c; i += 1;
  }
  if (field !== '' || row.length) endRow();
  if (quoted) die(`${file}: unterminated quoted field`);

  const nonEmpty = rows.filter((r) => r.some((v) => v.trim() !== ''));
  if (!nonEmpty.length) die(`${file}: empty`);

  const header = nonEmpty[0].map((h) => h.trim());
  return nonEmpty.slice(1).map((r, n) => {
    if (r.length !== header.length) {
      die(`${file}: row ${n + 2} has ${r.length} fields, header has ${header.length}`);
    }
    return Object.fromEntries(header.map((h, k) => [h, r[k].trim()]));
  });
}

const problems = [];
const note = (m) => problems.push(m);
function die(m) { console.error(`FATAL: ${m}`); process.exit(1); }

const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
const arr = (vals) => (vals.length ? `ARRAY[${vals.map(q).join(', ')}]::TEXT[]` : `'{}'::TEXT[]`);
const nullable = (v) => (v ? q(v) : 'NULL');

/* ─── Load ───────────────────────────────────────────────────────── */

const festivals = parseCsv(readFileSync(resolve(dataDir, 'festivals.csv'), 'utf8'), 'festivals.csv');

const calendarFiles = readdirSync(dataDir)
  .filter((f) => /^festival_calendar_\d{4}\.csv$/.test(f))
  .sort();
if (!calendarFiles.length) die('no festival_calendar_<year>.csv files in docs/data/');

const calendar = calendarFiles.flatMap((f) => {
  const rows = parseCsv(readFileSync(resolve(dataDir, f), 'utf8'), f);
  return rows.map((r) => ({ ...r, _file: basename(f) }));
});

/* ─── Validate identities ────────────────────────────────────────── */

const byCode = new Map();
for (const f of festivals) {
  const code = f.festival_code;
  if (!code) { note('festivals.csv: a row has no festival_code'); continue; }
  if (!/^[A-Z][A-Z0-9_]*$/.test(code)) note(`festivals.csv: ${code} is not UPPER_SNAKE_CASE`);
  if (byCode.has(code)) note(`festivals.csv: duplicate festival_code ${code}`);
  if (!f.display_name) note(`${code}: display_name is required`);

  if (!SENSITIVITY.has(f.sensitivity_class)) {
    note(`${code}: sensitivity_class '${f.sensitivity_class}' is not one of ${[...SENSITIVITY].join('|')}`);
  }

  const scope = (f.region_scope || '').split('|').map((s) => s.trim()).filter(Boolean);
  if (!scope.length) note(`${code}: region_scope is required (use ALL for nationwide)`);
  for (const s of scope) {
    if (s !== 'ALL' && !STATE_ALIASES[s]) {
      note(`${code}: region_scope '${s}' has no entry in STATE_ALIASES — add it or fix the code`);
    }
  }
  if (scope.includes('ALL') && scope.length > 1) {
    note(`${code}: region_scope mixes ALL with state codes — ALL already means nationwide`);
  }
  if (f.sensitivity_class === 'REGIONAL_ONLY' && scope.includes('ALL')) {
    note(`${code}: REGIONAL_ONLY with region_scope ALL is contradictory — a region-only festival needs states`);
  }

  const cats = (f.service_categories || '').split('|').map((s) => s.trim()).filter(Boolean);
  if (!cats.length) note(`${code}: service_categories is required`);
  for (const c of cats) {
    if (!CATEGORIES.has(c)) {
      note(`${code}: service_categories '${c}' is not in catalog_items.category (${[...CATEGORIES].join('|')})`);
    }
  }

  for (const k of ['def_mens', 'def_womens', 'def_unisex']) {
    if (!IMPORTANCE.has(f[k])) note(`${code}: ${k} '${f[k]}' is not NONE|MINOR|MAJOR`);
  }

  const lead = Number(f.lead_days);
  if (!Number.isInteger(lead) || lead < 0 || lead > 60) {
    note(`${code}: lead_days '${f.lead_days}' must be an integer 0–60`);
  }
  if (f.is_range !== 'true' && f.is_range !== 'false') {
    note(`${code}: is_range must be exactly 'true' or 'false'`);
  }

  byCode.set(code, { ...f, _scope: scope, _cats: cats, _lead: lead, _range: f.is_range === 'true' });
}

/* ─── Validate instances ─────────────────────────────────────────── */

// "Today" in IST, never UTC. toISOString() would read as yesterday for the first 5h30m of
// every IST day, which lets an already-past date slip through the refusal below and pulls the
// runway floor a day early. Same reason the plan insists every date window is branch-local.
const todayIso = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

const [tYear, tMonth, tDay] = todayIso.split('-').map(Number);
// Date.UTC rolls the month overflow into the year for us; built in UTC so the slice below
// cannot shift the day back out again. On a day-of-month the target month lacks (31 Aug + 18
// → 31 Feb) it overflows forward to 2 Mar, making the floor LATER and so demanding slightly
// more runway. That is the safe direction — do not "fix" it by clamping to month-end.
const runwayIso = new Date(Date.UTC(tYear, tMonth - 1 + RUNWAY_MONTHS, tDay))
  .toISOString()
  .slice(0, 10);

const seen = new Set();
let maxDate = '';
const instances = [];

for (const r of calendar) {
  const where = `${r._file}: ${r.festival_code || '(no code)'} ${r.date || '(no date)'}`;

  // Refusal 2 — unknown code.
  const identity = byCode.get(r.festival_code);
  if (!identity) { note(`${where}: festival_code is not in festivals.csv`); continue; }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date)) { note(`${where}: date must be YYYY-MM-DD`); continue; }
  // Reject 2026-02-31 and friends: round-tripping through Date catches every impossible date.
  if (new Date(`${r.date}T00:00:00Z`).toISOString().slice(0, 10) !== r.date) {
    note(`${where}: not a real calendar date`);
    continue;
  }

  // Refusal 1 — uncited date. The whole reason this script exists.
  if (!r.source_url) {
    note(`${where}: source_url is blank. Cite the date or delete the row — never infer a lunar date.`);
  } else if (!/^https?:\/\/\S+$/.test(r.source_url)) {
    note(`${where}: source_url '${r.source_url}' is not a URL`);
  }

  // Refusal 3 — past date.
  if (r.date < todayIso) note(`${where}: date is in the past (today is ${todayIso})`);

  const key = `${r.festival_code}|${r.date}`;
  if (seen.has(key)) note(`${where}: duplicate (festival_code, date)`);
  seen.add(key);

  if (identity._range && !r.end_date) note(`${where}: is_range=true so end_date is required`);
  if (!identity._range && r.end_date) note(`${where}: is_range=false so end_date must be blank`);
  if (r.end_date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.end_date)) note(`${where}: end_date must be YYYY-MM-DD`);
    else if (r.end_date < r.date) note(`${where}: end_date is before date`);
  }

  if (r.date > maxDate) maxDate = r.date;
  instances.push(r);
}

// Refusal 4 — runway. The one that stops a stale calendar from failing open.
if (!instances.length) {
  note('no calendar instances at all — the festival gate would pass unconditionally');
} else if (maxDate < runwayIso) {
  note(
    `RUNWAY TOO SHORT: last festival is ${maxDate}, need at least ${runwayIso} ` +
    `(${RUNWAY_MONTHS} months from ${todayIso}). Add next year's calendar CSV. ` +
    'A stale calendar fails OPEN — every festival gate passes and the engine discounts through Diwali.',
  );
}

// Advisory, not a refusal: an identity with no upcoming instance. MUHURAT_SEASON is the known
// case — it needs a panchang source that none of the festival calendars carry. Reported so it
// stays visible instead of quietly reading as "no festivals coming".
const withInstances = new Set(instances.map((r) => r.festival_code));
const orphans = [...byCode.keys()].filter((c) => !withInstances.has(c));

if (problems.length) {
  console.error(`\nREFUSING TO EMIT — ${problems.length} problem(s):\n`);
  problems.forEach((p) => console.error(`  - ${p}`));
  console.error('\nNothing was written.\n');
  process.exit(1);
}

/* ─── Emit ───────────────────────────────────────────────────────── */

const stateCases = Object.entries(STATE_ALIASES)
  .flatMap(([code, aliases]) => [code.toLowerCase(), ...aliases].map((a) => ({ code, a })))
  .map(({ code, a }) => `        WHEN ${q(a)} THEN ${q(code)}`)
  .join('\n');

const identityRows = [...byCode.values()].map((f) => `  (${[
  q(f.festival_code),
  q(f.display_name),
  nullable(f.group_code),
  arr(f._scope),
  q(f.sensitivity_class),
  q(f.def_mens),
  q(f.def_womens),
  q(f.def_unisex),
  arr(f._cats),
  String(f._lead),
  f._range ? 'TRUE' : 'FALSE',
].join(', ')})`).join(',\n');

const instanceRows = instances
  .slice()
  .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.festival_code.localeCompare(b.festival_code)))
  .map((r) => `  (${[
    q(r.festival_code),
    q(r.date),
    r.end_date ? q(r.end_date) : 'NULL',
    q(r.source_url),
    nullable(r.source_note),
  ].join(', ')})`)
  .join(',\n');

const clusters = [...new Set([...byCode.values()].map((f) => f.group_code).filter(Boolean))];

const sql = `-- ============================================================================
-- ai_10_seed_festivals.sql — festival identities and dated instances
--
-- GENERATED FILE. Do not edit by hand.
--   source:    docs/data/festivals.csv
--              ${calendarFiles.join('\n--              ')}
--   generator: scripts/build_festival_seed.mjs
--   generated: ${todayIso}
--
-- Re-generate with:  node scripts/build_festival_seed.mjs
--
-- WHY THIS IS SEEDED AND NOT FETCHED FROM AN API
-- ---------------------------------------------------------------------------
-- No API knows the question. The fact the engine needs is "does grooming demand spike for a
-- women's salon in Pune", not "is 20 October a public holiday" — and the salon-critical dates
-- (Karwa Chauth, Gudi Padwa, Ganesh visarjan, wedding muhurat) are the ones free tiers handle
-- worst, being lunar and regional. Every date below carries a source_url; the generator
-- refuses to emit a row without one.
--
-- Idempotent: ON CONFLICT DO UPDATE throughout, so re-applying corrects drift rather than
-- erroring. Safe to run on a database that already has last year's seed.
--
-- SCHEMA CONTRACT: ai_07_festivals.sql must create ai.festivals and ai.festival_calendar with
-- exactly these columns. If the two disagree, this file fails to apply — which is the right
-- place to find out.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Gate A of the three-gate sensitivity model needs to compare a festival's region_scope
-- against salon_profiles.state. That column is FREE TEXT: ProfileTab.tsx:226 is a plain
-- 100-char input with the placeholder "Maharashtra", stored as state.trim() || null. So it
-- holds "Maharashtra", "maharashtra", "MH", or NULL — and a direct comparison against
-- ARRAY['MH'] matches nothing.
--
-- ai.state_code() normalises it. Unrecognised or NULL returns NULL, which fails the region
-- test: a salon that never filled in its address gets capacity-framed copy, never a regional
-- greeting. Fail closed.
--
-- IMMUTABLE so it can be used in an index or a generated column later.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ai.state_code(p_state TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_key TEXT;
BEGIN
    IF p_state IS NULL THEN RETURN NULL; END IF;

    -- lowercase, drop everything that is not a letter: "M.H. " and "Madhya  Pradesh" both work
    v_key := regexp_replace(lower(p_state), '[^a-z]', '', 'g');
    IF v_key = '' THEN RETURN NULL; END IF;

    RETURN CASE v_key
${stateCases}
        ELSE NULL
    END;
END;
$$;

REVOKE ALL ON FUNCTION ai.state_code(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai.state_code(TEXT) TO ai_worker;

-- ---------------------------------------------------------------------------
-- Identities — ${byCode.size} rows. These almost never change: a festival's name, who
-- observes it, and which services it drives are not properties of any one year. No org_id;
-- this table is global, exactly like ai.offer_catalog.
--
-- def_mens / def_womens / def_unisex seed ai.branch_festival_importance from
-- branches.salon_type. A men's grooming salon does not care about Karwa Chauth; a women's
-- salon cares enormously. THE OWNER'S OVERRIDE ALWAYS WINS — these defaults exist so the
-- system is safe on day one, not because they are correct for every clientele.
--
-- sensitivity_class is Gate B. An IDENTITY_BOUND festival still runs; what is withheld is the
-- greeting, not the campaign. See opportunities/04-festival.md §2.5.
-- ---------------------------------------------------------------------------
INSERT INTO ai.festivals (
    festival_code, display_name, festival_group_code, region_scope, sensitivity_class,
    default_importance_mens, default_importance_womens, default_importance_unisex,
    service_categories, lead_days, is_range
) VALUES
${identityRows}
ON CONFLICT (festival_code) DO UPDATE SET
    display_name              = EXCLUDED.display_name,
    festival_group_code       = EXCLUDED.festival_group_code,
    region_scope              = EXCLUDED.region_scope,
    sensitivity_class         = EXCLUDED.sensitivity_class,
    default_importance_mens   = EXCLUDED.default_importance_mens,
    default_importance_womens = EXCLUDED.default_importance_womens,
    default_importance_unisex = EXCLUDED.default_importance_unisex,
    service_categories        = EXCLUDED.service_categories,
    lead_days                 = EXCLUDED.lead_days,
    is_range                  = EXCLUDED.is_range;

-- ---------------------------------------------------------------------------
-- Instances — ${instances.length} rows, ${todayIso} through ${maxDate}.
-- This is the yearly two-hour job, and the only part of the festival data that changes.
--
-- Because branch importance is keyed (branch_id, festival_code) with NO DATE, inserting next
-- year's dates automatically inherits every branch's settings. Nothing to migrate, nothing to
-- re-ask.
--
-- ${clusters.length} cluster(s) present: ${clusters.join(', ')}.
-- DIWALI_CLUSTER is load-bearing, not an optimisation: in 2026 Narak Chaturdashi, Lakshmi Puja
-- and Diwali all fall on 2026-11-08, with Govardhan Puja on 11-10 and Bhai Dooj on 11-11.
-- Five named festivals in four days, three on one date. Grouping is the difference between one
-- message and five during the busiest week of the salon year.
-- ---------------------------------------------------------------------------
INSERT INTO ai.festival_calendar (
    festival_code, festival_date, end_date, source_url, source_note
) VALUES
${instanceRows}
ON CONFLICT (festival_code, festival_date) DO UPDATE SET
    end_date    = EXCLUDED.end_date,
    source_url  = EXCLUDED.source_url,
    source_note = EXCLUDED.source_note;
${orphans.length ? `
-- ---------------------------------------------------------------------------
-- Identities with NO upcoming instance: ${orphans.join(', ')}.
-- Not an error. MUHURAT_SEASON is the known case — wedding muhurat is a per-panchang date
-- range that appears on none of the festival calendars, and it is the highest-revenue window
-- in a salon's year. It needs its own source. Until then the staleness guard reports it
-- honestly rather than treating its absence as "no festivals coming".
-- ---------------------------------------------------------------------------
` : ''}
-- ---------------------------------------------------------------------------
-- Verification. Both queries should return zero rows.
-- ---------------------------------------------------------------------------
-- an uncited date (should be impossible — the column is NOT NULL and the generator refuses):
--   SELECT * FROM ai.festival_calendar WHERE source_url IS NULL OR source_url = '';
-- an instance whose identity is missing:
--   SELECT c.* FROM ai.festival_calendar c
--     LEFT JOIN ai.festivals f USING (festival_code) WHERE f.festival_code IS NULL;
-- runway (must be at least ${RUNWAY_MONTHS} months out, else the gate fails OPEN):
--   SELECT max(festival_date) FROM ai.festival_calendar;
`;

console.log(`festivals.csv        ${byCode.size} identities`);
console.log(`calendar             ${instances.length} instances from ${calendarFiles.length} file(s)`);
console.log(`runway               ${maxDate} (floor ${runwayIso}) OK`);
if (orphans.length) console.log(`no upcoming instance ${orphans.join(', ')}`);

if (CHECK_ONLY) {
  console.log('\n--check: valid, nothing written.\n');
} else {
  writeFileSync(outPath, sql, 'utf8');
  console.log(`\nwrote ${outPath.replace(root, '.')} (${sql.split('\n').length} lines)\n`);
}
