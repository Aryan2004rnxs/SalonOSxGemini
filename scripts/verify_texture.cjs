const fs = require('fs');
const path = require('path');
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js'));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function main() {
  const ORG_ID = '2750b046-6f77-4052-90d8-cb11aa575b12';

  const { data: org } = await supabase.from('organizations').select('*').eq('id', ORG_ID);
  console.log('org:', JSON.stringify(org, null, 2));

  const { data: branches } = await supabase.from('branches').select('id,name,slug,is_active').eq('org_id', ORG_ID).order('created_at');
  console.log('\nbranches:', JSON.stringify(branches, null, 2));

  const { data: profiles } = await supabase.from('salon_profiles').select('branch_id,tagline,locality,city,pincode,logo_url,cover_image_url,gallery_urls,is_published,amenities').eq('org_id', ORG_ID);
  console.log('\nprofiles:', JSON.stringify(profiles, null, 2));

  const { data: settings } = await supabase.from('branch_booking_settings').select('branch_id,chair_count,cancellation_policy').eq('org_id', ORG_ID);
  console.log('\nsettings:', JSON.stringify(settings, null, 2));

  const { data: sba } = await supabase.from('staff_branch_assignments').select('branch_id,user_id').in('branch_id', branches.map(b=>b.id));
  console.log('\nstaff_branch_assignments:', JSON.stringify(sba, null, 2));

  const { data: menu, count } = await supabase.from('catalog_items').select('name,category,default_price,duration_minutes,branch_id', {count: 'exact'}).eq('org_id', ORG_ID).order('category');
  console.log('\nmenu count:', count);
  console.log('menu:', JSON.stringify(menu, null, 2));

  // RPC as the public portal would call it
  for (const b of branches) {
    const { data: pub, error } = await supabase.rpc('get_public_salon_by_slug', { p_slug: b.slug });
    console.log(`\nget_public_salon_by_slug('${b.slug}') ->`, error ? error.message : JSON.stringify(pub?.[0]?.display_name || pub?.[0]?.branch_name), 'rows:', pub?.length);
  }
  const { data: orgPub } = await supabase.rpc('get_public_salon_by_slug', { p_slug: 'texture' });
  console.log(`\nget_public_salon_by_slug('texture') -> ${orgPub?.length} rows (branch picker)`);
}
main().catch(console.error);
