const fs = require('fs');
const path = require('path');
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js'));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function main() {
  const branches = {
    kothrud: '4fa0815b-fa9d-4f32-a324-e9bb5eb84d2e',
    baner: '8fb1c11f-e808-489e-ab8e-1d0b27f5e853',
    'viman-nagar': '3b417396-c41c-4061-a820-8382fd2fd71f',
  };

  for (const [key, id] of Object.entries(branches)) {
    const { data: hours, error: hErr } = await supabase.rpc('get_public_hours', { p_branch_id: id });
    console.log(`${key} hours rows:`, hours?.length, hErr?.message || '');

    const { data: services, error: sErr } = await supabase.rpc('get_public_services', { p_branch_id: id });
    console.log(`${key} services rows:`, services?.length, sErr?.message || '');

    const { data: avail, error: aErr } = await supabase.rpc('get_branch_availability', {
      p_branch_id: id, p_date: '2026-08-05', p_duration_minutes: 30
    });
    console.log(`${key} availability rows for 2026-08-05:`, avail?.length, aErr?.message || '');
  }

  // Confirm no leftover reference to trance anywhere
  const { data: orgCheck } = await supabase.from('organizations').select('name').ilike('name', '%trance%');
  console.log('\norgs still named *trance*:', JSON.stringify(orgCheck));

  const { data: branchCheck } = await supabase.from('branches').select('name,slug').ilike('slug', '%trance%');
  console.log('branches with slug containing *trance*:', JSON.stringify(branchCheck));
}
main().catch(console.error);
