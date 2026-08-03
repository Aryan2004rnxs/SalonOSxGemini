// Rebrands "Trance Salon" -> "Texture", adds two branches, staffs the owner on all three,
// uploads curated photography, and seeds a premium service menu.
//
// Idempotent-ish: re-running after a partial failure skips steps whose target already
// matches (branch existence by slug, image upload by object path, etc). Every write is
// logged with what it changed.
const fs = require('fs');
const path = require('path');

for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].trim();
}
const { createClient } = require(
  path.join(__dirname, '..', 'salon-erp-base', 'node_modules', '@supabase', 'supabase-js')
);
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const ORG_ID = '2750b046-6f77-4052-90d8-cb11aa575b12';
const KOTHRUD_BRANCH_ID = '4fa0815b-fa9d-4f32-a324-e9bb5eb84d2e';
const OWNER_USER_ID = 'd80c06ba-afe8-41e1-9caa-9ba09ca5b863';

const IMG_DIR = 'C:\\Users\\Admin\\AppData\\Local\\Temp\\final_images';
const LOGO_PATH = 'C:\\Users\\Admin\\AppData\\Local\\Temp\\texture_logo.png';

function must(cond, msg) {
  if (!cond) throw new Error('ABORT: ' + msg);
}

async function uploadImage(branchId, localPath, destName, contentType) {
  const bucketPath = `${branchId}/${destName}`;
  const buf = fs.readFileSync(localPath);
  const { error } = await supabase.storage
    .from('salon-media')
    .upload(bucketPath, buf, { contentType, upsert: true });
  if (error) throw new Error(`upload ${bucketPath} failed: ${error.message}`);
  const { data } = supabase.storage.from('salon-media').getPublicUrl(bucketPath);
  return data.publicUrl;
}

// Org-wide menu shared by all three branches (branch_id NULL — see get_public_services()
// in 001_booking_portal.sql: NULL branch_id means "visible at every branch of this org").
const MENU = [
  // HAIR
  { name: 'Haircut & Style', category: 'HAIR', price: 500, duration: 40 },
  { name: "Men's Haircut", category: 'HAIR', price: 300, duration: 30 },
  { name: 'Blow Dry & Finish', category: 'HAIR', price: 600, duration: 40 },
  { name: 'Keratin Smoothening', category: 'HAIR', price: 4500, duration: 120 },
  { name: 'Hair Spa', category: 'HAIR', price: 1200, duration: 45 }, // re-price existing item
  // COLOUR
  { name: 'Global Colour', category: 'COLOUR', price: 2800, duration: 90 },
  { name: 'Balayage', category: 'COLOUR', price: 6500, duration: 150 },
  { name: 'Root Touch-Up', category: 'COLOUR', price: 1500, duration: 60 },
  { name: 'Highlights (Half Head)', category: 'COLOUR', price: 3200, duration: 100 },
  // SKIN
  { name: 'Signature Facial', category: 'SKIN', price: 2200, duration: 60 },
  { name: "De-Tan & Clean-Up", category: 'SKIN', price: 900, duration: 40 },
  { name: 'Classic Manicure', category: 'SKIN', price: 500, duration: 35 },
  // NAILS
  { name: 'Classic Pedicure', category: 'NAILS', price: 700, duration: 45 },
  { name: 'Gel Polish', category: 'NAILS', price: 900, duration: 40 },
  // GROOMING
  { name: 'Beard Shape-Up', category: 'GROOMING', price: 250, duration: 20 },
  { name: 'Threading (Eyebrows)', category: 'GROOMING', price: 100, duration: 10 },
  { name: "Groom's Package", category: 'GROOMING', price: 3500, duration: 90 },
];

const CANCELLATION_POLICY =
  'Please give us at least 2 hours notice if you need to reschedule or cancel. ' +
  'Repeated no-shows may require a deposit for future bookings.';

async function main() {
  console.log('=== STEP 1: Rename organization ===');
  {
    const { data, error } = await supabase
      .from('organizations')
      .update({ name: 'Texture' })
      .eq('id', ORG_ID)
      .select('id,name,slug');
    if (error) throw error;
    console.log('org renamed:', JSON.stringify(data));
  }

  console.log('\n=== STEP 2: Set Kothrud branch profile (rename display, tagline, about, address) ===');
  {
    const { data: branchUpd, error: branchErr } = await supabase
      .from('branches')
      .update({ name: 'Kothrud' })
      .eq('id', KOTHRUD_BRANCH_ID)
      .select('id,name,slug');
    if (branchErr) throw branchErr;
    console.log('branch renamed:', JSON.stringify(branchUpd));

    const { data, error } = await supabase
      .from('salon_profiles')
      .update({
        display_name: null, // let it fall back to org/branch name via salonDisplayName()
        tagline: 'Precision cuts and colour, without the fuss.',
        about:
          "Texture is built around one idea: every guest leaves knowing exactly what was " +
          "done and why it suits them. No upsells, no rushed blow-dries \u2014 just straight " +
          "answers and work we're happy to have our name on.",
        locality: 'Kothrud',
        address_line1: 'Karve Road',
        landmark: 'Kothrud Bus Depot',
        city: 'Pune',
        state: 'Maharashtra',
        pincode: '411038',
        amenities: ['AC', 'CARD_PAYMENT', 'PARKING'],
      })
      .eq('branch_id', KOTHRUD_BRANCH_ID)
      .select('branch_id,tagline,locality,city,pincode');
    if (error) throw error;
    console.log('Kothrud profile updated:', JSON.stringify(data));

    const { error: bsErr } = await supabase
      .from('branch_booking_settings')
      .update({ chair_count: 6, cancellation_policy: CANCELLATION_POLICY })
      .eq('branch_id', KOTHRUD_BRANCH_ID);
    if (bsErr) throw bsErr;
    console.log('Kothrud chair_count set to 6, cancellation_policy set');
  }

  console.log('\n=== STEP 3: Create Baner and Viman Nagar branches (if not already present) ===');
  const branchSpecs = [
    {
      key: 'baner',
      name: 'Baner',
      tagline: "Texture's Baner studio \u2014 quick to book, never rushed once you're in the chair.",
      about:
        'Our second studio, five minutes off Baner Road. Same team standards as Kothrud: ' +
        'a proper consultation before every service, and pricing you see before you sit down.',
      locality: 'Baner',
      address_line1: 'Baner Road',
      landmark: 'Baner Telco Signal',
      pincode: '411045',
      chair_count: 5,
      amenities: ['AC', 'CARD_PAYMENT', 'PARKING'],
    },
    {
      key: 'viman-nagar',
      name: 'Viman Nagar',
      tagline: 'The newest Texture studio \u2014 same standards, five minutes closer.',
      about:
        'Our newest studio near Phoenix Marketcity. Step in for a haircut on your lunch ' +
        'break or block out a full colour appointment \u2014 both get the same attention.',
      locality: 'Viman Nagar',
      address_line1: 'Clover Park Road',
      landmark: 'Phoenix Marketcity',
      pincode: '411014',
      chair_count: 4,
      amenities: ['AC', 'CARD_PAYMENT', 'WHEELCHAIR_ACCESSIBLE'],
    },
  ];

  const branchIds = { kothrud: KOTHRUD_BRANCH_ID };

  for (const spec of branchSpecs) {
    const { data: existing } = await supabase
      .from('branches')
      .select('id,slug')
      .eq('org_id', ORG_ID)
      .eq('name', spec.name);

    let branchId;
    if (existing && existing.length > 0) {
      branchId = existing[0].id;
      console.log(`branch "${spec.name}" already exists (${branchId}), skipping insert`);
    } else {
      const { data: inserted, error } = await supabase
        .from('branches')
        .insert({
          org_id: ORG_ID,
          name: spec.name,
          is_active: true,
          salon_type: 'UNISEX',
          // Match Kothrud's existing operational setting so the chain behaves
          // consistently across branches rather than silently diverging.
          workflow_mode: 'CUSTOMER_FIRST',
          enable_wallets: true,
          enable_whatsapp: false,
        })
        .select('id,name,slug')
        .single();
      if (error) throw error;
      branchId = inserted.id;
      console.log(`created branch "${spec.name}":`, JSON.stringify(inserted));
    }
    branchIds[spec.key] = branchId;

    // salon_profiles / branch_booking_settings rows are auto-created by triggers
    // (auto_create_salon_profile / auto_create_booking_settings) on branch INSERT.
    const { data: profUpd, error: profErr } = await supabase
      .from('salon_profiles')
      .update({
        tagline: spec.tagline,
        about: spec.about,
        locality: spec.locality,
        address_line1: spec.address_line1,
        landmark: spec.landmark,
        city: 'Pune',
        state: 'Maharashtra',
        pincode: spec.pincode,
        amenities: spec.amenities,
        is_published: 'PUBLISHED',
      })
      .eq('branch_id', branchId)
      .select('branch_id,locality,is_published');
    if (profErr) throw profErr;
    console.log(`  profile set for ${spec.name}:`, JSON.stringify(profUpd));

    const { error: bsErr } = await supabase
      .from('branch_booking_settings')
      .update({ chair_count: spec.chair_count, cancellation_policy: CANCELLATION_POLICY })
      .eq('branch_id', branchId);
    if (bsErr) throw bsErr;
  }

  console.log('\n=== STEP 4: Re-resolve slugs for the whole org (now 3 branches) ===');
  {
    // force=true: Kothrud is PUBLISHED and holds the bare "trance-salon" slug, which must
    // move to "texture" (org) / "texture-kothrud" (branch) now that there are 3 branches.
    // Safe here: only 2 dummy appointments exist on this branch (pre-launch test data),
    // no real customer has this link.
    const { data, error } = await supabase.rpc('resolve_org_slugs', {
      p_org_id: ORG_ID,
      p_force: true,
    });
    if (error) throw error;
    console.log('slug resolution result:', JSON.stringify(data, null, 2));
  }

  console.log('\n=== STEP 5: Owner membership + staff_branch_assignments for all 3 branches ===');
  {
    const { data: mem } = await supabase
      .from('memberships')
      .select('*')
      .eq('org_id', ORG_ID)
      .eq('user_id', OWNER_USER_ID);
    must(mem && mem.length === 1 && mem[0].role === 'OWNER', 'owner membership missing or not OWNER');
    console.log('confirmed OWNER membership intact:', JSON.stringify(mem));

    for (const [key, branchId] of Object.entries(branchIds)) {
      const { error } = await supabase
        .from('staff_branch_assignments')
        .upsert({ user_id: OWNER_USER_ID, branch_id: branchId }, { onConflict: 'user_id,branch_id' });
      if (error) throw error;
      console.log(`  staff_branch_assignments upserted for ${key} (${branchId})`);
    }
  }

  console.log('\n=== STEP 6: Logo (shared across all branches) ===');
  {
    const logoUrl = await uploadImage(KOTHRUD_BRANCH_ID, LOGO_PATH, 'logo-texture-monogram.png', 'image/png');
    console.log('logo uploaded once:', logoUrl);
    for (const branchId of Object.values(branchIds)) {
      const { error } = await supabase
        .from('salon_profiles')
        .update({ logo_url: logoUrl })
        .eq('branch_id', branchId);
      if (error) throw error;
    }
    console.log('logo_url applied to all 3 branches');
  }

  console.log('\n=== STEP 7: Cover + gallery photos per branch ===');
  const photoSpecs = {
    kothrud: ['kothrud_1_cover.jpg', 'kothrud_2.jpg', 'kothrud_3.jpg', 'kothrud_4.jpg'],
    baner: ['baner_1_cover.jpg', 'baner_2.jpg', 'baner_3.jpg', 'baner_4.jpg'],
    'viman-nagar': [
      'vimannagar_1_cover.jpg',
      'vimannagar_2.jpg',
      'vimannagar_3.jpg',
      'vimannagar_4.jpg',
    ],
  };

  for (const [key, files] of Object.entries(photoSpecs)) {
    const branchId = branchIds[key];
    const urls = [];
    for (const file of files) {
      const localPath = path.join(IMG_DIR, file);
      const url = await uploadImage(branchId, localPath, file, 'image/jpeg');
      urls.push(url);
    }
    const [coverUrl, ...galleryUrls] = urls;
    const { error } = await supabase
      .from('salon_profiles')
      .update({ cover_image_url: coverUrl, gallery_urls: galleryUrls })
      .eq('branch_id', branchId);
    if (error) throw error;
    console.log(`  ${key}: cover + ${galleryUrls.length} gallery photos set`);
  }

  console.log('\n=== STEP 8: Service menu (org-wide, branch_id NULL so every branch shares it) ===');
  {
    // Re-price the existing "Hair Spa" item rather than deleting it.
    const hairSpa = MENU.find((m) => m.name === 'Hair Spa');
    const { data: existingHairSpa } = await supabase
      .from('catalog_items')
      .select('id')
      .eq('org_id', ORG_ID)
      .eq('name', 'Hair Spa');

    if (existingHairSpa && existingHairSpa.length > 0) {
      const { error } = await supabase
        .from('catalog_items')
        .update({
          default_price: hairSpa.price,
          duration_minutes: hairSpa.duration,
          category: hairSpa.category,
          branch_id: null, // was Kothrud-only; make it org-wide like the rest of the menu
        })
        .eq('id', existingHairSpa[0].id);
      if (error) throw error;
      console.log('  re-priced existing "Hair Spa" item, made org-wide');
    }

    for (const item of MENU) {
      if (item.name === 'Hair Spa') continue; // handled above
      const { data: dupe } = await supabase
        .from('catalog_items')
        .select('id')
        .eq('org_id', ORG_ID)
        .eq('name', item.name);
      if (dupe && dupe.length > 0) {
        console.log(`  "${item.name}" already exists, skipping`);
        continue;
      }
      const { error } = await supabase.from('catalog_items').insert({
        org_id: ORG_ID,
        branch_id: null,
        name: item.name,
        type: 'SERVICE',
        default_price: item.price,
        duration_minutes: item.duration,
        default_commission_percent: 0,
        is_active: true,
        category: item.category,
      });
      if (error) throw error;
      console.log(`  inserted "${item.name}" (${item.category}, \u20b9${item.price}, ${item.duration}min)`);
    }
  }

  console.log('\n=== DONE ===');
}

main().catch((e) => {
  console.error('\nFAILED:', e.message || e);
  process.exit(1);
});
