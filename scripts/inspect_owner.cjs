const fs = require('fs');
const path = require('path');
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js'));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function main() {
  const ownerId = 'd80c06ba-afe8-41e1-9caa-9ba09ca5b863';
  const { data: userData, error } = await supabase.auth.admin.getUserById(ownerId);
  console.log('owner user record:', JSON.stringify(userData?.user?.app_metadata), error);

  const { data: users } = await supabase.from('users').select('*').eq('id', ownerId);
  console.log('users table row:', JSON.stringify(users));

  const { data: sba } = await supabase.from('staff_branch_assignments').select('*').eq('user_id', ownerId);
  console.log('staff_branch_assignments for owner:', JSON.stringify(sba));

  // Check for any OTHER memberships/staff across the org (in case owner isn't alone)
  const { data: allMem } = await supabase.from('memberships').select('*').eq('org_id', '2750b046-6f77-4052-90d8-cb11aa575b12');
  console.log('all memberships in org:', JSON.stringify(allMem));
}
main().catch(console.error);
