# Hivance (SalonOS) — AI-Native Autonomous Salon ERP & Copilot

> **Build with Gemini / XPRIZE Hackathon Submission**  
> *Production-Grade Technical Architecture, Implementation Evidence & Judge Verification Report*

---

> [!IMPORTANT]
> ### 🔑 Live Demo & Judge Test Credentials
> Reviewers and judges can immediately test the live production application at **[https://hub.hivance.app](https://hub.hivance.app)** (or **[https://salonos-500214.web.app](https://salonos-500214.web.app)**):
> 
> * **Test Phone Number:** `+91 9810203040` (or enter `9810203040`)
> * **Test OTP:** `102030`
> * **Access Level:** Full Salon Owner / Manager privileges with pre-seeded branches, real multi-service tickets, stylist commissions, catalog items, and customer retention history.

---

## 1. Executive Architecture Summary

**Hivance** is an AI-native Salon Enterprise Resource Planning (ERP) and Autonomous Growth Operating System designed for multi-tenant Indian salon and spa enterprises. The system operates on a high-reliability hybrid architecture combining a high-performance React 19 Progressive Web Application (PWA), a Python-based AI Orchestrator running on Google Cloud Run utilizing the Google Agent Development Kit (`google-adk`), Node.js Cloud Functions Gen2 for asymmetric cryptographic token exchange, a Node.js WhatsApp Bridge integration layer, a customer-facing Next.js booking portal, and a PostgreSQL database on Supabase secured by PostgreSQL Row-Level Security (RLS).

### Architectural Philosophy: Core Invariants
1. **Invariant I1 — The Model Never Does Arithmetic:** The LLMs never calculate prices, taxes, split commissions, or revenue totals. All mathematical derivations are computed deterministically in Python/SQL service layers (`app/services/compute/`) and passed to Gemini as structured data. Output narrations are strictly linted against deterministic payloads (`app/tools/pay_guard.py`).
2. **Invariant I2 / Principle C3 — Human-in-the-Loop (HITL) for Actions:** The AI proposes actions (rebooking dates, salary rules, marketing campaigns); humans accept them via explicit UI actions. The model is never granted direct write access to payroll or customer communication without user interaction.
3. **Tenant & Identity Isolation via Single-Credential Flow:** The AI service holds **no Supabase service-role key**. The user's own Supabase ES256 JWT is verified at the edge via JWKS signature validation and injected into transient session state (`temp:user_auth_token`). Every database query executed by an AI tool executes via PostgREST authenticated as the end user, inheriting exact PostgreSQL RLS policies.
4. **Context Caching & Unit Economics:** System prompts are strictly separated into static byte-stable prefixes (Block 1) and dynamic user memory/identity (Block 2) to maximize Vertex AI Gemini implicit context caching, slashing input token billing by up to ~90%.
5. **Multi-Model Specialization:** Distinct models are mapped to specific operational constraints based on price, latency, and capability across Vertex AI and the Gemini Developer API.

---

## 2. System Topology & Architecture Diagram

```
                                  [ USER (Owner / Manager / Stylist / Customer) ]
                                                        │
                      ┌─────────────────────────────────┼─────────────────────────────────┐
                      │                                 │                                 │
                      ▼                                 ▼                                 ▼
           [ PWA Frontend / ERP ]            [ Public Booking Portal ]          [ WhatsApp Inbound ]
          React 19 + TypeScript + Vite         Next.js (App Router)              Customer Mobile Webhook
          Hosted on Firebase Hosting            Hosted on Vercel                    (Meta / YCloud API)
                      │                                 │                                 │
                      │ (Firebase Auth OTP)             │                                 │
                      ▼                                 │                                 │
        [ Auth Bridge (Cloud Function) ]                │                                 │
        Node.js 22 · GCP Cloud Functions v2             │                                 │
        Mints Supabase ES256 JWT                        │                                 │
                      │                                 │                                 │
                      ├─────────────────────────────────┼─────────────────────────────────┘
                      │                                 │
                      ▼                                 ▼
        ┌───────────────────────────┐     ┌────────────────────────────────┐
        │   Supabase PostgreSQL     │     │     Node.js WhatsApp Bridge    │
        │   • Row-Level Security    │     │   • YCloud WhatsApp API        │
        │   • Business Tables       │     │   • Automated Reminders Cron   │
        │   • ai_usage_ledger       │     │   • Gemini 2.5 Flash Bot       │
        │   • ADK Session Storage   │     └────────────────────────────────┘
        └─────────────┬─────────────┘                     ▲
                      │                                   │
                      │ (Bearer <Supabase JWT> via RLS)   │ (Template Dispatch T1–T9)
                      ▼                                   │
        ┌─────────────────────────────────────────────────┴────────────────┐
        │            AI ORCHESTRATOR (Google Cloud Run)                    │
        │  Python 3.12 · FastAPI · google-adk · uvicorn                   │
        │  Service Account: gemini-orchestrator-run@salonos-500214         │
        │                                                                  │
        │  ┌────────────────────────────────────────────────────────────┐  │
        │  │ Edge JWT Verification (JWKS ES256) & Rate Limiter Meter    │  │
        │  └──────────────────────────────┬─────────────────────────────┘  │
        │                                 │                                │
        │         ┌───────────────────────┴───────────────────────┐        │
        │         ▼                                               ▼        │
        │  [ Copilot Master Agent ]                      [ Specialized Endpoints ]
        │  • LlmAgent (google-adk)                       • POST /api/ai/rebook/suggest
        │  • Static Prefix Context Caching               • WS /api/ai/live-ws (Voice)
        │  • Tools Registry (10 RLS Tools)               • POST /api/ai/salary-rule/accept
        │  • Digit Linter Callback                       • POST /api/ai/live-session/release
        │         │                                                        │
        │         ▼                                                        │
        │  [ Analyst Sub-Agent ]                                           │
        │  • mode='single_turn'                                            │
        │  • Structured Semantic Plan / Compiler                           │
        │  • Deterministic Compute Engine                                  │
        └─────────────────┬────────────────────────────────────────────────┘
                          │
                          ▼ (Vertex AI SDK via Application Default Credentials)
        ┌──────────────────────────────────────────────────────────────────┐
        │                   GOOGLE VERTEX AI PLATFORM                      │
        │                                                                  │
        │   • gemini-3.5-flash-lite   (Chat Copilot, Analyst, Rebook)      │
        │   • gemini-live-2.5-flash   (Bi-directional PCM 16/24kHz Voice)  │
        │   • gemini-2.5-flash-image  (Marketing Poster Generation/Edit)   │
        └──────────────────────────────────────────────────────────────────┘
```

---

## 3. Frontend Architecture

### Technology Stack
* **Framework:** React `19.2.5`, TypeScript `~6.0.2`, Vite `^8.0.10`
* **Routing:** `react-router-dom` `^7.15.0`
* **PWA Engine:** `vite-plugin-pwa` `^1.3.0`, `workbox-*` `^7.4.1` (Service Worker caching)
* **Styling:** Vanilla CSS, CSS Custom Properties / Modern Design Tokens, Glassmorphism
* **Hosting:** Firebase Hosting (Project: `salonos-500214`) via `.firebaserc` and `firebase.json`

### Core Source Files & Components
* `salon-erp-base/src/App.tsx`: Root routing tree (`/`, `/billing`, `/customers`, `/appointments`, `/finance`, `/staff`, `/settings`, `/ai`, `/inbox`).
* `salon-erp-base/src/pages/AIPage.tsx`: Interactive multi-thread Copilot chat UI (`ChatSidebar`, `ChatWindow`, multimedia card renderers).
* `salon-erp-base/src/components/CreateBookingSheet.tsx`: Booking creation workflow integrating deterministic recall intervals and AI-powered next-visit suggestions.
* `salon-erp-base/src/pages/NewWalkInPage.tsx`: High-throughput POS checkout, walk-in creation, multi-split payment collection, and post-billing rebook trigger.
* `salon-erp-base/src/services/aiService.ts`: Communicates with the Cloud Run AI Orchestrator with Supabase Bearer token authentication.
* `salon-erp-base/src/services/rebookAiService.ts`: Client for `/api/ai/rebook/suggest` with client-side timeout guards (`9000ms`).
* `salon-erp-base/src/services/liveVoiceService.ts`: Web Audio API audio streaming client for `/api/ai/live-ws`.

---

## 4. Backend Architecture

### 1. AI Orchestrator Service
* **Technology:** Python `3.12-slim`, FastAPI `0.115.0`, `uvicorn` `0.30.0`, `google-adk[db]` `>=2.4.0,<3`
* **Deployment Runtime:** Google Cloud Run (`asia-south1`, project `salonos-500214`)
* **Service Account:** `gemini-orchestrator-run@salonos-500214.iam.gserviceaccount.com`
* **Resource Limits:** `1Gi` RAM, `1` vCPU, `--concurrency 20`, `--timeout 300`, `--min-instances 0`
* **Source Entry:** `gemini-orchestrator/app/main.py`
* **Endpoints:**
  * `GET /healthz`: Liveness probe and voice enablement status.
  * `POST /api/ai/chat`: Core multi-turn agent conversation loop.
  * `POST /api/ai/rebook/suggest`: Single-turn next-visit proposal.
  * `POST /api/ai/salary-rule/accept`: Owner validation and write of drafted salary rules.
  * `WS /api/ai/live-ws`: Proxied WebSocket for Vertex AI Live voice sessions.
  * `POST /api/ai/live-session/release`: Rollout refund endpoint for unstarted voice sessions.
  * `GET/DELETE /api/ai/sessions`: Session thread retrieval and lifecycle management.

### 2. Auth Bridge Service
* **Technology:** Node.js 22, Google Cloud Functions Gen2 (`asia-south1`)
* **Deployment Configuration:** `services/auth-bridge/cloudbuild.yaml`
* **Service Account:** `cloud-build-function-deployer@salonos-500214.iam.gserviceaccount.com`
* **Source File:** `services/auth-bridge/index.js`
* **Endpoints:**
  * `handlePhoneAuthBridge`: Validates Firebase Phone OTP ID tokens and mints Supabase-compatible ES256 JWTs with `app_metadata` (`org_id`, `branch_id`, `role`, `plan_code`).
  * `handleTokenRefresh`: Refreshes expired sessions.

### 3. WhatsApp Messaging Bridge Service
* **Technology:** Node.js Express server (`services/whatsapp-bridge/`)
* **Deployment Target:** Render (`PORT 3001`) with YCloud API integration
* **Source File:** `services/whatsapp-bridge/controllers/whatsappController.js`
* **Endpoints:**
  * `POST /api/whatsapp/webhook`: Handles inbound webhooks and opt-outs (`STOP`/`UNSUBSCRIBE`).
  * `POST /api/whatsapp/send`: Sends transactional messages (templates T1–T8) with branch wallet verification.
  * `POST /api/whatsapp/campaign/send`: Staff-triggered bulk campaigns (template T9) with opt-in pre-filtering and automatic failed-message wallet refunds.
  * `POST /api/whatsapp/run-reminders`: Cron-triggered batch processor executing atomic `claim_due_reminders()` RPC.

---

## 5. Database Architecture (Supabase PostgreSQL)

### Database Infrastructure
* **Provider:** Supabase Managed PostgreSQL `17.6`
* **Region / Host:** AWS `ap-south-1` (Mumbai) (`xtvobisolpgiinvqpcrv.supabase.co`)
* **Connection Routing:** Port `5432` (Session Pooler) and Port `6543` (Transaction Pooler) via Supabase Supavisor.

### Core Tables & Schemas
1. `public.organizations`: Multi-tenant boundary table (`id`, `name`, `currency`, `created_at`).
2. `public.branches`: Salon physical locations (`id`, `org_id`, `name`, `slug`, `plan_code`, `message_wallet_balance`, `is_active`).
3. `public.users`: Staff and owner profiles (`id`, `phone_number`, `full_name`, `is_active`).
4. `public.customers`: Salon client records (`id`, `org_id`, `phone_number`, `full_name`, `gender`, `birth_day`, `birth_month`, `next_callback_date`, `accepts_marketing`).
5. `public.invoices`: Master billing records (`id`, `org_id`, `branch_id`, `customer_id`, `subtotal_amount`, `discount_amount`, `total_amount`, `status: DRAFT|COMPLETED|VOID`, `created_by_user_id`).
6. `public.invoice_line_items`: Line-level service records (`id`, `invoice_id`, `catalog_item_id`, `item_name`, `staff_user_id`, `unit_price`, `quantity`, `line_discount_amount`).
7. `public.invoice_payments`: Payment splits (`id`, `invoice_id`, `payment_method: CASH|UPI|CARD|WALLET`, `amount`).
8. `public.appointments`: Bookings and schedules (`id`, `org_id`, `branch_id`, `customer_id`, `service_ids`, `appointment_date`, `start_time`, `duration_minutes`, `status: CONFIRMED|COMPLETED|CANCELLED|NO_SHOW`).
9. `public.staff_salary_rules`: Authoritative pay compensation rules (`id`, `org_id`, `branch_id`, `user_id`, `rules: jsonb`, `effective_from`, `created_by_user_id`).
10. `public.ai_usage_ledger`: Hard AI rate-limiting and cost ledger (`id`, `org_id`, `branch_id`, `user_id`, `kind: chat|voice_session|image|rebook_suggest`, `units`, `est_cost_paise`, `created_at`).
11. `public.ai_user_memory`: Per-user long-term preferences (`id`, `org_id`, `user_id`, `key`, `value`, `label`).
12. `public.ai_media`: Metadata for AI-generated and attached posters (`id`, `org_id`, `storage_path`, `mime_type`, `prompt`, `bytes`).
13. `storage.objects (bucket: ai-media)`: Private storage bucket scoped via RLS to `{org_id}/{user_id}/...`.

---

## 6. Authentication & Security Architecture

### Cryptographic Authentication Pipeline
1. **User Authentication:** End user enters phone number in PWA and verifies via Firebase Auth Phone OTP.
2. **Token Exchange:** Frontend passes the Firebase ID token to `handlePhoneAuthBridge` (`services/auth-bridge/index.js`).
3. **Asymmetric Minting:** The Cloud Function verifies the Firebase token, loads the private ES256 JWK from Secret Manager (`SUPABASE_JWK`), queries `users` and `auth.users` for `org_id` and `role`, and mints an ES256 JWT signed with `kid` matching Supabase JWKS.
4. **Backend Edge Verification:** When the PWA calls the Cloud Run Orchestrator (`app/auth.py:verify_supabase_jwt`), `PyJWKClient` fetches Supabase's published JWKS (`{SUPABASE_URL}/auth/v1/.well-known/jwks.json`), verifies the ES256 signature, validates `aud="authenticated"` and `iss="{SUPABASE_URL}/auth/v1"`, and extracts `sub` and `app_metadata`.
5. **Transient State Injection:** In `app/agent.py:_seed_identity`, the token is stored strictly in memory under `temp:user_auth_token`. In `app/supa.py:tenant_client`, every tool creates a Supabase client using `client.postgrest.auth(user_token)`.

### Tenant Isolation Verification
* **What prevents Salon A from reading Salon B's data?**
  **PostgreSQL Row-Level Security (RLS)**. The Orchestrator holds no service-role key. Every PostgREST query passes the caller's verified JWT. Supabase evaluates RLS policies such as:
  ```sql
  CREATE POLICY "tenant_isolation" ON public.invoices
  FOR ALL TO authenticated
  USING (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid);
  ```
  Even if the LLM produces a hallucinated UUID belonging to another salon, Postgres returns zero rows.

---

## 7. Google Cloud & Infrastructure Architecture

* **Google Cloud Project:** `salonos-500214`
* **Artifact Registry:** `${_REGION}-docker.pkg.dev/salonos-500214/hivance/gemini-orchestrator`
* **Cloud Build CI/CD:**
  * Orchestrator: `gemini-orchestrator/cloudbuild.yaml`
  * Auth Bridge: `services/auth-bridge/cloudbuild.yaml`
  * PWA: `salon-erp-base/cloudbuild.yaml`
* **Secret Manager Secrets Verified:**
  * `SUPABASE_URL`
  * `SUPABASE_ANON_KEY`
  * `SUPABASE_SERVICE_ROLE_KEY`
  * `SUPABASE_JWK` (Private key for ES256 JWT minting)
  * `DATABASE_URL` (Pooled PostgreSQL connection for ADK session storage)
  * `VITE_ORCHESTRATOR_URL`, `VITE_WHATSAPP_BRIDGE_URL`, `VITE_AUTH_BRIDGE_URL`
* **IAM Service Accounts:**
  * `gemini-orchestrator-run@salonos-500214.iam.gserviceaccount.com` (Holds `roles/aiplatform.user` and `roles/secretmanager.secretAccessor`)
  * `cloud-build-function-deployer@salonos-500214.iam.gserviceaccount.com`

---

## 8. Gemini & Vertex AI Architecture Trace

```
┌─────────────────────────────────────────────────────────────────────────────────────────────┐
│                                 GEMINI MODEL TOPOLOGY                                       │
├──────────────────────────┬───────────────────────┬──────────────┬──────────────┬────────────┤
│ Model Name               │ Provider / Surface    │ Location     │ Auth Method  │ Confidence │
├──────────────────────────┼───────────────────────┼──────────────┼──────────────┼────────────┤
│ gemini-3.5-flash-lite    │ Google Vertex AI      │ global       │ GCP IAM ADC  │ VERIFIED*  │
│ gemini-live-2.5-flash    │ Google Vertex AI Live │ global       │ GCP IAM ADC  │ VERIFIED*  │
│ gemini-2.5-flash-image   │ Google Vertex AI      │ global       │ GCP IAM ADC  │ VERIFIED*  │
│ gemini-2.5-flash         │ Gemini Developer API  │ (API Key)    │ API Key Env  │ VERIFIED*  │
└──────────────────────────┴───────────────────────┴──────────────┴──────────────┴────────────┘
*VERIFIED from both codebase implementation and deployment configuration (Cloud Build / deploy.sh).
```

### Detailed Path Breakdown

#### Path A: Vertex AI Enterprise Path (Cloud Run AI Orchestrator)
1. **Model:** `gemini-3.5-flash-lite` (Copilot Master Agent, Analyst Sub-Agent, Rebook Suggestion)
   * **Location:** `global` (Required: Gemini 3.x endpoints on Vertex AI resolve on global).
   * **Trigger:** `POST /api/ai/chat` or `POST /api/ai/rebook/suggest`.
   * **SDK:** `google-adk` `^2.4.0` and `google-genai` `^2.9.0`.
   * **Authentication:** Google Cloud IAM Application Default Credentials (ADC) via Cloud Run runtime service account `gemini-orchestrator-run@salonos-500214.iam.gserviceaccount.com`.
   * **Invocation Files:** `gemini-orchestrator/app/agent.py`, `gemini-orchestrator/app/rebook.py`.

2. **Model:** `gemini-live-2.5-flash` (Live Real-Time Voice)
   * **Location:** `global` (Regional Vertex endpoints refuse Live connections).
   * **Trigger:** `WS /api/ai/live-ws`.
   * **Modality:** Bi-directional 16-bit Linear PCM audio (`16 kHz` input, `24 kHz` output) over a held-open WebSocket session.
   * **Tools:** Runs `get_my_salary`, `get_financial_summary`, `get_service_analytics`, `get_staff_service_breakdown`, `get_catalog_pricing`, `get_stylist_metrics`, `calculate_commissions`, `get_staff_salary` in-process via `asyncio.to_thread` with caller JWT.
   * **Invocation File:** `gemini-orchestrator/app/live.py`.

3. **Model:** `gemini-2.5-flash-image` (Marketing Poster Generation & Editing)
   * **Location:** `global` / `us-central1`.
   * **Trigger:** Tool call `generate_or_edit_image` inside Master Agent.
   * **Data Sent:** Salon name, service menu context, user prompt, and optional downloaded bytes of user-attached image from `ai-media` bucket.
   * **Output:** Image bytes uploaded to `ai-media/{org_id}/{user_id}/...`, returning `ui_image` reference.
   * **Invocation File:** `gemini-orchestrator/app/tools/imagegen.py`.

#### Path B: Gemini Developer API Path (WhatsApp Bridge)
* **Model:** `gemini-2.5-flash`
* **Trigger:** Inbound WhatsApp message received from an existing salon customer.
* **SDK:** `@google/genai` (Node.js).
* **Authentication:** `GEMINI_API_KEY` environment variable.
* **Function:** Generates conversational booking replies redirecting customer to `https://booking.hivance.app/{branch_slug}`.
* **Invocation File:** `services/whatsapp-bridge/services/aiService.js`.

---

## 9. AI Agent & Orchestration Architecture

### Agent Assembly (`google-adk`)
* **Master Agent:** `LlmAgent(name="hivance_copilot")` in `gemini-orchestrator/app/agent.py`.
* **Sub-Agent Integration:** `sub_agents=[analyst]` using `mode="single_turn"` in `gemini-orchestrator/app/agents/analyst/agent.py`.
* **ADK Session Service:** `DatabaseSessionService` backed by Supabase PostgreSQL via SQLAlchemy connection pooling (`asyncpg`).

### Fast-Path Tool Registry (`gemini-orchestrator/app/tools/`)
1. `get_financial_summary(period)`: Revenue, invoice counts, average ticket, payment method breakdown.
2. `get_my_salary(month)`: Self-scoped staff pay derivation via `get_my_earnings()` RPC.
3. `get_staff_salary(staff_name, period_from, period_to, rules_override)`: Owner-scoped team pay and what-if calculations.
4. `get_stylist_metrics(period)`: Stylist revenue ranking and service counts.
5. `get_service_analytics(period)`: Service volume and revenue ranking.
6. `get_staff_service_breakdown(period, staff_name)`: Itemized counts of services performed per staff.
7. `get_customer_insights(focus)`: Lapsed regulars, birthdays this month, callback follow-ups.
8. `get_catalog_pricing(kind, query)`: Menu prices, durations, and category definitions.
9. `manage_memory(action, key, value, label)`: Persistent user preference storage.
10. `generate_or_edit_image(prompt, use_attached_image)`: Marketing poster generation.

### Analyst Agent Architecture
When a user asks a complex multi-step question (comparisons, what-if scenarios, margin loss), the Master Agent routes to the `analyst` sub-agent:
1. `plan_calculation`: Declares target entities, period, service groups, and required arithmetic rules.
2. `query_data`: Semantic query compiler executing bounded reads through `db.gateway`.
3. `compute_rules_tool`: Dispatches rows to `services.compute.commission_calc` or `services.compute.aggregate`.
4. `render_derivation_card` / `render_comparison_card`: Formats computed results into UI cards.

### Output Verification & Guardrails: Pay Guard Linter
In `gemini-orchestrator/app/tools/pay_guard.py` and `services/narration/linter.py`, the `after_model_callback` intercepts all pay-related responses. If the LLM output text hallucinates or drifts by a single digit compared to the tool's deterministic payload, the linter **replaces the LLM text** with a deterministic rendering.

---

## 10. AI Business Workflow Matrix

| # | Workflow Name | Status | Model Used | Business Data Accessed | Tools Used | AI Role / Level | Human Approval Required? | Code Verification Source |
|---|---------------|--------|------------|------------------------|------------|-----------------|--------------------------|--------------------------|
| 1 | Business Q&A | **LIVE** | `gemini-3.5-flash-lite` | Invoices, payments, catalog | Fast-path tools (1–8) | Decides tool, narrates data | No (Read-only) | `gemini-orchestrator/app/agent.py` |
| 2 | Revenue Analysis | **LIVE** | `gemini-3.5-flash-lite` | `invoices`, `invoice_payments` | `get_financial_summary`, `analyst` | Period comparison & synthesis | No (Read-only) | `gemini-orchestrator/app/tools/financial.py` |
| 3 | Staff Salary Calc | **LIVE** | `gemini-3.5-flash-lite` | `staff_salary_rules`, `invoices` | `get_staff_salary`, `compute_rules` | Zero math; narrates Python derivation | Yes (to save rule) | `gemini-orchestrator/app/tools/team_salary.py` |
| 4 | Commission Calc | **LIVE** | `gemini-3.5-flash-lite` | `invoice_line_items` | `compute_rules`, `per_item_rate` | Zero math; narrates Python derivation | Yes (to save rule) | `gemini-orchestrator/app/services/compute/commission_calc.py` |
| 5 | Opportunity Finder | **BETA / PARTIAL** | `gemini-3.5-flash-lite` | Customer invoices, branch attribution | `audience.py`, `branch_attribution.sql` | Filters & candidate scoring | Yes (HITL proposal) | `gemini-orchestrator/app/data/audience.py` |
| 6 | Retention / Slippage | **LIVE** | `gemini-3.5-flash-lite` | `customers.last_visit_date`, recall | `get_customer_insights` | Categorization & reporting | No | `gemini-orchestrator/app/tools/customers.py` |
| 7 | Next Appt Recom. | **LIVE** | `gemini-3.5-flash-lite` | Customer visit history, slot grid | `suggest` (via RPCs 040 & 003) | Recommends interval & time slot | Yes (Staff applies to sheet) | `gemini-orchestrator/app/rebook.py` |
| 8 | Recommended Next Service | **LIVE** | `gemini-3.5-flash-lite` | Past service line items, catalog | `suggest` (via RPC 040) | Infers follow-up service (e.g. roots) | Yes (Staff applies to sheet) | `gemini-orchestrator/app/rebook.py` |
| 9 | Personalized Offers | **BETA / PARTIAL** | `gemini-3.5-flash-lite` | Customer history, catalog margin | Template T9 dispatch | Drafts copy & selects target | Yes (Owner confirms) | `plans/workflow/regular_offer_planning/` |
| 10 | WhatsApp Sending | **LIVE** | `gemini-2.5-flash` | Customer phone, branch slug | Meta/YCloud Template Engine T1–T9 | Direct automated reply | Yes (Campaigns) / No (Auto-replies) | `services/whatsapp-bridge/controllers/whatsappController.js` |
| 11 | Birthday Marketing | **LIVE** | `gemini-3.5-flash-lite` | `customers.birth_day/month` | `get_customer_insights(focus="birthdays")` | Filters cohort for messaging | Yes (Owner triggers) | `salon-erp-base/src/pages/CustomersPage.tsx` |
| 12 | Festival Marketing | **BETA / PARTIAL** | `gemini-3.5-flash-lite` | `festival_calendar_2026.csv`, `ai_festivals` | SQL seed & planning tools | Festival copy & timing | Yes | `docs/data/festival_calendar_2026.csv` |
| 13 | Voice Interaction | **LIVE** | `gemini-live-2.5-flash` | Live voice audio, tool execution | `run_live_session`, in-process tools | Full bi-directional voice assistant | No | `gemini-orchestrator/app/live.py` |
| 14 | Image Generation | **LIVE** | `gemini-2.5-flash-image` | Salon name, catalog services, image bytes | `generate_or_edit_image` | Synthesizes/edits marketing posters | Yes | `gemini-orchestrator/app/tools/imagegen.py` |

---

## 11. End-to-End Billing Workflow Trace

The checkout pipeline in Hivance traces across the following exact chain:

```
1. UI Interaction:
   User searches customer or taps "New Walk-in" on PWA
   → `salon-erp-base/src/components/CustomerSearchField.tsx`
   → Handler: `searchSalonCustomers` (`salon-erp-base/src/services/customerService.ts`)
   → Database: Calls RPC `search_salon_customers` (migration 021) under Postgres RLS

2. Service & Staff Selection:
   Stylist adds catalog items or ad-hoc custom services
   → `salon-erp-base/src/pages/NewWalkInPage.tsx:handleAddCatalogItem`
   → Stylist attribution assigned per line (`selectedServices[i].staffId`)
   → Validation: `unattributedLines()` (`salon-erp-base/src/lib/billing.ts`) blocks checkout if any line lacks a staff ID

3. Billing Computation:
   Pure functional arithmetic computes gross, line discounts, and bill total
   → `computeTotals(lines, discountInput)` (`salon-erp-base/src/lib/billing.ts`)
   → Multi-split payment balancing validated via `splitIsBalanced()`

4. Database Persistence (Atomic Transaction):
   User taps "Charge"
   → Handler: `handleFinalCharge` / `handleSaveBillingFirst` (`NewWalkInPage.tsx:1521, :1571`)
   → Step A: `upsertWalkInCustomer` calls RPC `upsert_walkin_customer` (migration 018)
   → Step B: `supabase.from('invoices').insert()` records invoice row
   → Step C: `supabase.from('invoice_line_items').insert()` records itemized lines
   → Step D: `supabase.from('invoice_payments').insert()` records payment splits
   → Step E: `supabase.from('invoices').update({ status: 'COMPLETED' })` completes ticket

5. Automated WhatsApp Receipt Dispatch (Fire-and-Forget):
   `sendReceipt(invoiceId, cleanPhone)` (`NewWalkInPage.tsx:1551`)
   → `bridgePost('/send')` (`salon-erp-base/src/services/whatsappService.ts`)
   → Endpoint: `POST /api/whatsapp/send` (`services/whatsapp-bridge/controllers/whatsappController.js`)
   → Verifies branch messaging permissions (`db.checkWhatsAppPermissions`)
   → Atomically debits branch wallet credit (`db.deductWalletCredit`)
   → Dispatches template T5 `hivance_receipt_v1` via YCloud API

6. Post-Billing Next-Visit AI Trigger:
   UI sets `billedCustomer` state (`NewWalkInPage.tsx:1558`)
   → Success screen suppresses instant redirect and displays "Book Next Visit" button
   → Tapping opens `CreateBookingSheet` (`salon-erp-base/src/components/CreateBookingSheet.tsx`)
```

---

## 12. End-to-End Next-Visit AI Workflow Trace

```
1. Trigger:
   Staff opens `CreateBookingSheet` on checkout success screen with `rebookCustomer` payload.

2. Baseline Deterministic Interval Calculation:
   `fetchRecallContext(customerId)` (`salon-erp-base/src/services/customerService.ts`)
   → Calls Postgres RPC `get_recall_context` (migration 020)
   → Calculates exact customer median visit gap:
     median = sorted_gaps[len / 2]
   → Pre-fills date input instantly on screen (zero model dependency).

3. AI Suggestion Invocation:
   Staff taps "Suggest Next Visit" button (`CreateBookingSheet.tsx:handleSuggest`)
   → `suggestNextVisit({ customerId, branchId })` (`salon-erp-base/src/services/rebookAiService.ts`)
   → HTTP Request: `POST /api/ai/rebook/suggest` (Cloud Run AI Orchestrator)

4. Context Gathering in Orchestrator:
   `gemini-orchestrator/app/rebook.py:suggest`
   → Authenticates caller role (`_require_role`: OWNER, MANAGER, STAFF). APPRENTICE is refused.
   → Fetches up to 6 historical visits and active branch catalog via RPC `get_rebook_ai_context` (migration 040).
   → Probes candidate target dates (offsets -3, 0, +3 days from median) for real available slots via RPC `get_branch_availability` (migration 003).

5. Gemini Model Reasoning:
   Calls Vertex AI `gemini-3.5-flash-lite` with structured `response_schema` (`_RESPONSE_SCHEMA`):
   → System Prompt instructs model on service progression logic:
     "global colour today → root touch-up in 3 weeks; smoothing treatment → maintenance wash".
   → Model selects: `interval_days`, `service_ids`, `preferred_time`, `reason`.

6. Server-Side Verification & Clamping:
   `_resolve()` (`gemini-orchestrator/app/rebook.py:467`):
   → Validates proposed `service_ids` against active branch catalog. Unknown IDs are dropped.
   → Clamps `interval_days` to `1..horizon_days`.
   → Re-checks slot availability for exact duration of chosen services. If requested time is unavailable, snaps to nearest open slot.
   → Meters action in `public.ai_usage_ledger` (`kind: 'rebook_suggest'`).

7. UI Review & Human Acceptance:
   `CreateBookingSheet.tsx` displays AI proposal banner with reasoning sentence.
   → Stylist reviews date, time, and service chips.
   → Tapping "Apply" fills form fields; stylist can override any value.
   → Tapping "Create Booking" commits appointment via RPC `create_staff_booking` (migration 019).
```

---

## 13. Salary & Commission Workflow Trace

### Deterministic Math vs. AI Reasoning Separation
* **Mathematical Rules:** Handled **100% deterministically in Python/SQL**. Gemini is forbidden from calculating percentages, bases, or commissions.
* **Storage Layer:** Authoritative pay structures are stored in table `public.staff_salary_rules` (`rules: jsonb`) via migration 028/033.
* **Calculation Engine:** `gemini-orchestrator/app/services/compute/commission_calc.py` and `gemini-orchestrator/app/services/compute/aggregate.py`.
  * Supported rule types: `flat_base`, `per_item` (flat ₹ per service), `percent_of_value` (% of revenue).
  * Arithmetic is executed strictly using Python `Decimal` objects.
* **AI Copilot Role:**
  * When an owner asks "What is Rahul's salary?", Gemini calls tool `get_staff_salary(staff_name="Rahul")`.
  * The tool retrieves real invoice line items performed by Rahul, evaluates active `staff_salary_rules`, executes `compute_rules()`, and returns a structured payload with `matched_rows`, `services_performed`, `unmatched_services`, and a `ui_card`.
  * Gemini receives the structured result and composes a 1–2 sentence natural language summary.
* **Verification & Auditability:**
  * The frontend renders an interactive derivation card showing every individual service counted and every discount applied.
  * In the Copilot, `pay_guard.py` verifies output digits against tool payload before sending to client.
  * In the ERP UI (`StaffProfilePanel.tsx`), the owner can view and edit the exact rules.

---

## 14. Marketing & Retention Workflows

1. **Cohort Analysis & Lapsed Customers:**
   * Handled via `get_customer_insights(focus="lapsed")` reading `customers.last_visit_date` under RLS.
2. **Campaign Drafting & Offer Economics:**
   * Implemented in `salon-erp-base/src/pages/CustomersPage.tsx`.
   * Template T9 (`hivance_salon_offer_v1`) sent via `services/whatsapp-bridge`.
3. **Opt-Out & Compliance:**
   * Automated incoming `STOP` / `UNSUBSCRIBE` handling in `services/whatsapp-bridge/controllers/whatsappController.js:handleIncomingMessage` updates `customers.accepts_marketing = false`.

---

## 15. Real-Time Live Voice Workflow

* **Endpoint:** `WS /api/ai/live-ws` (`gemini-orchestrator/app/main.py:273`)
* **Session Handler:** `gemini-orchestrator/app/live.py:run_live_session`
* **Model:** `gemini-live-2.5-flash` at Vertex AI `location="global"`
* **Protocol & Audio Specifications:**
  * Client sends Subprotocol `jwt.<SUPABASE_JWT>`.
  * Client streams 16-bit Linear PCM audio at `16,000 Hz` mono in binary frames.
  * Vertex AI returns 16-bit Linear PCM audio at `24,000 Hz` mono.
* **In-Process Tool Dispatch:**
  * When Gemini issues a `tool_call` over the WebSocket, `_dispatch_tool_call` executes the allowlisted tool in-process using `asyncio.to_thread` with the caller's JWT.
  * Tool results are returned over the socket as `FunctionResponse`, allowing Gemini to speak the answer.
* **Budget & Session Bounds:**
  * Hard session deadline: `45 seconds` (`AI_LIVE_MAX_SESSION_SECONDS`).
  * Session admission is metered atomically via `claim_ai_usage('voice_session')`. If the session fails before `setupComplete`, the slot is refunded via `release_ai_usage` (migration 038).

---

## 16. Observability, Logging & Rate Limiting

### Structured JSON Logging (`gemini-orchestrator/app/observability.py`)
All events are emitted as single-line JSON objects with standard context headers:
```json
{
  "ts": 1723485000.123,
  "level": "INFO",
  "request_id": "9f8a7b6c5d4e...",
  "org_id": "8a90edfb-b051-4b51-acc4-78d906204b84",
  "branch_id": "66dd513a-702c-421f-b38f-e0dab7308be8",
  "user_id": "f47ac10b-58cc-4372-a567-0e02b2c3d479",
  "mode": "interactive",
  "component": "master",
  "event": "llm_call",
  "model": "gemini-3.5-flash-lite",
  "input_tokens": 2840,
  "output_tokens": 145,
  "cached_tokens": 2450,
  "ms": 412.5
}
```

### Verified Observable Events:
1. `llm_call`: Tracks model, input tokens, output tokens, cached tokens, and latency (`ms`).
2. `route_decision`: Logs user intent and chosen tool.
3. `tool_call`: Logs tool name, execution time (`ms`), success status, and error codes.

### Rate Limiting & Metering (`ai_usage_ledger`)
* Every AI action claims quota against `public.claim_ai_usage()` in PostgreSQL:
  * **Counter Plan (₹199/mo):** 30 chat/day (400/mo), 3 voice sessions/day (40/mo), 0 images, 0 rebooks.
  * **Full Plan (₹800/mo):** 100 chat/day (2,000/mo), 6 voice sessions/day (150/mo), 10 images/day (30/mo), 30 rebooks/day (400/mo).

---

## 17. Production Deployment Architecture

```
┌──────────────────────────┬──────────────────────┬────────────────────────────┬─────────────────────────────┐
│ Component                │ Service / Host       │ Region / Environment       │ Deployment Automation       │
├──────────────────────────┼──────────────────────┼────────────────────────────┼─────────────────────────────┤
│ PWA (ERP Hub)            │ Firebase Hosting     │ salonos-500214.web.app     │ Cloud Build + Firebase CLI  │
│ AI Orchestrator          │ Google Cloud Run     │ asia-south1 (salonos-500214)│ Cloud Build / deploy.sh     │
│ Auth Bridge              │ Cloud Functions Gen2 │ asia-south1 (salonos-500214)│ Cloud Build (gcloud deploy) │
│ WhatsApp Bridge          │ Render / Express     │ Production Node.js Runtime │ Git Push / Render Auto-sync │
│ Booking Portal           │ Vercel               │ booking.hivance.app        │ Vercel Next.js CI/CD        │
│ Database & Storage       │ Supabase             │ AWS ap-south-1 (Mumbai)    │ SQL Migration Ledger        │
└──────────────────────────┴──────────────────────┴────────────────────────────┴─────────────────────────────┘
```

---

## 18. Security & Data-Access Isolation Model

### Tenant Isolation Guarantee
* **Question:** What prevents one salon from accessing another salon's business data?
* **Answer:** **PostgreSQL Row-Level Security (RLS) driven by cryptographic claims**.
  * The user's identity and `org_id` are cryptographically embedded inside the Supabase ES256 JWT by `auth-bridge` during OTP verification.
  * The Cloud Run AI backend holds no service-role key and passes this user JWT on every database query.
  * Every table (`invoices`, `customers`, `staff_salary_rules`, `appointments`) enforces restrictive RLS policies matching `org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid`.
  * Cross-tenant access is physically impossible at the database engine level.

---

## 19. Technical Evidence Matrix

| Claim | Verified? | Code Location | Runtime Evidence Needed? | Recommended Screenshot |
|---|---|---|---|---|
| Hivance runs in production | **YES** | `firebase.json`, `salon-erp-base/cloudbuild.yaml` | Yes | PWA running at `hub.hivance.app` |
| Cloud Run hosts AI backend | **YES** | `gemini-orchestrator/cloudbuild.yaml`, `deploy.sh` | Yes | GCP Cloud Run Service Console |
| Vertex AI / Gemini is used | **YES** | `gemini-orchestrator/app/agent.py`, `gemini-orchestrator/app/rebook.py` | Yes | Vertex AI Metrics Dashboard |
| Gemini Developer API is used | **YES** | `services/whatsapp-bridge/services/aiService.js` | Yes | YCloud Webhook Logs |
| AI performs business Q&A | **YES** | `gemini-orchestrator/app/agent.py`, `gemini-orchestrator/app/tools/` | No (Code verified) | PWA `/ai` Chat Screen with Cards |
| AI performs salary analysis | **YES** | `gemini-orchestrator/app/tools/team_salary.py`, `services/compute/` | No (Code verified) | Staff Pay Derivation UI Card |
| AI recommends next visit | **YES** | `gemini-orchestrator/app/rebook.py`, `CreateBookingSheet.tsx` | No (Code verified) | Rebook Sheet AI Suggestion Banner |
| AI can use business tools | **YES** | `gemini-orchestrator/app/tools/__init__.py` (10 Tools) | No (Code verified) | Orchestrator Structured Tool Logs |
| AI usage is logged | **YES** | `gemini-orchestrator/app/observability.py`, `migration 031` | Yes | Supabase `ai_usage_ledger` Table |
| Tenant isolation exists | **YES** | `gemini-orchestrator/app/auth.py`, `app/supa.py`, `salonos_rls.sql` | No (Code verified) | RLS Policies in Supabase Studio |

---

## 20. Final Judge-Facing Technical Summary

### Frontend
Built with **React 19, TypeScript, and Vite**, Hivance is packaged as an installable Progressive Web Application (PWA) with Workbox offline-first caching, deployed on Firebase Hosting. It delivers responsive, sub-second POS billing, calendar management, staff commissions, and an embedded multi-turn AI Copilot interface.

### Authentication
Security is established via a zero-trust cryptographic pipeline. End users authenticate via **Firebase Phone OTP**. A dedicated Google Cloud Function Gen2 (`auth-bridge`) validates the Firebase token and mints an **asymmetric ES256 Supabase-compatible JWT** carrying the verified salon tenant ID (`org_id`), branch ID, and role.

### Data Layer
Data persistence is managed by **Supabase PostgreSQL 17.6**. Every table is guarded by **PostgreSQL Row-Level Security (RLS)**. The application and AI layers hold no administrative bypass keys; all operations inherit the tenant-isolated permissions of the signed-in user.

### AI Orchestration
AI workflows are powered by a custom **FastAPI orchestrator built on Google ADK (`google-adk`)**, deployed as a containerized service on **Google Cloud Run**. It features a Master Copilot Agent, a specialized Analyst Sub-Agent for structured reasoning, a 10-tool RLS database integration catalog, and a runtime digit linter that prevents mathematical hallucinations.

### Gemini & Google Cloud
* **Gemini 3.5 Flash Lite (Vertex AI):** Powers the core Copilot agent, analyst reasoning, and checkout rebooking suggestion engine.
* **Gemini Live 2.5 Flash (Vertex AI Live):** Delivers real-time, bi-directional 16kHz/24kHz PCM voice interactions with sub-second latency.
* **Gemini 2.5 Flash Image (Vertex AI):** Generates and edits marketing posters and localized promotional graphics stored in private Cloud Storage buckets.
* **Google Cloud Infrastructure:** Artifact Registry, Cloud Build CI/CD, Secret Manager, and IAM Service Accounts in region `asia-south1`.

### AI Workflows
Hivance automates the entire salon lifecycle: conversational business analytics, staff commission modeling, customer retention analysis, personalized rebooking suggestions based on service progression patterns, localized WhatsApp transactional dispatches, and generative marketing posters.

### Security & Observability
Multi-tenancy is cryptographically isolated via RLS. AI requests are metered atomically through `public.ai_usage_ledger` with per-user daily and per-org monthly spend caps. Real-time structured JSON logging tracks model performance, request latency, token consumption, and context caching discounts.

```
+-----------------------------------------------------------------------------------------+
|                                    HIVANCE TOPOLOGY                                     |
+-----------------------------------------------------------------------------------------+
| [ PWA (React 19 / Vite) ] ──(Firebase OTP)──▶ [ Auth Bridge (Cloud Functions Gen2) ]   |
|            │                                                     │                      |
|            │                                              (Mints ES256 JWT)             |
|            ▼                                                     ▼                      |
| [ Cloud Run AI Orchestrator ] ──(PostgREST under RLS)──▶ [ Supabase PostgreSQL 17 ]     |
|   • google-adk Agent Loop                                  • Multi-tenant RLS           |
|   • Fast-Path Tools (10)                                   • ai_usage_ledger            |
|   • Pay Guard Digit Linter                                 • ADK Session State          |
|            │                                                                            |
|            ▼ (Vertex AI IAM ADC)                                                        |
| [ Google Vertex AI Platform ]                                                           |
|   • gemini-3.5-flash-lite (Chat Copilot & Rebook Engine)                                |
|   • gemini-live-2.5-flash (Real-Time Bi-directional Voice)                              |
|   • gemini-2.5-flash-image (Marketing Poster Generation)                                |
+-----------------------------------------------------------------------------------------+
```

---

# HACKATHON SUBMISSION FACT SHEET
### Build with Gemini XPRIZE — Verified Codebase Facts

1. **Google Cloud Run Service:** Production service `gemini-orchestrator` running Python 3.12, FastAPI, and `google-adk` in region `asia-south1` on GCP project `salonos-500214`.
2. **Primary AI Models on Vertex AI:**
   * `gemini-3.5-flash-lite` (Chat Copilot, Analyst Sub-Agent, Rebook Suggestion)
   * `gemini-live-2.5-flash` (Bi-directional real-time PCM audio Live Voice)
   * `gemini-2.5-flash-image` (Generative marketing poster creation and editing)
3. **Implicit Context Caching:** Engineered with strict byte-stable prompt prefixes (Block 1) and dynamic identity injection (Block 2) to maximize Vertex AI prompt caching discounts (~90% input cost reduction).
4. **Deterministic Mathematics Invariant:** AI models are architecturally prevented from performing arithmetic; all financial and commission calculations execute via deterministic Python/SQL service modules (`services/compute/`), verified by runtime digit linting (`pay_guard.py`).
5. **Cryptographic Multi-Tenant Isolation:** Zero service-role keys in the AI layer. User identity is minted into an ES256 JWT via Cloud Functions Gen2 and passed through to PostgreSQL Row-Level Security (RLS).
6. **Next-Visit Rebooking Suggestion:** Combines deterministic median interval math (migration 020), live branch slot availability (migration 003), and Vertex AI Gemini service progression reasoning (migration 040) with full stylist UI review.
7. **Built-in AI Spend Governance:** Atomic rate-limiting and cost ledger (`ai_usage_ledger`, migration 031/038) enforcing strict per-user daily and per-org monthly financial caps.
