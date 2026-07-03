# Hivance: Intent, Constraints, and Technical Flow

## 1. Intent and Vision
Hivance is a highly specialized, minimalist yet deeply capable Progressive Web App (PWA) tailored for Indian salons, barber shops, and beauty parlors. 
The core intention is to create an app that feels **dead simple** on the surface but has **complex and powerful functionality** under the hood. 

**Key Design Philosophies:**
- **Dead Simple & Addictive:** The user experience should be so frictionless and rewarding that salon owners naturally want to use it multiple times a day.
- **Premium yet Minimalist Aesthetics:** No clutter. A polished, modern, and rich interface that wows the user immediately. Think smooth animations, deep vibrant accents over sleek dark or clean light modes, and a "glassmorphism" touch where applicable.
- **State-of-the-Art for 2026:** We rely on ultra-modern native CSS (no utility clutter unless necessary), pure functional React architectures, and seamless offline-first PWA capabilities.

## 2. Core Constraints
- **Framework:** React + Vite + TypeScript (For a blazing fast PWA).
- **Styling:** Vanilla CSS / CSS Modules (Strict adherence to high-control, highly tailored aesthetics over generic utility classes). 
- **Backend/Auth:** Supabase (for real-time database, robust edge functions, and seamless authentication).
- **Platform:** True PWA. Must feel completely native on Android/iOS when installed. Offline support and fast loading are critical for regions with spotty internet.
- **Target Audience Focus:** Optimized for Indian workflows—handling walk-ins rapidly, easy staff commision tracking, and localized transaction structures.
- **Domains:** Landing at hivance.app, App at hub.hivance.app.
- **Operator:** Shantanu Awate (individual proprietor), Otur, Pune, Maharashtra, India.

## 3. Technical Architecture & Data Flow

### A. Frontend Stack
- **Vite:** Next-gen tooling for rapid hot-module replacement and optimized builds.
- **React (v19+):** Leveraging modern concurrent features.
- **Vite PWA Plugin:** For service workers, manifest generation, and offline-first caching strategies.
- **React Router:** For seamless, SPA routing.
- **Lucide React:** For sleek, modern iconography.

### B. Backend Flow (Supabase)
1. **Authentication:** 
   - OTP based phone login (highly preferred in Indian markets) via Firebase Auth → Supabase session bridge.
   - Row Level Security (RLS) ensuring that a salon owner only sees their own data.
2. **Database Schema (Detailed):**
   - The entire database schema, including tables for salons, staff, customers, services, and transactions, is documented and maintained in the root design file. 
   - Refer to `docs/schema.md` for the exact Supabase schema and database relations before making database changes.

### C. The "Dead Simple" Interaction Loop
1. **Home/Dashboard:** An immediate at-a-glance view of "Today's Earnings", "Active Staff", and a giant, satisfying "New Walk-in" button.
2. **Adding a Transaction:** 2-3 taps max. Select Service -> Select Staff -> Done. The app handles the commission split and revenue addition instantly in the background.
3. **Staff Management:** Simple lists showing who is busy, who is free, and their daily payouts.

## 4. Immediate Development Roadmap
1. **Scaffolding:** Base Vite + React setup with PWA configurations (Done).
2. **Design System:** Implement the CSS variables and base tokens (`index.css`) for the premium minimalist look.
3. **Routing & Layout:** Set up the main App shell, Bottom Navigation (for mobile feel), and page containers.
4. **Supabase Integration:** Initialize the client and set up basic Auth contexts.
5. **Core Views:** Build the Dashboard, Services Menu, and Staff pages using the design system.
