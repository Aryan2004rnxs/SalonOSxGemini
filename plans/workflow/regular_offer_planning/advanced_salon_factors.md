# Veteran Architect's Guide: Advanced Salon Factors for Offer Selection Algorithms

## Overview

When building an automated offer selection engine for salons, static rules (such as simple tier or data availability) are only the baseline. To build an engine that **protects margins while maximizing chair yield**, the algorithm must evaluate **pre-calculated operational ratios** derived from real-time transactional POS data.

This document details the 7 advanced operational, financial, and behavioral salon factors required to build a high-precision offer decision engine.

---

## Advanced Salon Factors & Decision Logic

### 1. Revenue Model Profile: High-Volume / Low-Ticket vs. Low-Volume / High-Ticket

#### Industry Insight
- **High-Volume Salons** (Express cuts, blowouts, quick grooming) depend heavily on **chair throughput (turnaround speed)**. Long multi-service bundles or extensive product consultations destroy revenue by creating queues and blocking chairs.
- **Low-Volume / High-Ticket Salons** (Color specialists, luxury hair spas, bridal) depend on **Average Order Value (AOV)** per client. Flat cash discounts destroy luxury perception and erode their high fixed-time margins.

#### Pre-calculated Metric
$$\text{Revenue Velocity} = \frac{\text{Average Order Value (AOV)}}{\text{Average Chair Dwell Time (Minutes)}}$$

#### Offer Engine Gating Rules
- **Low Revenue Velocity ($\text{Revenue Velocity} < \text{Threshold}$)**:
  - Block time-consuming add-ons.
  - Enable fast **Flat Cash** or **Off-Peak Yield** offers to drive footfall volume.
- **High Revenue Velocity ($\text{Revenue Velocity} \ge \text{Threshold}$)**:
  - Block raw cash/percentage discounts.
  - Enable **Tiered Spend Thresholds**, **Retail GWP**, and **Premium Upgrade/Upsell** offers.

---

### 2. Chair & Stylist Utilization Rate (Capacity Pressure)

#### Industry Insight
Discounting when chair occupancy is high ($>85\%$) is "giving money away" to customers who would have paid full price anyway. Discounting when occupancy is low ($<40\%$) is necessary to cover fixed overhead (rent, baseline staff salaries).

#### Pre-calculated Metric
$$\text{Real-time Capacity Utilization \%} = \frac{\text{Total Booked Stylist Hours}}{\text{Total Scheduled Stylist Hours}} \times 100$$

#### Offer Engine Gating Rules
- **Utilization $> 80\%$**:
  - **Strict Zero-Discount Mode**.
  - Enable only **Spend Threshold Upsells** or **Advance Booking Incentives** for future quiet periods.
- **Utilization $< 45\%$**:
  - Trigger **Off-Peak Yield Pricing**, **Last-Minute Flash Sales**, and **Free Labor Service Add-ons**.

---

### 3. Service Category COGS vs. Labor Profit Topography

#### Industry Insight
Not all salon services have the same cost structure:
- **Labor-Heavy Services** (Haircuts, Styling, Massages): Near **0% product COGS** (~90% gross margin).
- **Chemical/Product-Heavy Services** (Hair Color, Keratin, Smoothening, Premium Facials): High product COGS (**30%–50% product cost**).

Giving a 20% discount on a chemical treatment eats up to 60%+ of net service profit.

#### Pre-calculated Metric
$$\text{Category Margin Index} = \frac{\text{Service Price} - \text{Product COGS}}{\text{Service Price}}$$

#### Offer Engine Gating Rules
- **Low Margin Index ($\text{Margin Index} < 60\%$)**:
  - **Strictly prohibit % or Cash discounts**.
  - Only allow **Gift-With-Purchase (GWP)** using vendor-funded samples or **Free Add-on Labor** (e.g., free scalp massage with a color treatment).
- **High Margin Index ($\text{Margin Index} \ge 85\%$)**:
  - Safe for **Service Bundles**, **Add-ons**, or **First-Time Trial Discounts**.

---

### 4. Stylist Commission & Staff Friction Alignment

#### Industry Insight
If a salon pays stylists a percentage commission on gross bill value (e.g., 30% of bill amount), discounting the bill directly reduces the stylist’s payout! This leads to **stylist resentment, bad service delivery, or staff bypass**.

#### Pre-calculated Metric
$$\text{Staff Pay Protection Factor} = \text{Commission Model Type } (\text{FLAT\_SALARY} \mid \text{TIERED\_COMMISSION} \mid \text{GROSS\_PERCENTAGE})$$

#### Offer Engine Gating Rules
- If **GROSS_PERCENTAGE**:
  - System automatically favors **Free Service Add-ons (paid at full commission baseline)** or **Retail GWPs** rather than reducing service price tickets.

---

### 5. Client Natural Return Cycle & Churn Risk Profile

#### Industry Insight
Haircuts have a natural 30–45 day cycle; color services have a 45–60 day cycle. Offering a discount to a client who returns every 3 weeks naturally is wasteful margin erosion.

#### Pre-calculated Metric
$$\text{Client Recency Index} = \frac{\text{Days Since Last Visit}}{\text{Client Baseline Average Return Interval (Days)}}$$

#### Offer Engine Gating Rules
- **Recency Index $< 1.0$ (On-schedule return)**:
  - **No discount needed**. Trigger **Loyalty Point Accumulation** or **Re-Booking Voucher for Next Month**.
- **Recency Index $> 1.8$ (Lapsed / At Risk)**:
  - Trigger high-value **Win-Back / Lapsed Customer Offers**.

---

### 6. Seasonality & Day-of-Week Load Volatility

#### Industry Insight
Salons experience extreme weekly load swings (e.g., Friday–Sunday accounts for 65%+ of weekly revenue, while Tuesday–Wednesday are quiet). Festival/holiday months (Diwali, Christmas, Wedding Season) experience 100% organic demand.

#### Pre-calculated Metric
$$\text{Day-of-Week Demand Variance} = \frac{\text{Historical Revenue (Target Day)}}{\text{Average Daily Revenue}}$$

#### Offer Engine Gating Rules
- **High Demand Index ($> 1.3$)**:
  - Turn off all walk-in/cash discounts.
  - Enable **Prepaid Service Passes** and **Gift Card Bonuses**.
- **Low Demand Index ($< 0.7$)**:
  - Enable **Time-Restricted Off-Peak Discounts** (valid strictly Mon–Thu morning).

---

### 7. Customer Acquisition Cost (CAC) vs. Lifetime Value (LTV) Ratio

#### Industry Insight
Salons in high-traffic malls/shopping streets have high organic footfall (Low CAC), while destination luxury salons rely heavily on paid Instagram/Google ads (High CAC).

#### Pre-calculated Metric
$$\text{LTV : CAC Ratio} = \frac{\text{Average Client 12-Month Spend}}{\text{Estimated Acquisition Cost}}$$

#### Offer Engine Gating Rules
- **High CAC Salons**:
  - High ROI on **First-Time Client Discounts** and **Double-Sided Referral Deals** (worth sacrificing short-term margin for high LTV capture).
- **Low CAC / High Footfall Salons**:
  - Restrict acquisition discounts; focus on **Bounce-Back Vouchers** and **Spend Threshold Upsells**.

---

## Summary Reference Table

| # | Advanced Salon Factor | Pre-Calculated Metric | What It Protects / Controls |
|---|---|---|---|
| 1 | **Revenue Velocity** | $\text{AOV} / \text{Chair Dwell Time}$ | Protects chair throughput & prevents slow service bottlenecks. |
| 2 | **Capacity Utilization** | $\text{Booked Hours} / \text{Available Hours}$ | Prevents discounting during organic peak demand hours. |
| 3 | **Category Margin Index** | $(\text{Price} - \text{COGS}) / \text{Price}$ | Prevents net profit erosion on high-product-cost chemical services. |
| 4 | **Staff Commission Model** | Commission Pay Structure | Prevents staff friction when discount reduces stylist earnings. |
| 5 | **Client Recency Index** | $\text{Days Since Visit} / \text{Baseline Interval}$ | Prevents discounting to clients who would return anyway. |
| 6 | **Demand Volatility** | $\text{Day Revenue} / \text{Avg Daily Revenue}$ | Restricts promotions exclusively to mid-week slump days. |
| 7 | **LTV : CAC Ratio** | $\text{12-Month LTV} / \text{Acquisition Cost}$ | Validates whether high acquisition discounts make economic sense. |
