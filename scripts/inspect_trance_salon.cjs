// Read-only inspection script. No writes.
const fs = require('fs');
const path = require('path');
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js'));

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function main() {
  const { data: orgs, error: orgErr } = await supabase
    .from('organizations')
    .select('*')
    .ilike('name', '%trance%');
  console.log('=== organizations matching "trance" ===');
  console.log(JSON.stringify(orgs, null, 2));
  if (orgErr) console.error(orgErr);

  if (orgs && orgs.length) {
    for (const org of orgs) {
      const { data: branches } = await supabase
        .from('branches')
        .select('*')
        .eq('org_id', org.id);
      console.log(`\n=== branches for org ${org.name} (${org.id}) ===`);
      console.log(JSON.stringify(branches, null, 2));

      const { data: profiles } = await supabase
        .from('salon_profiles')
        .select('*')
        .eq('org_id', org.id);
      console.log(`\n=== salon_profiles for org ${org.name} ===`);
      console.log(JSON.stringify(profiles, null, 2));

      const { data: catalog } = await supabase
        .from('catalog_items')
        .select('*')
        .eq('org_id', org.id);
      console.log(`\n=== catalog_items for org ${org.name} ===`);
      console.log(JSON.stringify(catalog, null, 2));
    }
  }
}

main().catch(console.error);
