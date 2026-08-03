const fs = require('fs');
const path = require('path');
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js'));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function main() {
  // Look at ALL appointments for phone 9022620311 across time to see the full pattern
  const { data: apptsByPhone } = await supabase.from('appointments').select('id,branch_id,appointment_date,start_time,created_at,confirmation_sent_at,status').eq('customer_phone', '9022620311').order('created_at');
  console.log('all appointments for 9022620311:', JSON.stringify(apptsByPhone, null, 2));

  // Check message_wallet_transactions or similar audit table if it exists
  const { data: txns, error: txErr } = await supabase.from('message_wallet_transactions').select('*').eq('branch_id', '4fa0815b-fa9d-4f32-a324-e9bb5eb84d2e').order('created_at', {ascending:false}).limit(10);
  console.log('\nwallet transactions:', JSON.stringify(txns), txErr?.message);

  // whatsapp_messages table if exists
  const { data: msgs, error: msgErr } = await supabase.from('whatsapp_messages').select('*').order('created_at', {ascending:false}).limit(10);
  console.log('\nwhatsapp_messages:', JSON.stringify(msgs), msgErr?.message);
}
main().catch(console.error);
