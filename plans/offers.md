# AI Engine Offer Catalog & Strategy Matrix

## Overview & Salon Context Requirements

The AI Engine evaluates offer eligibility by combining **Salon Context Data** with **Practical Data Signal Triggers**. Offer filtering depends directly on the operational capability, data maturity, location economics, and operational model of the salon.

### Salon Context Data (Filter Factors)

Before evaluating individual offer triggers, the AI Engine evaluates 8 core salon data dimensions:

1. **Salon Age (Years in Business)**: Total operating history (determines brand stability, customer baseline, and retention trust).
2. **Customer Data Collection**: Whether the salon actively collects customer phone numbers, visit histories, service preferences, and notes.
3. **Retail Product Sales**: Presence of retail product inventory (e.g., shampoos, conditioners, styling serums).
4. **Target Operational Tier**: Target operational model among Tier 1 (Micro), Tier 2 (Mid-Market), Tier 3 (Luxury), and Tier 4 (Enterprise Chains).
5. **Data Maturity**: Level of historical record depth (`NONE`, `BASIC`, `ADVANCED`).
6. **Pricing Tier & Local Purchasing Power**: `BUDGET`, `MID`, or `LUXURY` tier—driven by location economics, country currency, state capacity, and local neighborhood purchasing power (HNI sensitivity).
7. **Booking Type**: Operational flow (`WALK_IN_HEAVY` vs. `APPOINTMENT_ONLY`).
8. **Client Average Spending Power**: Average ticket size / average order value (AOV) per client visit.


#### Capability Vector Breakdown

| Attribute | Options / Format | Description & Filtering Impact |
|---|---|---|
| `data_maturity` | `"NONE"` \| `"BASIC"` \| `"ADVANCED"` | Controls whether personal triggers (re-booking, lapsed win-back, milestone perks) can be activated. |
| `has_retail_inventory` | `true` \| `false` | Filters out physical Gift-With-Purchase (GWP) and retail mini-sample offers if false. |
| `pricing_tier` | `"BUDGET"` \| `"MID"` \| `"LUXURY"` | Prevents aggressive cash discounting in luxury settings and guides premium bundle offers. |
| `booking_type` | `"WALK_IN_HEAVY"` \| `"APPOINTMENT_ONLY"` | Dictates availability of off-peak yield discounts, flash sales, and advance booking deals. |
| `margin_structure` | `{ service_cogs, retail_cogs }` | Ensures offer discounts do not violate baseline service or product cost boundaries. |

---

## Unmerged Master Offer Catalog

### 1. Flat Cash Discount ($/₹ Off)
- **Definition:** A fixed monetary amount deducted directly from the total bill of a single service (e.g., $10 / ₹500 off).
- **Core Purpose:** Immediate impulse acquisition and quick cash-flow generation during quiet periods.
- **AI Engine Trigger Condition:** Low walk-in count detected in morning/slow periods.
- **COGS / Margin Risk:** High (Erodes cash profit directly)
- **Brand Risk:** High (Trains clients to wait for cash cuts)
- **Tier Viability:** **T1:** High | **T2:** Medium | **T3:** Low | **T4:** Low

---

### 2. Percentage Discount (% Off)
- **Definition:** A relative percentage deducted from a single service price (e.g., 20% off all hair coloring).
- **Core Purpose:** Broad promotional campaigns to drive service volume and attract new trial clients.
- **AI Engine Trigger Condition:** New client acquisition campaigns or seasonal events.
- **COGS / Margin Risk:** High (Impact scales up with service price)
- **Brand Risk:** High (Erodes premium perception)
- **Tier Viability:** **T1:** High | **T2:** Medium | **T3:** Low | **T4:** Medium

---

### 3. Free Service Add-On
- **Definition:** Adding a low-cost, short-duration extra service for free alongside a paid primary service (e.g., Free 5-minute head massage with a haircut).
- **Core Purpose:** Elevating perceived service value without sacrificing core pricing.
- **AI Engine Trigger Condition:** Client selects a core high-margin base service.
- **COGS / Margin Risk:** Very Low (Uses minimal product and short labor time)
- **Brand Risk:** Very Low (Enhances customer satisfaction)
- **Tier Viability:** **T1:** High | **T2:** High | **T3:** High | **T4:** High

---

### 4. Off-Peak / Yield Pricing
- **Definition:** Discounting services restricted exclusively to slow operational days or hours (e.g., 30% off on Tuesdays between 10 AM and 2 PM).
- **Core Purpose:** Maximizing chair utilization during low-footfall time windows.
- **AI Engine Trigger Condition:** Chair occupancy drops below 30% for specific time slots.
- **COGS / Margin Risk:** Low (Recovers revenue from otherwise empty, wasted hours)
- **Brand Risk:** Medium (Acceptable if framed as time-specific savings)
- **Tier Viability:** **T1:** Low | **T2:** Medium | **T3:** High | **T4:** High

---

### 5. Bundled Service Suites
- **Definition:** Combining distinct, complementary services into a single fixed package at a bundled price (e.g., Haircut + Hair Spa + Manicure package).
- **Core Purpose:** Cross-selling lower-demand services alongside high-demand services.
- **AI Engine Trigger Condition:** Client orders 2+ services or shows intent for a makeover.
- **COGS / Margin Risk:** Low (Combines high-margin and low-margin services to protect profit)
- **Brand Risk:** Low (Priced as an exclusive package rather than a service cut)
- **Tier Viability:** **T1:** Medium | **T2:** High | **T3:** High | **T4:** High

---

### 6. Monthly Subscriptions
- **Definition:** Charging a recurring monthly fee for unlimited or designated monthly service access (e.g., $59/month for unlimited blowouts).
- **Core Purpose:** Creating predictable Monthly Recurring Revenue (MRR) and guaranteed client lock-in.
- **AI Engine Trigger Condition:** Client visit frequency reaches 2+ visits/month threshold.
- **COGS / Margin Risk:** Low (High cash flow balances out heavy users)
- **Brand Risk:** Very Low
- **Tier Viability:** **T1:** Unviable | **T2:** Low | **T3:** High | **T4:** High

---

### 7. Re-Booking Incentives
- **Definition:** A time-bound voucher issued at checkout to incentivize booking the next visit before leaving (e.g., "Book your next visit within 5 weeks and get $15 off").
- **Core Purpose:** Shortening the client return cycle (moving frequency from 8 weeks to 5 weeks).
- **AI Engine Trigger Condition:** Service checkout completed; trigger prior to client exit.
- **COGS / Margin Risk:** Low (Drives high long-term annual customer LTV)
- **Brand Risk:** Low
- **Tier Viability:** **T1:** Low | **T2:** High | **T3:** High | **T4:** High

---

### 8. Double-Sided Referrals
- **Definition:** Rewarding both the referring client and the newly referred friend (e.g., "Give $20, Get $20").
- **Core Purpose:** Eliminating booking friction for the new friend while rewarding the advocate.
- **AI Engine Trigger Condition:** Post-visit rating score of 9 or 10 / positive feedback.
- **COGS / Margin Risk:** Medium (Two rewards issued for one new client)
- **Brand Risk:** Low
- **Tier Viability:** **T1:** Low | **T2:** High | **T3:** High | **T4:** High

---

### 9. Retail Cross-Sell (GWP)
- **Definition:** Providing a full-sized retail product for free when booking a high-value service (e.g., Free color-protect shampoo with a hair coloring session).
- **Core Purpose:** Introducing clients to retail home-care products and driving service ticket sizes.
- **AI Engine Trigger Condition:** High-ticket chemical/hair treatments (e.g., Keratin, Color).
- **COGS / Margin Risk:** Low (Retail wholesale cost is typically 50% of retail price)
- **Brand Risk:** Very Low (Feels like a luxury gift)
- **Tier Viability:** **T1:** Low | **T2:** Medium | **T3:** High | **T4:** High

---

### 10. Tiered Spend Thresholds
- **Definition:** A discount that scales higher as total basket size increases (e.g., Spend $100 get $15 off; Spend $200 get $40 off).
- **Core Purpose:** Artificially increasing Average Order Value (AOV) at checkout.
- **AI Engine Trigger Condition:** Cart value reaches 75% of the next reward threshold.
- **COGS / Margin Risk:** Medium (Offset by higher overall transaction size)
- **Brand Risk:** Low (Rewards higher spending rather than discounting baseline services)
- **Tier Viability:** **T1:** Low | **T2:** High | **T3:** High | **T4:** High

---

### 11. Last-Minute Flash Deals
- **Definition:** Short-window, time-sensitive offers sent out with minimal notice (e.g., "3 open slots today at 3 PM — book in the next hour for 25% off").
- **Core Purpose:** Filling immediate cancellations and unexpected daily gaps.
- **AI Engine Trigger Condition:** Cancellation detected within 2–4 hours of appointment.
- **COGS / Margin Risk:** Low (Recovers sudden lost revenue)
- **Brand Risk:** Medium (Must be restricted to emergency empty slots)
- **Tier Viability:** **T1:** Medium | **T2:** High | **T3:** High | **T4:** High

---

### 12. Birthday / VIP Milestone
- **Definition:** An automated celebratory gift voucher or free service upgrade issued during the client's birthday or milestone month.
- **Core Purpose:** Driving high-conversion emotional brand affinity and retention.
- **AI Engine Trigger Condition:** Calendar match with client demographic record.
- **COGS / Margin Risk:** Medium
- **Brand Risk:** Very Low (Feels like a gift, not a discount)
- **Tier Viability:** **T1:** Low | **T2:** High | **T3:** High | **T4:** High

---

### 13. Single-Sided Referral Voucher
- **Definition:** Rewarding only the existing client when they successfully introduce a new customer (e.g., "Refer a friend, get $20 credit after their visit").
- **Core Purpose:** Low-cost customer acquisition using existing client advocacy.
- **AI Engine Trigger Condition:** High client satisfaction rating (NPS >= 9) after 3+ completed visits.
- **COGS / Margin Risk:** Low (Reward is paid after revenue is collected)
- **Brand Risk:** Low
- **Tier Viability:** **T1:** Low | **T2:** High | **T3:** High | **T4:** High

---

### 14. Win-Back / Lapsed Customer Offer
- **Definition:** A high-value direct outreach offer targeted at clients who have stopped visiting (e.g., "We miss you — take $30 off your return visit").
- **Core Purpose:** Reactivating churned customers before they are lost permanently.
- **AI Engine Trigger Condition:** Customer inactive / lapse threshold exceeded (e.g., >60–90 days since last visit).
- **COGS / Margin Risk:** Medium (Worth sacrificing margin to prevent total churn)
- **Brand Risk:** Low (Sent via private direct SMS/Email)
- **Tier Viability:** **T1:** High | **T2:** High | **T3:** High | **T4:** High

---

### 15. First-Time Client Discount
- **Definition:** A one-time price reduction valid strictly on a customer’s very first appointment at the salon.
- **Core Purpose:** Lowering the barrier to entry for brand-new customer acquisition.
- **AI Engine Trigger Condition:** First appointment booking detected for new customer profile.
- **COGS / Margin Risk:** Medium (Treated as Customer Acquisition Cost)
- **Brand Risk:** Low (Accepted industry standard for new client trial)
- **Tier Viability:** **T1:** High | **T2:** High | **T3:** Medium | **T4:** High

---

### 16. Quantity / Volume Discount
- **Definition:** Discounting multiple purchases of the exact same service or product (e.g., Buy 2 facials, get the 3rd at 50% off).
- **Core Purpose:** Driving volume consumption and locking client commitments.
- **AI Engine Trigger Condition:** Client selects multi-session or repeat item quantity at checkout.
- **COGS / Margin Risk:** Medium
- **Brand Risk:** Medium
- **Tier Viability:** **T1:** Medium | **T2:** High | **T3:** Medium | **T4:** High

---

### 17. Free Trial / Mini-Sample
- **Definition:** Handing out travel/deluxe mini samples of high-end product lines following a service visit.
- **Core Purpose:** Low-friction product seeding for future retail revenue.
- **AI Engine Trigger Condition:** First checkout post-service with zero retail history.
- **COGS / Margin Risk:** Minimal (Vendor-supplied sample inventory)
- **Brand Risk:** Very Low
- **Tier Viability:** **T1:** Low | **T2:** Medium | **T3:** High | **T4:** High

---

### 18. Group / Party Offer
- **Definition:** A discount or perk applied when a client books appointments for multiple people simultaneously (e.g., Bridal groups, family packages).
- **Core Purpose:** Securing high-ticket group revenue in a single time block.
- **AI Engine Trigger Condition:** Appointment booking contains 3+ guests in a single session.
- **COGS / Margin Risk:** Medium
- **Brand Risk:** Low
- **Tier Viability:** **T1:** Low | **T2:** Medium | **T3:** High | **T4:** High

---

### 19. Loyalty Points Accumulation
- **Definition:** Granting spendable reward points for every dollar spent (e.g., Earn 1 point per $1; 100 points = $5 credit).
- **Core Purpose:** Building long-term switching costs so clients don't visit competitors.
- **AI Engine Trigger Condition:** Completed transaction at POS with registered client profile.
- **COGS / Margin Risk:** Low (Points represent a tiny percentage of overall spend)
- **Brand Risk:** Very Low
- **Tier Viability:** **T1:** Low | **T2:** High | **T3:** High | **T4:** High

---

### 20. Prepaid Service Pass
- **Definition:** Upfront bulk purchase of a series of future services at a bundled rate (e.g., Buy a pass for 5 haircuts upfront, get 20% off total price).
- **Core Purpose:** Securing upfront cash flow and locking in future visit frequency.
- **AI Engine Trigger Condition:** Repeat booking pattern for single service category detected.
- **COGS / Margin Risk:** Low
- **Brand Risk:** Low
- **Tier Viability:** **T1:** Low | **T2:** High | **T3:** High | **T4:** High

---

### 21. Gift Card Purchase Bonus
- **Definition:** Issuing an extra bonus voucher when purchasing gift cards during promotional windows (e.g., Buy a $100 Gift Card, get a free $20 bonus voucher).
- **Core Purpose:** Driving seasonal holiday cash flow and client acquisition via gift recipients.
- **AI Engine Trigger Condition:** Gift card purchase detected during seasonal/holiday campaign.
- **COGS / Margin Risk:** Low
- **Brand Risk:** Low
- **Tier Viability:** **T1:** Low | **T2:** Medium | **T3:** High | **T4:** High

---

### 22. Mystery Offer / Scratch-and-Win
- **Definition:** A gamified, randomized discount or prize revealed at checkout or via app (e.g., "Reveal your secret discount: 10%, 20%, or a Free Spa Day").
- **Core Purpose:** Gamifying the booking experience to increase click-through rates.
- **AI Engine Trigger Condition:** App engagement or online booking checkout event.
- **COGS / Margin Risk:** Low (Probabilities are mathematically weighted toward lower-cost rewards)
- **Brand Risk:** Medium (Can feel casual/cheap if overused in luxury settings)
- **Tier Viability:** **T1:** Medium | **T2:** High | **T3:** Low | **T4:** Medium

---

### 23. Upgrade / Upsell Differential Offer
- **Definition:** Offering a higher-tier version of a booked service for a reduced upgrade price (e.g., "Upgrade your Basic Facial to a HydraFacial today for just $20 more").
- **Core Purpose:** Unlocking higher margin potential right before service execution.
- **AI Engine Trigger Condition:** High-margin premium service upgrade available for booked item.
- **COGS / Margin Risk:** Minimal (Incremental cost is low compared to price difference)
- **Brand Risk:** Very Low
- **Tier Viability:** **T1:** Low | **T2:** High | **T3:** High | **T4:** High

---

### 24. Bounce-Back Voucher
- **Definition:** A time-bound voucher issued at checkout to incentivize booking the next visit before leaving.
- **Core Purpose:** Shortening the client return cycle.
- **AI Engine Trigger Condition:** Service checkout completed with no future booking scheduled.
- **COGS / Margin Risk:** Low
- **Brand Risk:** Low
- **Tier Viability:** **T1:** Low | **T2:** High | **T3:** High | **T4:** High

---

## Master Offer Matrix & AI Trigger Summary

Below is the master reference matrix mapping all offer primitives, salon tier viability, and practical AI Engine trigger conditions:

| # | Offer Mechanism | Tier 1 (Micro) | Tier 2 (Mid) | Tier 3 (Luxury) | Tier 4 (Enterprise) | AI Engine Trigger Condition |
|---|---|---|---|---|---|---|
| 1 | **Flat Cash Discount ($/₹ Off)** | High | Medium | Low | Low | Low walk-in count detected in morning/slow periods. |
| 2 | **Percentage Discount (% Off)** | High | Medium | Low | Medium | New client acquisition campaigns or seasonal events. |
| 3 | **Free Service Add-On** | High | High | High | High | Client selects a core high-margin base service. |
| 4 | **Off-Peak / Yield Pricing** | Low | Medium | High | High | Chair occupancy drops below 30% for specific time slots. |
| 5 | **Bundled Service Suites** | Medium | High | High | High | Client orders 2+ services or shows intent for a makeover. |
| 6 | **Monthly Subscriptions** | Unviable | Low | High | High | Client visit frequency reaches 2+ visits/month threshold. |
| 7 | **Re-Booking Incentives** | Low | High | High | High | Service checkout completed; trigger prior to client exit. |
| 8 | **Double-Sided Referrals** | Low | High | High | High | Post-visit rating score of 9 or 10 / positive feedback. |
| 9 | **Retail Cross-Sell (GWP)** | Low | Medium | High | High | High-ticket chemical/hair treatments (e.g., Keratin, Color). |
| 10 | **Tiered Spend Thresholds** | Low | High | High | High | Cart value reaches 75% of the next reward threshold. |
| 11 | **Last-Minute Flash Deals** | Medium | High | High | High | Cancellation detected within 2–4 hours of appointment. |
| 12 | **Birthday / VIP Milestone** | Low | High | High | High | Calendar match with client demographic record. |
| 13 | **Single-Sided Referral Voucher** | Low | High | High | High | High client satisfaction rating (NPS >= 9) after 3+ completed visits. |
| 14 | **Win-Back Customer Offer** | High | High | High | High | Customer inactive / lapse threshold exceeded (>60–90 days). |
| 15 | **First-Time Client Discount** | High | High | Medium | High | First appointment booking detected for new customer profile. |
| 16 | **Quantity / Volume Discount** | Medium | High | Medium | High | Client selects multi-session or repeat item quantity at checkout. |
| 17 | **Free Trial / Mini-Sample** | Low | Medium | High | High | First checkout post-service with zero retail history. |
| 18 | **Group / Party Offer** | Low | Medium | High | High | Appointment booking contains 3+ guests in a single session. |
| 19 | **Loyalty Points Accumulation** | Low | High | High | High | Completed transaction at POS with registered client profile. |
| 20 | **Prepaid Service Pass** | Low | High | High | High | Repeat booking pattern for single service category detected. |
| 21 | **Gift Card Purchase Bonus** | Low | Medium | High | High | Gift card purchase detected during seasonal/holiday campaign. |
| 22 | **Mystery Offer** | Medium | High | Low | Medium | App engagement or online booking checkout event. |
| 23 | **Upgrade / Upsell Offer** | Low | High | High | High | High-margin premium service upgrade available for booked item. |
| 24 | **Bounce-Back Voucher** | Low | High | High | High | Service checkout completed with no future booking scheduled. |