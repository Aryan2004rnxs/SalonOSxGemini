# Automated Regular Offer Planning Workflow Strategy

## Executive Summary & Architecture Overview

This plan defines the end-to-end operational workflow for the **Automated Regular Offer Planning Engine**. Designed from a veteran salon owner's perspective, this system balances **chair capacity maximization** with **strict profit margin protection**.

The workflow runs via **cron schedule or manual owner invocation**. It combines macro environmental predictions (weather, day of week, season), dynamic festival takeover boundaries, multi-stage deterministic customer filtering, multi-agent AI formulation, and an interactive owner approval dashboard.

```
┌──────────────────────────────────────────────────────────────────────────────────┐
│                        REGULAR OFFER PLANNING WORKFLOW                           │
│                                                                                  │
│ [Cron Trigger (Mon 7:30 AM / Wed 7:30 PM Emergency) / Manual Invocation]         │
│         │                                                                        │
│         ▼                                                                        │
│ ┌──────────────┐     Collision with Festival T-17 Window?                        │
│ │ Festival T-17├──────────────────────────────────────────►│ HALT WORKFLOW     │ │
│ │ Collision    │                                           │ (Festival Agent   │ │
│ └──────┬───────┘                                           │  Takes Over)      │ │
│        │ Clear of T-17 Festival Window                     └───────────────────┘ │
│        ▼                                                                         │
│ ┌──────────────┐     Predicted 3-Day Occupancy (Bookings + Weather/Walk-ins)     │
│ │ Macro      ├──────────────────────────────────────────►│ HALT WORKFLOW     │ │
│ │ Predictor  │     >= 80% Full Predicted                   │ (Protect Margins) │ │
│ └──────┬───────┘                                           └───────────────────┘ │
│        │ Occupancy < 60% Predicted                                               │
│        ▼                                                                         │
│ ┌──────────────┐   1. Opt-out / DND Filter ('STOP' sent)                           │
│ │ Phase 2:     ├── 2. Active Future Booking Filter (Already booked -> EXCLUDE)    │
│ │ Deterministic├── 3. Upcoming Birthday/Milestone Filter (Bday in 30d -> EXCLUDE) │
│ │ Customer     ├── 4. Recent Visitor Protection (< 14 days)                      │
│ │ Filtering    ├── 5. No-Return Boundary (>= 180 days -> Churned Workflow)        │
│ │              └── 6. Target Window (15 - 100 days; bounded compression floor)   │
│ └──────┬───────┘                                                                 │
│        │ Filtered Customer Subsets                                               │
│        ▼                                                                         │
│ ┌──────────────┐   ├── Service & Context Agent (Salon Constraints & Crons)       │
│ │ Phase 3:     ├── Offer Planner Agent (Formulates Custom Offers)                │
│ │ Multi-Agent  ├── Offer Constraint Agent (Margin & Commission Validation Loop)  │
│ │ Formulation  └── Template Verification Agent (Meta WhatsApp Compliance)        │
│ └──────┬───────┘                                                                 │
│        │ Drafted Customer Offer List                                             │
│        ▼                                                                         │
│ ┌──────────────┐   ├── UX Agent: Hook Line ("7 Clients • ₹5,000 Potential Rev")   │
│ │ Phase 4:     ├── Interactive Owner Review Screen (Accept / Edit / Reject)      │
│ │ UX & Owner   └── Feedback & Learning Loop (Updates Salon Context Prompt)       │
│ │ Approval Loop│                                                                 │
│ └──────────────┘                                                                 │
└──────────────────────────────────────────────────────────────────────────────────┘
```

---

## 🏛️ Festival Classification & Strategic Takeover Boundaries

Running promotions on every single festival causes **promo fatigue**, erodes profit margins, and trains customers to never pay full price. Experienced operators categorize festivals into three distinct operational tiers:

```
                          FESTIVAL CLASSIFICATION
                                    │
         ┌──────────────────────────┼──────────────────────────┐
         ▼                          ▼                          ▼
  MAJOR / HIGH-DEMAND       MINOR / LOCAL HOLIDAYS     POST-FESTIVAL SLUMP
 (Diwali, Eid, Christmas,  (Raksha Bandhan, Holi,     (Days immediately 
  Karwa Chauth, Weddings)   Independence Day, etc.)    following major events)
         │                          │                          │
         ▼                          ▼                          ▼
  Capacity Management        Footfall Boosters          Detox & Repair
  (Bundles & Packages)      (Flat/Quick Discounts)     (High-Margin Upgrades)
```

### 1. Festival Classification & Strategy
- **Major High-Demand Festivals** (Diwali, Eid, Christmas, Karwa Chauth, Peak Wedding Season): Demand is naturally higher than capacity. Salons **do not give flat price cuts**. Offers shift exclusively to High-Ticket Bundles or Early-Bird Perks.
- **Minor Festivals & Local Holidays** (Raksha Bandhan, Holi, Independence Day): Used selectively as slow-day fillers only if they fall on slow weekdays (Mon–Thu).
- **Post-Festival Slump** (7–10 days post-event): Footfall drops 40–60%. Activate high-margin Detox & Damage-Repair Packages.

### 2. The $T-17$ Festival Hard Collision Boundary Rule
Salons must stop regular promotional offers well before major festivals to avoid giving discounts to organic holiday traffic and to prevent offer collision with dedicated festival marketing.

- **The Rule**: Before launching the 3-day lookahead workflow, the engine calculates the distance to the next Major Festival:
  $$\text{Days To Major Festival} = \text{Festival Date} - \text{Current Date}$$
- **IF** the 3-day lookahead window touches or collides with $T-17$ (17 days or less before a Major Festival):
  - **HALT Regular Offer Planning Workflow ENTIRELY**.
  - Pass operational control to the dedicated **Festival Marketing Agent / Workflow**.

---

## ⛅ Phase 1: Macro Environmental Predictor & Capacity Gate

Salons cannot rely solely on appointment booking calendars to judge future capacity. Walk-in heavy salons fill up organically due to weather, local footfall patterns, and day-of-week dynamics.

### 1. Macro Operational Data Inputs
Before evaluating offers, the AI check inspects:
1. **Existing Appointment Bookings**: Booked chair slots for the next 3 days.
2. **Day of Week**: Historical weekday vs. weekend footfall variance (e.g. Mon–Thu slump vs. Fri–Sun surge).
3. **Month of Year & Season/Quarter**: Seasonal demand shifts (festive quarter, monsoon slump, summer vacation).
4. **Weather Forecast**: Next 3 days weather (rainy weather spikes hair spa/wash walk-ins; extreme heat impacts afternoon walk-ins).

### 2. AI Occupancy Gate Decision
An AI evaluation check reads the combined Macro Data + Appointment Book:
- **IF** predicted 3-day occupancy is $\ge 80\%$ (due to appointments + expected walk-ins):
  - **HALT WORKFLOW**. Do not generate offers; protect salon margins.
- **IF** predicted 3-day occupancy is $< 60\%$:
  - **PROCEED** to Phase 2.

---

## 🔍 Phase 2: Multi-Stage Deterministic Customer Filtering

Every customer record passes through a 6-stage deterministic filter pipeline:

```
                   ALL SALON CUSTOMER RECORDS
                               │
                               ▼
        ┌──────────────────────────────────────────────┐
        │ 1. Opt-Out / DND Filter ('STOP' sent)        │
        └──────────────────────┬───────────────────────┘
                               ▼
        ┌──────────────────────────────────────────────┐
        │ 2. Active Future Booking Check               │
        │    (Already has upcoming booking -> EXCLUDE) │
        └──────────────────────┬───────────────────────┘
                               ▼
        ┌──────────────────────────────────────────────┐
        │ 3. Upcoming Birthday / Milestone Filter      │
        │    (Bday/Anniversary in 30 days -> EXCLUDE)  │
        └──────────────────────┬───────────────────────┘
                               ▼
        ┌──────────────────────────────────────────────┐
        │ 4. Recent Visitor Protection (< 14 days)     │
        └──────────────────────┬───────────────────────┘
                               ▼
        ┌──────────────────────────────────────────────┐
        │ 5. Point of No Return Filter (>= 180 days)   │ -- (Passed to Churned Workflow)
        └──────────────────────┬───────────────────────┘
                               ▼
        ┌──────────────────────────────────────────────┐
        │ 6. Target Window & Habituation Guardrail     │
        │    (15 - 100 days; bounded compression floor)│
        └──────────────────────┬───────────────────────┘
                               ▼
                   QUALIFIED CUSTOMER LIST
```

### Detailed Filter Rules & Guardrails

1. **Opt-Out / DND Filter**: Remove all customers who sent `STOP` or opted out of marketing.
2. **Active Future Booking Filter**: Exclude any customer who already has an upcoming appointment booked in the salon calendar (prevents re-booking at a lower price).
3. **Upcoming Birthday / Milestone Filter**: Exclude customers who have a birthday or anniversary coming up in the next 30 days. They will receive an official Birthday Perk soon; sending a regular discount now ruins the excitement of their upcoming gift and wastes margin.
4. **Recent Visitor Protection**: Exclude customers who visited within the last 14 days.
5. **Point of No Return Filter**: Exclude customers with `days_since_last_visit >= 180` (routed to *Churned Customer Workflow*).
6. **Target Window & Frequency Compression Floor**:
   - Primary target window: Clients within **15 to 100 days** since last visit.
   - **Walk-In Heavy Adaptation**: For walk-in salons without pre-bookings, baseline visit intervals are estimated from historical POS receipt gaps.
   - **Bounded Compression Floor Guardrail**: Cycle compression cannot breach biological/service reality (e.g. a 35-day haircut cycle cannot be compressed below a 25-day floor limit).
7. **Discount Habituation Detection (Customer Training Prevention)**:
   - **Operational Requirement**: We must prevent customers from becoming "accustomed" to waiting for offers (only visiting when sent a discount).
   - The AI evaluates client response history: If a client has received 2 consecutive offers and only visits when discounted, **flag them for owner review** rather than automatically sending another discount.

---

## 🤖 Phase 3: Multi-Agent Formulation Pipeline

Once the candidate list is filtered, 5 micro-agents collaborate in a closed feedback loop:

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           MULTI-AGENT PIPELINE                              │
│                                                                             │
│ ┌─────────────────────────┐      ┌─────────────────────────┐                │
│ │ Service & Context Agent │─────►│   Offer Planner Agent   │                │
│ │ (Salon Constraints)     │      │ (Generates Customer     │                │
│ └─────────────────────────┘      │  Offer Proposals)       │                │
│                                  └────────────┬────────────┘                │
│                                               │                             │
│                                               ▼                             │
│                                  ┌─────────────────────────┐                │
│                                  │ Offer Constraint Agent  │                │
│                                  │ (Margin & Stylist Check)│                │
│                                  └────────────┬────────────┘                │
│                                               │ Passed                      │
│                                               ▼                             │
│                                  ┌─────────────────────────┐                │
│                                  │ Template Verification   │                │
│                                  │ Agent (Meta WhatsApp)   │                │
│                                  └─────────────────────────┘                │
└─────────────────────────────────────────────────────────────────────────────┘
```

### Agent Roles & Responsibilities

1. **Offer Planner Agent**: Formulates individual offer proposals based on customer history, spending power, and service gaps.
2. **Service & Context Agent**: Maintains salon capabilities, pricing tiers, COGS boundaries, location constraints, and cron metadata. Updates context when new services or prices change.
3. **Offer Constraint Agent**: Checks generated offers against salon margin bounds and stylist commission rules. If constraints are violated, sends proposals **back to the Offer Planner Agent** with revision reasons.
4. **Template Verification Agent**: Validates offer copy against Meta WhatsApp policies to prevent template rejection or account flags.
5. **UX Agent**: Formats final payload for the owner dashboard.

---

## 📱 Phase 4: UX Presentation & Interactive Owner Approval Loop

No marketing message is sent automatically without explicit salon owner approval.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                         SALON OWNER DASHBOARD UX                            │
│                                                                             │
│ ┌─────────────────────────────────────────────────────────────────────────┐ │
│ │  🔥 ACTION REQUIRED: 7 Target Clients • ₹5,000 Potential Revenue Boost  │ │
│ └────────────────────────────────────┬────────────────────────────────────┘ │
│                                      │ Tap to Review                        │
│                                      ▼                                      │
│ ┌─────────────────────────────────────────────────────────────────────────┐ │
│ │ Interactive Review Screen:                                              │ │
│ │ ┌─────────────────────────────────────────────────────────────────────┐ │ │
│ │ │ Client Name   | Proposed Offer       | Trigger Reason      | Action │ │ │
│ │ ├───────────────┼──────────────────────┼─────────────────────┼────────┤ │ │
│ │ │ Priya Sharma  | Free Hair Spa Add-on | Haircut due (35d)   | [Edit] │ │ │
│ │ │ Rahul Verma   | 20% Off Off-Peak Tue | Quiet Tuesday Slot  | [Remove]│ │
│ │ └─────────────────────────────────────────────────────────────────────┘ │ │
│ │                                                                         │ │
│ │ [ Approve & Send 7 Campaigns ]               [ Reject All & Modify ]   │ │
│ └─────────────────────────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────────────────────┘
```

### 4.1 UX Agent Summary Hook
Generates a single-line hook on the owner's dashboard:
> **"7 Target Clients • ₹5,000 Potential Revenue Boost"**

### 4.2 Interactive Review Modal
The owner taps the alert to view:
- Customer Name & Last Service History.
- Proposed Offer & Rationale.
- Controls: **Approve All**, **Edit List/Offer**, or **Reject**.

### 4.3 Owner Feedback Loop
- **If Approved**: Messages queued for WhatsApp/SMS dispatch.
- **If Rejected/Edited**: Rationale updates the salon's local AI context prompt to tune future agent decision boundaries.

---

## Technical & Architectural Summary

| Module | Logic Type | Key Criterion |
|---|---|---|
| **Festival Boundary** | Hard $T-17$ Collision | Halts regular workflow $\le 17$ days before Major Festivals; Festival Agent takes over. |
| **Macro Predictor** | AI Evaluation | Evaluates appointments + Weather + Day of Week + Seasonality ($< 60\%$ threshold). |
| **Upcoming Birthday Filter** | Deterministic SQL | Excludes customers with birthdays/anniversaries in the next 30 days. |
| **Future Booking Filter** | Deterministic SQL | Excludes customers with active upcoming appointments scheduled. |
| **Compression Floor** | Bounded Guardrail | Compression cannot breach biological service floor (e.g. min 25d for haircuts). |
| **Habituation Guardrail** | AI Behavioral Check | Flags discount-trained customers for owner review rather than auto-discounting. |
| **Agent Pipeline** | Multi-Agent Loop | Planner $\rightarrow$ Constraint Validation $\rightarrow$ Meta Template Verification. |
| **Owner Approval** | Interactive UX | Dashboard hook line; granular edit/reject controls; feedback learning loop. |
