/**
 * Hivance Landing — Interactions
 * Language toggle (EN/Hinglish) + Mobile menu + Showcase Tab Switcher
 */

let currentLang = 'en';

const dictionary = {
  en: {
    'nav-features': 'Features',
    'nav-pricing': 'Pricing',
    'nav-login': 'Login',
    'nav-cta': 'Open App',

    'hero-badge-1': '🟢 AI Beta Active',
    'hero-badge-2': '⚡ WhatsApp Reminders',
    'hero-badge-3': '🔗 Personal Booking Portal',

    'hero-label': 'Built for Indian salon owners',
    'hero-headline': 'Run your salon like a <span class="text-amber-600">business</span>, not a notebook.',
    'hero-subhead': 'Personal booking link (booking.hivance.app), integrated WhatsApp reminders, staff commissions & AI Salon Assistant — all in one simple app.',
    'hero-cta': 'Get Started',
    'hero-cta-sub': 'Live demo on your salon. Setup done for you.',

    'hero-stat-1-label': "Today's Revenue",
    'hero-stat-1-sub': '12 walk-ins · 4 online bookings',
    'hero-stat-2-label': 'Active Staff',
    'hero-stat-3-label': 'Commissions Due',
    'hero-stat-4-label': 'Last Booking via Portal',
    'hero-stat-4-badge': '₹1,500',

    'trust-1': '✓ Personal Booking Page (booking.hivance.app)',
    'trust-2': '✓ WhatsApp Reminders Integrated',
    'trust-3': '✓ AI Salon Copilot (Beta Active)',
    'trust-4': '✓ ₹800/mo Founding Salon Price',

    'feat-title': 'Everything your salon needs. Connected & Smart.',
    'feat-sub': 'Replace your diary, calculator, and manual registers with one app built for modern salons.',

    'badge-live': 'LIVE',
    'badge-beta': 'BETA ACTIVE',

    'f1-title': 'Personal Online Booking Page',
    'f1-desc': 'Get your custom booking link at booking.hivance.app/your-salon. Clients book appointments 24/7, pick services & stylists — synced live to your salon schedule.',

    'f2-title': 'Integrated WhatsApp Reminders',
    'f2-desc': 'Automate booking confirmations & WhatsApp appointment reminders. Reduce no-shows and send digital bill receipts directly to client WhatsApp.',

    'f3-title': 'AI Salon Assistant (Beta)',
    'f3-desc': 'AI Beta phase is live! Ask questions about your business in plain language, analyze slow hours, and track top-performing stylists effortlessy.',

    'f4-title': 'Walk-in & Fast Billing',
    'f4-desc': 'Customer walks in → select services → assign staff → bill generated in 3 taps. Daily commissions auto-calculated on every service.',

    'f5-title': 'Staff & Commission Tracker',
    'f5-desc': 'Add unlimited staff. Set commission percentages per service or fixed salary. Track daily payouts automatically without monthly errors.',

    'f6-title': 'Customer History & Intelligence',
    'f6-desc': 'Every customer\'s visit history, preferences, and spending saved automatically. Know their favorite services before they step in.',

    'showcase-title': 'See how Hivance works in action',
    'showcase-sub': 'Switch tabs to explore the Client Booking Portal, WhatsApp Reminders, and AI Copilot.',
    'tab-booking': '1. Personal Booking Page',
    'tab-whatsapp': '2. WhatsApp Reminders',
    'tab-ai': '3. AI Salon Copilot',

    'price-title': 'Founding Salon Pricing',
    'price-sub': 'Transparent, affordable pricing for growing salons. No per-staff charges. No setup fees.',
    
    'plan-founding-name': 'Founding Salon Plan',
    'plan-founding-badge': 'Founding Price',
    'plan-founding-price': '₹800',
    'plan-founding-period': '/ month',
    'plan-founding-billing': 'Special Founding Salon Price',
    
    'plan-cta': 'Get Started Now',
    'plan-includes-title': 'Every plan includes:',
    'plan-inc-1': '✓ Dedicated booking.hivance.app link',
    'plan-inc-2': '✓ WhatsApp appointment reminders',
    'plan-inc-3': '✓ AI Salon Assistant (Beta access)',
    'plan-inc-4': '✓ Unlimited staff & services',
    'plan-inc-5': '✓ Customer visit history & ledger',
    'plan-inc-6': '✓ Revenue & commission dashboard',
    'plan-gst': 'All prices exclusive of 18% GST. Includes monthly WhatsApp reminder credits. Founding Salon Price available for early signups.',

    'cta-title': 'Your salon deserves better than a paper diary.',
    'cta-sub': 'Join salon owners across India who switched to Hivance. Start with your personal booking page and automated WhatsApp reminders today.',
    'cta-btn': 'Get Started',

    'ft-tagline': 'The complete salon operating system — online booking, WhatsApp reminders, billing, staff commissions, and AI business assistant.',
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

    'hero-badge-1': '🟢 AI Beta Active',
    'hero-badge-2': '⚡ WhatsApp Reminders',
    'hero-badge-3': '🔗 Personal Booking Portal',

    'hero-label': 'Indian salon owners ke liye banaya gaya',
    'hero-headline': 'Salon chalao <span class="text-amber-600">business</span> ki tarah, diary ki tarah nahi.',
    'hero-subhead': 'Personal booking link (booking.hivance.app), integrated WhatsApp reminders, staff commission aur AI Salon Assistant — sab ek simple app mein.',
    'hero-cta': 'Shuru Karein',
    'hero-cta-sub': 'Aapke salon par live demo. Setup hum kar denge.',

    'hero-stat-1-label': 'Aaj Ki Kamai',
    'hero-stat-1-sub': '12 walk-ins · 4 online bookings',
    'hero-stat-2-label': 'Active Staff',
    'hero-stat-3-label': 'Commission Baaki',
    'hero-stat-4-label': 'Last Booking via Portal',
    'hero-stat-4-badge': '₹1,500',

    'trust-1': '✓ Personal Booking Page (booking.hivance.app)',
    'trust-2': '✓ Integrated WhatsApp Reminders',
    'trust-3': '✓ AI Salon Assistant (Beta Active)',
    'trust-4': '✓ ₹800/mo Founding Salon Price',

    'feat-title': 'Salon ko jo chahiye woh sab. Smart aur Connected.',
    'feat-sub': 'Diary, calculator, aur khata-bahi ki jagah ek modern app jo sab sambhal le.',

    'badge-live': 'LIVE',
    'badge-beta': 'BETA ACTIVE',

    'f1-title': 'Personal Online Booking Page',
    'f1-desc': 'Apna dedicated booking link paayein booking.hivance.app/your-salon par. Customers 24/7 online appointments book karein — app calendar mein automatic sync.',

    'f2-title': 'Integrated WhatsApp Reminders',
    'f2-desc': 'Booking confirmation aur automated WhatsApp appointment reminders bhejo. Customer no-shows kam karo aur digital bill receipts seedha WhatsApp par bhejo.',

    'f3-title': 'AI Salon Assistant (Beta)',
    'f3-desc': 'AI Beta phase active hai! Apne business ke sawal Hindi/English mein poocho, slow hours detect karo, aur top staff performance instant dekho.',

    'f4-title': 'Walk-in & Fast Billing',
    'f4-desc': 'Customer aaya → services select karo → staff assign karo → bill 3 tap mein tayyar. Daily staff commission automatic calculate.',

    'f5-title': 'Staff & Commission Tracker',
    'f5-desc': 'Unlimited staff add karo. Service-wise commission set karo. Month-end calculation tension ke bina daily payout track karo.',

    'f6-title': 'Customer History & Intelligence',
    'f6-desc': 'Har customer ki visit history, pasand, aur spending automatic save. Customer ke aane se pehle uski favourite service pata karein.',

    'showcase-title': 'Dekhein Hivance kaise kaam karta hai',
    'showcase-sub': 'Tabs change karke Client Booking Portal, WhatsApp Reminders, aur AI Copilot preview karein.',
    'tab-booking': '1. Personal Booking Page',
    'tab-whatsapp': '2. WhatsApp Reminders',
    'tab-ai': '3. AI Salon Copilot',

    'price-title': 'Founding Salon Pricing',
    'price-sub': 'Salons ke liye simple, affordable pricing. Koi hidden fee nahi.',

    'plan-founding-name': 'Founding Salon Plan',
    'plan-founding-badge': 'Founding Price',
    'plan-founding-price': '₹800',
    'plan-founding-period': '/ mahina',
    'plan-founding-billing': 'Special Founding Salon Price',

    'plan-cta': 'Abhi Shuru Karein',
    'plan-includes-title': 'Har plan mein milta hai:',
    'plan-inc-1': '✓ Dedicated booking.hivance.app link',
    'plan-inc-2': '✓ WhatsApp appointment reminders',
    'plan-inc-3': '✓ AI Salon Assistant (Beta access)',
    'plan-inc-4': '✓ Unlimited staff & services',
    'plan-inc-5': '✓ Customer visit history & database',
    'plan-inc-6': '✓ Revenue & commission dashboard',
    'plan-gst': 'Sab prices mein 18% GST alag se. Monthly WhatsApp reminder credits included. Founding Salon price available for early signups.',

    'cta-title': 'Tumhara salon diary-pen se zyada deserve karta hai.',
    'cta-sub': 'India bhar ke salon owners jo Hivance par aaye hain unke saath judo. Apne personal booking page aur WhatsApp reminders ke saath aaj hi shuru karein.',
    'cta-btn': 'Shuru Karein',

    'ft-tagline': 'Complete salon operating system — online booking, WhatsApp reminders, billing, staff commission, aur AI business assistant.',
    'ft-col-1': 'Product',
    'ft-col-2': 'Legal',
    'ft-col-3': 'Support',
    'ft-launch': 'App Kholein',
  }
};

document.addEventListener('DOMContentLoaded', () => {
  initLanguageSwitcher();
  initMobileMenu();
  initShowcaseTabs();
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

  function updateToggleUI() {
    [btnEn, btnEnMob].forEach(b => {
      if (!b) return;
      if (currentLang === 'en') b.classList.add('active');
      else b.classList.remove('active');
    });

    [btnHi, btnHiMob].forEach(b => {
      if (!b) return;
      if (currentLang === 'hinglish') b.classList.add('active');
      else b.classList.remove('active');
    });
  }
}

function applyTranslations() {
  const elements = document.querySelectorAll('[data-translate]');
  const dict = dictionary[currentLang];
  if (!dict) return;

  elements.forEach(el => {
    const key = el.getAttribute('data-translate');
    if (dict[key] !== undefined) {
      el.innerHTML = dict[key];
    }
  });
}

function initShowcaseTabs() {
  const tabs = document.querySelectorAll('.showcase-tab');
  const contents = document.querySelectorAll('.tab-content');

  if (!tabs.length || !contents.length) return;

  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      const targetId = tab.getAttribute('data-tab');

      tabs.forEach(t => t.classList.remove('active'));
      contents.forEach(c => c.classList.remove('active'));

      tab.classList.add('active');
      const targetContent = document.getElementById(`tab-${targetId}`);
      if (targetContent) {
        targetContent.classList.add('active');
      }
    });
  });
}
