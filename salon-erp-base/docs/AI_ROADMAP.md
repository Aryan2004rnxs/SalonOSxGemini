# Hivance — AI Roadmap & XPRIZE Build Plan

> Living document. Tracks every AI capability, its priority, effort, and how it maps to the
> **Build with Gemini XPRIZE** judging criteria (deadline **Aug 17, 2026**).
>
> **Judging criteria (3, equally weighted):**
> 1. **Business Viability** — real business, real arms-length users, real revenue, sustainable model.
> 2. **AI-Native Operations** — AI live in production, executing key business decisions, running continuously (needs **agent execution logs + Gemini API usage records**).
> 3. **Category Impact** (Small Business Services) — meaningfully moves the needle for neighborhood salons.
>
> **Hard compliance gates:** ≥1 live **Gemini API** LLM call in the deployed app; ≥1 **Google Cloud** product; disclose pre-existing code (this repo predates the window — the AI layer is the new in-window work).

---

## Priority tiers

| Tier | Meaning |
|------|---------|
| **P0 — Must ship** | Without this we fail a criterion or the compliance gate. Build first. |
| **P1 — Should ship** | Strong differentiator / directly lifts a criterion. Build if P0 is stable. |
| **P2 — Nice / video wow** | Great for the 3-min video and category impact; build only if time remains. |
| **P3 — Defer** | High effort or external-dependency risk; post-competition. |

---

## The 8 capabilities

### 1. Voice quick-entry — "Rahul haircut" → auto-fills staff + service
- **Tier:** P2 (video wow)
- **AI needed?** Lightweight. On-device Web Speech API → text, then **one Gemini call** to parse messy speech into structured `{ staff, service, qty }` against the salon's catalog. Gemini earns its place by handling accents/aliases ("dadhi" → Beard Trim).
- **Why it matters:** Spectacular in the demo video; reinforces "AI-native, hands-free front desk."
- **Edge cases:** noisy salon; Indian-English/Marathi accents; Web Speech needs connectivity; multiple "Rahul"s; service-name variants; must confirm before saving (never auto-commit money).

### 2. Auto-schedule callback based on services done  ⭐ core AI-native
- **Tier:** P0
- **What:** On checkout, if "Schedule Callback" is on, a background Gemini step reads today's services + past history and **decides the ideal next-visit date** (e.g. haircut → ~4 wks, color → ~3 wks, facial → ~6 wks), writes `customers.next_callback_date`, and logs the decision.
- **Maps to:** AI-Native (AI makes a key retention decision autonomously) + Business Viability (retention = revenue).
- **Builds on:** existing `customers.next_callback_date`, `campaign_delivery_logs`.
- **Edge cases:** no history (fall back to service defaults); multiple services (take the shortest sensible cycle); don't double-schedule; respect `accepts_marketing`.

### 3. Marketing asset + message generation (posters + WhatsApp copy)
- **Tier:** P1 for **text copy** (Gemini); **P2** for **image/poster** (Imagen/Gemini image).
- **What:** Gemini generates on-brand WhatsApp/Insta captions and offer copy; later, generated poster images.
- **Maps to:** Category Impact + AI-Native.
- **Edge cases:** brand consistency; Hinglish tone; image gen is slower/costlier — ship text first.

### 4. Google review fetch + AI-suggested replies
- **Tier:** P3 (defer)
- **Why deferred:** fetching reviews needs **Google Business Profile API** with owner verification — approval can take weeks and requires the salon to grant access. High external-dependency risk for a solo dev in the window. Reply-drafting via Gemini is trivial; the *fetch* is the blocker.
- **Interim:** let the owner paste a review → Gemini drafts a reply. No API dependency.

### 5. Finance / ops copilot — real Gemini over real salon data  ⭐ compliance-critical
- **Tier:** P0
- **What:** Replace the fake `aiService.ts` simulation with a **real Gemini call** via a Cloud Run/Function endpoint (`/api/ai/copilot`). Answers grounded in live data: "how much did we earn today?", "what's Rahul's month-to-date + projected salary?", "is my haircut price too low?", "should I add a service?".
- **Maps to:** satisfies the **mandatory Gemini gate** + AI-Native + Business Viability.
- **Builds on:** `AIPage.tsx` already fetches live context and calls `/api/ai/copilot` (endpoint doesn't exist yet).
- **Edge cases:** never hallucinate numbers — compute in SQL, let Gemini *explain*; scope to the org's JWT; rate-limit; graceful fallback.

### 6. Inactivity watchdog → AI-generated action tasks  ⭐ "AI governs operations"
- **Tier:** P0 (merge with #2 into one **daily autonomous ops agent**)
- **What:** A scheduled job (Cloud Scheduler → Cloud Run) that runs daily: finds lapsed customers / due callbacks / quiet-day gaps, and has Gemini **decide and queue** actions — win-back, callback reminder, reschedule nudge — into `campaign_delivery_logs`, logging every run.
- **Maps to:** AI-Native's strongest signal — "AI executes key decisions continuously." The cron history **is** the evidence.
- **Edge cases:** cooling-off period (don't spam — index already exists); scale-to-zero cost; empty salons (nothing to do → log "no action").

### 7. Festival-aware marketing (Holi, Diwali… by salon city)
- **Tier:** P1 (cheap, high India-relevance)
- **What:** Calendar of Indian festivals × salon city → Gemini drafts a themed offer message, queued via the same ops agent.
- **Maps to:** Category Impact (deeply local) + continuous AI ops.
- **Edge cases:** regional festival variance; timing (fire a few days before); dedupe with #6.

### 8. Public booking portal + AI booking agent — `booking.hivance.app/<salon-city>`  ⭐ differentiator
- **Tier:** P1 (highest-impact differentiator) — **but requires new appointments/slots schema (does not exist yet)**
- **What:** A public page per salon where a customer chats with a **Gemini agent**: asks prices, views the service card, and **books an open slot** 24/7. Generates arms-length users + rich logs.
- **Maps to:** all three criteria — customer-facing AI executing bookings autonomously; real users; category impact.
- **Blocker:** need `appointments` + availability model (current schema is walk-in/invoice only).
- **Edge cases:** double-booking; timezone; no-auth spam; staff availability; owner override.

---

## Competition build order (the spine)

**Phase A — Compliance + credibility (Week 1, P0):**
1. Fix `AIPage.tsx:355` literal-`₹${}` bug + remove fake-AI theater.
2. Stand up real **Gemini** endpoint `/api/ai/copilot` (Cloud Run/Function, mirrors `services/auth-bridge` deploy pattern) → makes #5 real, clears the mandatory-Gemini gate.
3. Add an **AI execution log** table/collection (prompt, decision, tokens, timestamp, org) → submission evidence.

**Phase B — AI actually runs the business (Week 2, P0):**
4. Daily **autonomous ops agent** (Cloud Scheduler → Gemini) = #2 + #6 + #7 queued into `campaign_delivery_logs`, every run logged. This is the AI-Native proof.

**Phase C — Differentiate + wow (Weeks 3–4, P1):**
5. Booking portal + Gemini booking agent (#8) — build the appointments model, then the public page.
6. Marketing text + festival copy (#3 text, #7) surfaced in-app + via the agent.

**Phase D — Polish + video (Week 5, P2):**
7. Voice quick-entry (#1) as the video showpiece; poster images (#3) if time.

**Deferred (P3):** Google review fetch (#4) — external-approval risk.

---

## Evidence to capture continuously (for the submission)
- Gemini API usage records + per-run agent execution logs (Phase A #3).
- Daily ops-agent run history (proves "running continuously").
- Arms-length user count + who they are + testimonials (consented).
- Revenue by month (May–Aug), arms-length vs **related-party** (mother's salon = related-party, reported separately).
- Costs (hosting + Gemini, covered by $300 GCP credit) + marketing spend (even if ₹0).
- <3-min YouTube demo showing the AI running in production.
