const fs = require('fs');
const path = require('path');
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js'));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function main() {
  const { data } = await supabase.from('appointments').select('id,branch_id,appointment_date,start_time,created_at,confirmation_sent_at,status,source').eq('customer_phone', '7447832318').order('created_at', {ascending: false}).limit(10);
  console.log(JSON.stringify(data, null, 2));
}
main().catch(console.error);
