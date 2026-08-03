const fs = require('fs');
const path = require('path');
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js'));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function main() {
  const branches = ['4fa0815b-fa9d-4f32-a324-e9bb5eb84d2e', '8fb1c11f-e808-489e-ab8e-1d0b27f5e853', '3b417396-c41c-4061-a820-8382fd2fd71f'];
  const { data: wallets } = await supabase.from('branches').select('id,name,message_wallet_balance,enable_whatsapp').in('id', branches);
  console.log('wallet balances:', JSON.stringify(wallets, null, 2));

  const { data: adminPerms } = await supabase.from('admin_whatsapp_permissions').select('*').in('branch_id', branches);
  console.log('\nadmin_whatsapp_permissions:', JSON.stringify(adminPerms, null, 2));

  const { data: mgrSettings } = await supabase.from('branch_whatsapp_settings').select('*').in('branch_id', branches);
  console.log('\nbranch_whatsapp_settings:', JSON.stringify(mgrSettings, null, 2));

  const { data: appts } = await supabase.from('appointments').select('id,branch_id,customer_phone,appointment_date,created_at,confirmation_sent_at,source').in('branch_id', branches).order('created_at', {ascending: false}).limit(15);
  console.log('\nrecent appointments:', JSON.stringify(appts, null, 2));
}
main().catch(console.error);
