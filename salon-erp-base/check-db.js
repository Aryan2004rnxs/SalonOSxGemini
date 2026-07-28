import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
dotenv.config({ path: './.env.local' });

const supabaseUrl = process.env.VITE_SUPABASE_URL;
const supabaseKey = process.env.VITE_SUPABASE_ANON_KEY;

const supabase = createClient(supabaseUrl, supabaseKey);

async function check() {
    console.log('Fetching branches...');
    const { data, error } = await supabase
        .from('branches')
        .select('id, branch_name, is_active, organizations(name)')
        .order('branch_name');
        
    console.log('Error:', error);
    console.log('Data:', data);
    
    // Also check organizations directly
    const { data: orgData, error: orgErr } = await supabase.from('organizations').select('id, name');
    console.log('Org Error:', orgErr);
    console.log('Org Data:', orgData);
}

check();
