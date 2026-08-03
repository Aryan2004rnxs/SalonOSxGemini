const fs = require('fs');
const path = require('path');
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js'));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function main() {
  const { data: org2 } = await supabase.from('organizations').select('*').eq('id', '16cc00bc-2cca-431a-bcb6-6b08921410d5');
  console.log('org 16cc00bc:', JSON.stringify(org2));

  const { data: branch2 } = await supabase.from('branches').select('*').eq('id', '50ce6d58-f5d3-4b37-a261-99bade4f14f8');
  console.log('branch 50ce6d58:', JSON.stringify(branch2));

  const { data: mem2 } = await supabase.from('memberships').select('*').eq('org_id', '16cc00bc-2cca-431a-bcb6-6b08921410d5');
  console.log('memberships in org 16cc00bc:', JSON.stringify(mem2));

  // all orgs, to get the full picture
  const { data: allOrgs } = await supabase.from('organizations').select('id,name,slug,created_at').order('created_at');
  console.log('ALL orgs:', JSON.stringify(allOrgs));
}
main().catch(console.error);
