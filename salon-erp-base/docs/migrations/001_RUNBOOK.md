# Migration 001 — Booking Portal v2 · Runbook

## What this migration does

| # | Change | Why |
|---|---|---|
| 1 | `organizations.slug`, `branches.slug` (globally unique) | Powers `booking.hivance.app/[slug]` |
| 2 | `salon_profiles` table | Storefront data: address, Google Business, branding, gallery |
| 3 | `branch_booking_settings` table | Capacity, slot interval, lead time, OTP toggle, abuse caps |
| 4 | `branch_operating_hours` + `branch_hour_overrides` | Real hours instead of hardcoded 10 AM–8 PM |
| 5 | `appointments`: `end_time`, `customer_id`, `invoice_id`, `reference_code`, +10 more | Overlap math, CRM link, billing link, audit |
| 6 | `get_branch_availability()` | Duration- **and** capacity-aware slots, IST-correct |
| 7 | `create_booking()` | Atomic, advisory-locked, no double-booking races |
| 8 | `get_public_salon_by_slug()`, `get_public_services()` | Narrow public reads — no customer PII |
| 9 | `booking_otp_verifications` | WhatsApp OTP phone verification |
| 10 | **Drops the 5 dangerous anon RLS policies** | 🔒 Fixes the cross-tenant PII leak |
| 11 | Rewrites `notify_new_appointment()` | Branch-scoped, correct `action_data` |

---

## ⚠️ Before you run

### 1. This migration is a breaking change for the current `/book/:branchId` page

Dropping `"Allow public insert to appointments"` and `"Allow public read appointments for availability"` will make the existing public booking page **stop working immediately**. That page is being replaced, so this is intended — but sequence it deliberately:

**Recommended order:**
1. Run this migration
2. Immediately deploy `hub.hivance.app` with the booking routes removed (Phase 9)
3. Point `hub.hivance.app/booking` → `booking.hivance.app` via a redirect

If you need the old page alive while you build the new one, comment out **Section 10a** for now and run it as `001b` at cutover. Note that leaves the PII leak open in the meantime.

### 2. Take a backup

```bash
# Supabase Dashboard → Database → Backups → "Create backup"
# or
pg_dump "$DATABASE_URL" -Fc -f pre_001_$(date +%Y%m%d).dump
```

### 3. Check for phone-format violations

The migration adds `CHECK (customer_phone ~ '^[0-9]{10,15}$')`. It self-skips if existing rows violate it, but check first:

```sql
SELECT id, customer_phone FROM appointments
 WHERE customer_phone !~ '^[0-9]{10,15}$';
```

Clean any hits (`UPDATE appointments SET customer_phone = regexp_replace(customer_phone,'\D','','g')`), then add the constraint manually.

---

## Running it — ONE execution

The file is self-contained and has **no explicit `BEGIN`/`COMMIT`**. Select the whole file
and run it once. Both the Supabase SQL Editor and `psql` already wrap a batch in one
implicit transaction, so it's all-or-nothing without needing explicit markers.

```bash
# CLI
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 001_booking_portal.sql
```

Every statement is idempotent, so re-running after a failure is safe.

### Optional: the `PENDING_VERIFICATION` enum value

Nothing in this migration needs it — `notify_new_appointment()` compares
`NEW.status::text`, so it works whether or not the value exists. Add it before you enable
OTP-pending bookings in the portal, and **run it alone** (Postgres won't let a new enum
value be used in the transaction that adds it):

```sql
ALTER TYPE appointment_status ADD VALUE IF NOT EXISTS 'PENDING_VERIFICATION';
```

---

## Troubleshooting

### The batch reports success but nothing was created

Almost always an **unbalanced transaction**: a `BEGIN;` was included in the selection
without its matching `COMMIT;`, so the editor discarded the open transaction. Earlier
versions of this file had `BEGIN;` at a section boundary, which made this easy to hit;
the current version has no explicit markers. Select the whole file.

Confirm actual state with the query in "Verification" below rather than trusting the
success banner.

### `ERROR: type "booking_source" already exists`

Harmless — the `DO` blocks now catch this and emit a notice instead.

### `ERROR: 42704: type "..." does not exist`

Section 0 didn't commit. Re-run the whole file.

### A later statement failed

The batch is one transaction, so everything rolled back — you'll see no new tables.
Scroll to the **first** error in the output, not the last. Fix, then re-run the whole file.

---

## Verification — run all six

```sql
-- 1) Every org and branch has a slug
SELECT count(*) AS orgs_missing     FROM organizations WHERE slug IS NULL;  -- expect 0
SELECT count(*) AS branches_missing FROM branches      WHERE slug IS NULL;  -- expect 0
SELECT slug, name FROM branches ORDER BY slug;

-- 2) Every branch got a profile, settings, and 7 days of hours
SELECT count(*) AS no_profile  FROM branches b
  LEFT JOIN salon_profiles sp ON sp.branch_id = b.id WHERE sp.branch_id IS NULL;          -- 0
SELECT count(*) AS no_settings FROM branches b
  LEFT JOIN branch_booking_settings s ON s.branch_id = b.id WHERE s.branch_id IS NULL;    -- 0
SELECT branch_id, count(*) FROM branch_operating_hours GROUP BY 1;                        -- 7 each

-- 3) 🔒 THE SECURITY CHECK — must return ZERO rows
SELECT tablename, policyname, qual FROM pg_policies
 WHERE schemaname = 'public'
   AND tablename IN ('appointments','organizations','branches','catalog_items')
   AND (qual = 'true' OR with_check = 'true');

-- 4) Appointments backfilled
SELECT count(*) AS missing_end_time FROM appointments WHERE end_time IS NULL;       -- 0
SELECT count(*) AS missing_ref      FROM appointments WHERE reference_code IS NULL; -- 0

-- 5) Availability engine returns sane slots
SELECT * FROM get_branch_availability(
    (SELECT id FROM branches LIMIT 1),
    ((NOW() AT TIME ZONE 'Asia/Kolkata')::date + 1),
    60
) LIMIT 10;
-- Expect 30-min-spaced slots from 10:00, each with capacity = 2.
-- A Monday should return 0 rows (seeded as the weekly off).

-- 6) 🔒 Confirm anon is locked out — from a terminal, NOT the SQL editor
--    (the SQL editor runs as postgres and bypasses RLS)
```

```bash
curl -s "https://<project>.supabase.co/rest/v1/appointments?select=*&limit=5" \
     -H "apikey: <YOUR_ANON_KEY>"
# BEFORE: a JSON array of real customer names and phone numbers
# AFTER:  [] or a permission error
```

That last check is the one that proves the leak is closed. Run it before and after so you can see the difference.

---

## Rollback

```sql
BEGIN;

-- Restore the old anon policies (⚠️ reopens the PII leak — only to unblock the old page)
CREATE POLICY "Allow public insert to appointments"
  ON public.appointments FOR INSERT WITH CHECK (true);
CREATE POLICY "Allow public read appointments for availability"
  ON public.appointments FOR SELECT USING (true);
CREATE POLICY "Allow public read for organizations"
  ON public.organizations FOR SELECT USING (true);
CREATE POLICY "Allow public read for active branches"
  ON public.branches FOR SELECT USING (is_active IS NOT FALSE);
CREATE POLICY "Allow public read for active catalog items"
  ON public.catalog_items FOR SELECT USING (is_active = true AND type = 'SERVICE');

-- Drop new objects
DROP FUNCTION IF EXISTS public.create_booking(UUID,DATE,TIME,TEXT,TEXT,JSONB,TEXT,booking_source,BOOLEAN);
DROP FUNCTION IF EXISTS public.get_branch_availability(UUID,DATE,INTEGER);
DROP FUNCTION IF EXISTS public.get_public_salon_by_slug(TEXT);
DROP FUNCTION IF EXISTS public.get_public_services(UUID);

DROP TRIGGER IF EXISTS trg_appointments_before_write   ON public.appointments;
DROP TRIGGER IF EXISTS trg_auto_assign_org_slug        ON public.organizations;
DROP TRIGGER IF EXISTS trg_auto_assign_branch_slug     ON public.branches;
DROP TRIGGER IF EXISTS trg_auto_create_salon_profile   ON public.branches;
DROP TRIGGER IF EXISTS trg_auto_create_booking_settings ON public.branches;
DROP TRIGGER IF EXISTS trg_auto_seed_operating_hours   ON public.branches;

DROP TABLE IF EXISTS public.booking_otp_verifications;
DROP TABLE IF EXISTS public.branch_hour_overrides;
DROP TABLE IF EXISTS public.branch_operating_hours;
DROP TABLE IF EXISTS public.branch_booking_settings;
DROP TABLE IF EXISTS public.salon_profiles;
DROP TABLE IF EXISTS public.reserved_slugs;

COMMIT;
```

Added `appointments` / `organizations` / `branches` **columns are left in place** — they're additive and harmless. Enum values cannot be removed in Postgres; `PENDING_VERIFICATION` stays.

---

## Defaults you may want to change

Set per branch in `branch_booking_settings`:

| Setting | Default | Change if |
|---|---|---|
| `max_concurrent_bookings` | `2` | Set to the number of chairs/stylists on the floor. **Most important knob.** |
| `slot_interval_minutes` | `30` | `15` for quick barber shops, `60` for spas |
| `min_advance_minutes` | `60` | `0` for walk-in-friendly, `1440` for a full day's notice |
| `max_advance_days` | `14` | `30`+ for bridal/premium |
| `buffer_minutes` | `0` | `10–15` if chairs need cleanup between clients |
| `require_otp` | `TRUE` | `FALSE` to reduce friction (costs 1 WhatsApp credit per verify) |

Weekly off defaults to **Monday** (`day_of_week = 1`). To change to Tuesday:

```sql
UPDATE branch_operating_hours SET is_closed = FALSE WHERE branch_id = '<id>' AND day_of_week = 1;
UPDATE branch_operating_hours SET is_closed = TRUE  WHERE branch_id = '<id>' AND day_of_week = 2;
```

All of this becomes editable in the Phase 2 Salon Setup UI — these SQL snippets are just for before that ships.

---

## Timezone note

Every date/time decision in the new functions converts to `Asia/Kolkata` explicitly:

```sql
v_now_ist   := (NOW() AT TIME ZONE 'Asia/Kolkata');
v_today_ist := v_now_ist::date;
```

This is deliberate. Supabase servers run UTC, so bare `CURRENT_DATE` is one day behind between 00:00 and 05:30 IST — the same class of bug the old React page had with `toISOString().split('T')[0]`. The Next.js layer must follow the same rule: never send a date derived from `toISOString()`; format from local parts or use a TZ-aware library pinned to `Asia/Kolkata`.
