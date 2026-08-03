const fs = require('fs');
const path = require('path');
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js'));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function main() {
  // Confirm resolve_org_slugs RPC exists and is callable with service role
  const { data: rpcTest, error: rpcErr } = await supabase.rpc('resolve_org_slugs', { p_org_id: '2750b046-6f77-4052-90d8-cb11aa575b12', p_force: false });
  console.log('resolve_org_slugs (dry, force=false) result:', JSON.stringify(rpcTest), rpcErr);

  const { data: bset } = await supabase.from('branch_booking_settings').select('branch_id,chair_count,max_concurrent_bookings,is_booking_enabled').eq('branch_id','4fa0815b-fa9d-4f32-a324-e9bb5eb84d2e');
  console.log('bset cols:', JSON.stringify(bset));

  // check catalog_items constraint values again + existing item full row
  const { data: existingItem } = await supabase.from('catalog_items').select('*').eq('org_id','2750b046-6f77-4052-90d8-cb11aa575b12');
  console.log('existing catalog items:', JSON.stringify(existingItem));

  // check storage bucket exists
  const { data: buckets, error: bucketErr } = await supabase.storage.listBuckets();
  console.log('buckets:', JSON.stringify(buckets?.map(b=>b.name)), bucketErr);
}
main().catch(console.error);
