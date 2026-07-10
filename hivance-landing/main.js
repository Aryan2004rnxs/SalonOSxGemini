/**
 * Hivance Landing — Interactions
 * Language toggle (EN/Hinglish) + Mobile menu
 */

let currentLang = 'en';

const dictionary = {
  en: {
    'nav-features': 'Features',
    'nav-pricing': 'Pricing',
    'nav-login': 'Login',
    'nav-cta': 'Open App',

    'hero-label': 'Built for Indian salon owners',
    'hero-headline': 'Run your salon like a <span class="text-amber-600">business</span>, not a notebook.',
    'hero-subhead': 'Walk-ins, billing, staff commissions, customer history — all managed from one app. Works offline. No training needed. Made for how Indian salons actually work.',
    'hero-cta': 'Get Started',
    'hero-cta-sub': 'Live demo on your salon. Setup done for you.',

    'hero-stat-1-label': "Today's Revenue",
    'hero-stat-1-sub': '12 walk-ins · 3 appointments',
    'hero-stat-2-label': 'Active Staff',
    'hero-stat-3-label': 'Commissions Due',
    'hero-stat-4-label': 'Last Walk-in',
    'hero-stat-4-badge': '₹1,200',

    'trust-1': '✓ Works offline on any phone',
    'trust-2': '✓ AI-powered salon copilot',
    'trust-3': '✓ Founding rate locked for life',
    'trust-4': '✓ No training needed',

    'feat-title': 'Everything your salon needs. Nothing it doesn\'t.',
    'feat-sub': 'Replace your diary, calculator, and ledger with one app that handles it all.',

    'f1-title': 'Walk-in & Billing',
    'f1-desc': 'Customer walks in → select services → assign staff → bill generated. 3 taps. Commission auto-calculated. Receipt ready to share.',
    'f2-title': 'Staff & Commissions',
    'f2-desc': 'Add unlimited staff. Set commission per service or fixed salary. Daily payouts calculated automatically. No more end-of-month headaches.',
    'f3-title': 'Customer History',
    'f3-desc': 'Every customer\'s visit history, preferences, and spending saved automatically. Know their favourite services before they walk in.',
    'f4-title': 'Revenue Dashboard',
    'f4-desc': 'See today\'s earnings, weekly trends, and monthly revenue at a glance. Know exactly how your salon is performing — no guesswork.',
    'f5-title': 'WhatsApp Automation',
    'f5-desc': 'Send appointment reminders, digital bills, and festive offers directly on WhatsApp. Automated marketing that speaks your customers\' language.',
    'f6-title': 'AI Business Assistant',
    'f6-desc': 'Ask questions about your business in plain language. Get insights on slow days, top services, and staff performance. Like having a business partner.',

    'badge-soon': 'Coming Soon',

    'price-title': 'Pricing that makes sense for salons',
    'price-sub': 'No per-staff charges. No hidden fees. Longer plans cost less.',
    'plan-1-name': '1 Month',
    'plan-1-billing': '₹2,499/month · billed once',
    'plan-2-name': '3 Months',
    'plan-2-billing': '₹1,666/month · billed once every 3 months',
    'plan-2-save': '3 months for the price of 2',
    'plan-3-name': '12 Months',
    'plan-3-billing': '₹1,250/month · billed once every 12 months',
    'plan-3-save': 'A full year for the price of 6 months',
    'plan-popular': 'Best Value',
    'plan-cta': 'See Plans',
    'plan-includes-title': 'Every plan includes:',
    'plan-inc-1': '✓ Unlimited staff',
    'plan-inc-2': '✓ Unlimited services',
    'plan-inc-3': '✓ Customer database',
    'plan-inc-4': '✓ Revenue dashboard',
    'plan-inc-5': '✓ Multi-branch support',
    'plan-inc-6': '✓ Offline-first PWA',
    'plan-gst': 'All prices exclusive of 18% GST. Includes 300 utility + 50 marketing WhatsApp messages/month. Founding rate locked for life.',

    'cta-title': 'Your salon deserves better than a paper diary.',
    'cta-sub': 'Join salon owners across India who switched to Hivance. Book a live demo on your own salon — we set it up for you.',
    'cta-btn': 'Get Started',

    'ft-tagline': 'Salon management software that works the way Indian salons do. Simple billing, staff tracking, and customer management — all from your phone.',
    'ft-col-1': 'Product',
    'ft-col-2': 'Legal',
    'ft-col-3': 'Support',
    'ft-launch': 'Open App',
  },

  hinglish: {
    'nav-features': 'Features',
    'nav-pricing': 'Pricing',
    'nav-login': 'Login',
    'nav-cta': 'App Kholein',

    'hero-label': 'Indian salon owners ke liye banaya gaya',
    'hero-headline': 'Salon chalao <span class="text-amber-600">business</span> ki tarah, diary ki tarah nahi.',
    'hero-subhead': 'Walk-ins, billing, staff commission, customer history — ek app se manage karo. Offline bhi chalta hai. Training ki zaroorat nahi. Jaise Indian salon kaam karta hai, waise bana hai.',
    'hero-cta': 'Shuru Karein',
    'hero-cta-sub': 'Aapke salon par live demo. Setup hum kar denge.',

    'hero-stat-1-label': 'Aaj Ki Kamai',
    'hero-stat-1-sub': '12 walk-ins · 3 appointments',
    'hero-stat-2-label': 'Active Staff',
    'hero-stat-3-label': 'Commission Baaki',
    'hero-stat-4-label': 'Last Walk-in',
    'hero-stat-4-badge': '₹1,200',

    'trust-1': '✓ Kisi bhi phone par offline chalta hai',
    'trust-2': '✓ AI-powered salon copilot',
    'trust-3': '✓ Founding rate hamesha ke liye lock',
    'trust-4': '✓ Training ki zaroorat nahi',

    'feat-title': 'Salon ko jo chahiye woh sab. Bakwas kuch nahi.',
    'feat-sub': 'Diary, calculator, aur khata-bahi ki jagah ek app jo sab sambhal le.',

    'f1-title': 'Walk-in & Billing',
    'f1-desc': 'Customer aaya → services select karo → staff assign karo → bill ban gaya. 3 tap mein. Commission apne aap calculate. Receipt share karne ke liye ready.',
    'f2-title': 'Staff & Commission',
    'f2-desc': 'Unlimited staff add karo. Har service par commission ya fixed salary set karo. Daily payout automatic calculate. Month-end ka tension khatam.',
    'f3-title': 'Customer History',
    'f3-desc': 'Har customer ki visit history, pasand, aur spending automatic save. Woh aaye usse pehle uski favourite service pata.',
    'f4-title': 'Revenue Dashboard',
    'f4-desc': 'Aaj ki kamai, weekly trend, monthly revenue — ek nazar mein dekho. Pata chale salon kaise perform kar raha hai — andaaze se nahi.',
    'f5-title': 'WhatsApp Automation',
    'f5-desc': 'Appointment reminders, digital bills, aur festival offers seedha WhatsApp par bhejo. Automated marketing jo customers ki bhasha bole.',
    'f6-title': 'AI Business Assistant',
    'f6-desc': 'Apne business ke baare mein simple Hindi mein sawal poocho. Slow days, top services, staff performance ka insight lo. Ek business partner jaisa.',

    'badge-soon': 'Jaldi Aa Raha Hai',

    'price-title': 'Salon ke budget mein fit hone wali pricing',
    'price-sub': 'Koi per-staff charge nahi. Koi hidden fee nahi. Lamba plan sasta padega.',
    'plan-1-name': '1 Mahina',
    'plan-1-billing': '₹2,499/mahina · ek baar billing',
    'plan-2-name': '3 Mahine',
    'plan-2-billing': '₹1,666/mahina · ek baar har 3 mahine',
    'plan-2-save': '3 mahine, 2 ki keemat mein',
    'plan-3-name': '12 Mahine',
    'plan-3-billing': '₹1,250/mahina · ek baar har 12 mahine',
    'plan-3-save': 'Poora saal, 6 mahine ki keemat mein',
    'plan-popular': 'Best Value',
    'plan-cta': 'Plans Dekhein',
    'plan-includes-title': 'Har plan mein milta hai:',
    'plan-inc-1': '✓ Unlimited staff',
    'plan-inc-2': '✓ Unlimited services',
    'plan-inc-3': '✓ Customer database',
    'plan-inc-4': '✓ Revenue dashboard',
    'plan-inc-5': '✓ Multi-branch support',
    'plan-inc-6': '✓ Offline-first PWA',
    'plan-gst': 'Sab prices mein 18% GST alag se. Har mahine 300 utility + 50 marketing WhatsApp messages included. Founding rate hamesha ke liye lock.',

    'cta-title': 'Tumhara salon diary-pen se zyada deserve karta hai.',
    'cta-sub': 'India bhar ke salon owners jo Hivance par aaye hain unke saath judo. Apne salon par live demo book karo — setup hum kar denge.',
    'cta-btn': 'Shuru Karein',

    'ft-tagline': 'Salon management software jo Indian salons ke kaam karne ke tarike se kaam karta hai. Simple billing, staff tracking, aur customer management — phone se.',
    'ft-col-1': 'Product',
    'ft-col-2': 'Legal',
    'ft-col-3': 'Support',
    'ft-launch': 'App Kholein',
  }
};

document.addEventListener('DOMContentLoaded', () => {
  initLanguageSwitcher();
  initMobileMenu();
});

function initMobileMenu() {
  const toggle = document.getElementById('btn-mobile-toggle');
  const close = document.getElementById('btn-mobile-close');
  const menu = document.getElementById('mobile-menu');

  if (!menu || !toggle || !close) return;

  function open() {
    menu.classList.remove('translate-x-full');
    menu.classList.add('translate-x-0');
    document.body.style.overflow = 'hidden';
  }

  function shut() {
    menu.classList.remove('translate-x-0');
    menu.classList.add('translate-x-full');
    document.body.style.overflow = '';
  }

  toggle.addEventListener('click', open);
  close.addEventListener('click', shut);

  const links = menu.querySelectorAll('a[href^="#"]');
  links.forEach(link => link.addEventListener('click', shut));
}

function initLanguageSwitcher() {
  const btnEn = document.getElementById('btn-lang-en');
  const btnHi = document.getElementById('btn-lang-hi');
  const btnEnMob = document.getElementById('btn-lang-en-mob');
  const btnHiMob = document.getElementById('btn-lang-hi-mob');

  function setLang(lang) {
    if (currentLang === lang) return;
    currentLang = lang;
    applyTranslations();
    updateToggleUI();
  }

  if (btnEn) btnEn.addEventListener('click', () => setLang('en'));
  if (btnHi) btnHi.addEventListener('click', () => setLang('hinglish'));
  if (btnEnMob) btnEnMob.addEventListener('click', () => setLang('en'));
  if (btnHiMob) btnHiMob.addEventListener('click', () => setLang('hinglish'));
}

function applyTranslations() {
  const data = dictionary[currentLang];
  document.querySelectorAll('[data-translate]').forEach(el => {
    const key = el.getAttribute('data-translate');
    if (data[key]) el.innerHTML = data[key];
  });
}

function updateToggleUI() {
  const pairs = [
    ['btn-lang-en', 'btn-lang-hi'],
    ['btn-lang-en-mob', 'btn-lang-hi-mob']
  ];

  pairs.forEach(([enId, hiId]) => {
    const en = document.getElementById(enId);
    const hi = document.getElementById(hiId);
    if (!en || !hi) return;

    if (currentLang === 'en') {
      en.classList.add('active');
      hi.classList.remove('active');
    } else {
      hi.classList.add('active');
      en.classList.remove('active');
    }
  });
}
