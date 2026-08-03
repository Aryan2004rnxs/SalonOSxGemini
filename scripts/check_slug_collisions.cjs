const fs = require('fs');
const path = require('path');
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js'));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function main() {
  const candidates = ['texture', 'texture-kothrud', 'texture-baner', 'texture-viman-nagar'];
  const { data: orgs } = await supabase.from('organizations').select('id,name,slug').in('slug', candidates);
  const { data: branches } = await supabase.from('branches').select('id,name,slug').in('slug', candidates);
  console.log('org collisions:', JSON.stringify(orgs));
  console.log('branch collisions:', JSON.stringify(branches));
}
main().catch(console.error);
