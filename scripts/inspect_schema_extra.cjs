const fs = require('fs');
const path = require('path');
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js'));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function main() {
  const { data: catCols, error: e1 } = await supabase.from('catalog_items').select('*').limit(1);
  console.log('catalog_items sample:', JSON.stringify(catCols), e1);

  const { data: hours } = await supabase.from('branch_operating_hours').select('*').eq('branch_id','4fa0815b-fa9d-4f32-a324-e9bb5eb84d2e');
  console.log('operating hours for Trance:', JSON.stringify(hours));

  const { data: bset } = await supabase.from('branch_booking_settings').select('*').eq('branch_id','4fa0815b-fa9d-4f32-a324-e9bb5eb84d2e');
  console.log('booking settings:', JSON.stringify(bset));

  const { data: staff } = await supabase.from('memberships').select('*').eq('org_id','2750b046-6f77-4052-90d8-cb11aa575b12');
  console.log('memberships:', JSON.stringify(staff));
}
main().catch(console.error);
