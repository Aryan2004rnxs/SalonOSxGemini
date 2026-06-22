import dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });

async function test() {
  const url = process.env.VITE_SUPABASE_URL + '/rest/v1/active_campaigns?select=id,applies_to_all_customers,target_customer_ids,campaign_offers(id,title,discount_type,discount_value,applies_to_all_services,offer_services(catalog_item_id))';
  
  const response = await fetch(url, {
    headers: {
      'apikey': process.env.VITE_SUPABASE_ANON_KEY,
      'Authorization': 'Bearer ' + process.env.VITE_SUPABASE_ANON_KEY
    }
  });
  
  const text = await response.text();
  console.log("Status:", response.status);
  console.log("Response:", text);
}
test();
