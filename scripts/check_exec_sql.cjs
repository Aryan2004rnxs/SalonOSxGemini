const fs = require('fs');
const path = require('path');
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js'));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function main() {
  // Look for any existing generic SQL-exec RPC in this project
  for (const fn of ['exec_sql', 'execute_sql', 'run_sql', 'sql_exec']) {
    const { data, error } = await supabase.rpc(fn, { query: 'select 1' }).catch(e => ({ error: e }));
    console.log(fn, '->', error ? error.message : JSON.stringify(data));
  }
}
main();
