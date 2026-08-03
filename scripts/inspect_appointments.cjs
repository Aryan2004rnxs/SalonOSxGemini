const fs = require('fs');
const path = require('path');
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js'));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function main() {
  const branchId = '4fa0815b-fa9d-4f32-a324-e9bb5eb84d2e';
  const { count: apptCount } = await supabase.from('appointments').select('*', { count: 'exact', head: true }).eq('branch_id', branchId);
  console.log('appointments for Kothrud branch:', apptCount);

  const { count: custCount } = await supabase.from('customers').select('*', { count: 'exact', head: true }).eq('branch_id', branchId);
  console.log('customers for Kothrud branch:', custCount);

  const { count: invCount } = await supabase.from('invoices').select('*', { count: 'exact', head: true }).eq('branch_id', branchId);
  console.log('invoices for Kothrud branch:', invCount);
}
main().catch(console.error);
