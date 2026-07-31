const { createClient } = require('@supabase/supabase-js');
const supabase = createClient('https://xtvobisolpgiinvqpcrv.supabase.co', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh0dm9iaXNvbHBnaWludnFwY3J2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzc5ODY5NjEsImV4cCI6MjA5MzU2Mjk2MX0.kBjto3VcYRQIbTJSmPgxV0iH1rjY8Qm6u69-7gJzTts');
async function test() {
  const { data } = await supabase.from('customers').select('*').ilike('full_name', '%Shana%');
  console.log(data);
}
test();
