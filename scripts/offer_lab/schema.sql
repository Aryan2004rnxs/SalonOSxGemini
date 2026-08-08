-- scripts/offer_lab/schema.sql
--
-- Why this file exists: SELECTION_VALIDATION.md §4 requires "real SQL for
-- L0-L5, so the code promotes into app/offers/ as a move rather than a
-- rewrite." That only holds if pipeline.py queries tables shaped like the
-- real `public` schema it will eventually run against. This is a MINIMAL
-- mirror -- only the columns L0-L5 (docs/architecture/opportunities/
-- 05-regular-due.md) actually read: customer identity, visit history,
-- per-line service detail, and enough branch/org shape to scope a run.
--
-- Two schemas, by design:
--   public      -- what pipeline.py (the artefact under test) may read.
--                  Shaped like the real production tables it mirrors.
--   offer_lab   -- ground truth and run bookkeeping. gen.py and simulate.py
--                  write here; pipeline.py must never read this schema.
--                  This is enforced twice: at the DB level (no GRANT is
--                  needed for enforcement since it's the same superuser
--                  role locally, so the real enforcement is the Python
--                  import-ban test in tests/test_no_leak.py) and by keeping
--                  the latent columns physically out of `public` so a
--                  pipeline bug can't "accidentally" SELECT a ground-truth
--                  column that happens to sit on the same row.
--
-- Applied twice on a fresh container is harmless (IF NOT EXISTS throughout);
-- this is a disposable local Postgres, not a migration, so there is no
-- append-only constraint here.

CREATE EXTENSION IF NOT EXISTS pgcrypto;  -- gen_random_uuid()

CREATE SCHEMA IF NOT EXISTS offer_lab;

-- ===========================================================================
-- public mirror -- what pipeline.py and baselines.py may read
-- ===========================================================================

CREATE TABLE IF NOT EXISTS organizations (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  is_active  BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS branches (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                 UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  is_active              BOOLEAN NOT NULL DEFAULT TRUE,
  enable_whatsapp        BOOLEAN NOT NULL DEFAULT TRUE,
  timezone               TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  message_wallet_balance INTEGER NOT NULL DEFAULT 300,
  -- Real columns (salon_profiles.salon_type / ai.salon_rulebook.pricing_tier
  -- in production). Present here because L2's shrinkage cascade borrows
  -- from the "segment" level, defined as (pricing_tier, salon_type) --
  -- see docs/architecture/opportunities/05-regular-due.md §4 L2.
  salon_type             TEXT NOT NULL CHECK (salon_type IN ('MENS', 'WOMENS', 'UNISEX')),
  pricing_tier           TEXT NOT NULL CHECK (pricing_tier IN ('BUDGET', 'MID', 'LUXURY')),
  max_concurrent_bookings INTEGER NOT NULL DEFAULT 2
);

CREATE TABLE IF NOT EXISTS customers (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  branch_id         UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  phone_number      TEXT NOT NULL,
  full_name         TEXT,
  accepts_marketing BOOLEAN NOT NULL DEFAULT TRUE,
  birth_month       SMALLINT,
  birth_day         SMALLINT,
  birth_year        SMALLINT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_customers_branch ON customers (branch_id);

CREATE TABLE IF NOT EXISTS catalog_items (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id       UUID REFERENCES branches(id) ON DELETE CASCADE,  -- NULL = org-wide
  type            TEXT NOT NULL CHECK (type IN ('SERVICE', 'PRODUCT')),
  category        TEXT NOT NULL CHECK (category IN ('HAIR', 'COLOUR', 'SKIN', 'NAILS', 'GROOMING')),
  default_price   NUMERIC(10, 2) NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 30,
  cost_price      NUMERIC(10, 2),  -- almost always NULL in production (§3.2); kept for the margin-index tests
  is_active       BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS invoices (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  branch_id        UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  customer_id      UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  status           TEXT NOT NULL CHECK (status IN ('COMPLETED', 'CANCELLED', 'REFUNDED', 'DRAFT')),
  subtotal_amount  NUMERIC(12, 2) NOT NULL,
  discount_amount  NUMERIC(12, 2) NOT NULL DEFAULT 0,
  total_amount     NUMERIC(12, 2) NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices (customer_id, created_at);
CREATE INDEX IF NOT EXISTS idx_invoices_branch ON invoices (branch_id, created_at);

CREATE TABLE IF NOT EXISTS invoice_line_items (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id            UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  catalog_item_id       UUID REFERENCES catalog_items(id) ON DELETE SET NULL,
  item_name             TEXT NOT NULL,
  unit_price            NUMERIC(10, 2) NOT NULL,
  line_discount_amount  NUMERIC(10, 2) NOT NULL DEFAULT 0,
  commission_earned     NUMERIC(10, 2) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ili_invoice ON invoice_line_items (invoice_id);
CREATE INDEX IF NOT EXISTS idx_ili_catalog_item ON invoice_line_items (catalog_item_id);

-- ===========================================================================
-- offer_lab schema -- ground truth. pipeline.py MUST NEVER read this schema.
-- ===========================================================================

-- One row per generated dataset (one archetype x one volume rung x one seed).
CREATE TABLE IF NOT EXISTS offer_lab.dataset_manifest (
  dataset_id   TEXT PRIMARY KEY,           -- '<archetype>_<rung>_seed<seed>'
  archetype    TEXT NOT NULL,
  rung         TEXT NOT NULL,              -- 'V0'..'V6'
  seed         INTEGER NOT NULL,
  branch_id    UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Per-customer latent truth. Never joined by pipeline.py or baselines.py --
-- only gen.py (writer) and score.py (reader, for grading). §3.2: regularity
-- and attachment are customer-level axes, not per-service -- WOMENS_PREMIUM's
-- multi-clock cadences live in customer_service_latent below instead.
CREATE TABLE IF NOT EXISTS offer_lab.customer_latent (
  customer_id      UUID PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
  dataset_id       TEXT NOT NULL REFERENCES offer_lab.dataset_manifest(dataset_id) ON DELETE CASCADE,
  regularity       NUMERIC(5, 3) NOT NULL,  -- CV of own gaps, [0.08, 0.90]
  -- Formal per-period churn hazard [0,1] per §3.2's type signature. NOT the
  -- colloquial "how attached" (the doc's own prose example uses "attached"
  -- to mean the opposite of hazard) -- named for the number, not the word,
  -- to avoid propagating that ambiguity into code that reads this column.
  churn_hazard     NUMERIC(5, 3) NOT NULL,
  response_class   TEXT NOT NULL CHECK (response_class IN
                     ('ALWAYS_COMES', 'OFFER_MOVED', 'OFFER_ONLY', 'NEVER_RESPONDS', 'ANNOYED'))
);

-- Per (customer, service-category) ground-truth cadence. One row per track a
-- customer actually has -- most archetypes give one row per customer;
-- WOMENS_PREMIUM gives up to three (cut/colour/facial), which is the whole
-- point of per-service scoping (05-regular-due.md §3).
CREATE TABLE IF NOT EXISTS offer_lab.customer_service_latent (
  customer_id      UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  category         TEXT NOT NULL,
  true_cycle_days  NUMERIC(6, 2) NOT NULL,
  true_cv          NUMERIC(5, 3) NOT NULL,
  PRIMARY KEY (customer_id, category)
);

-- Feedback from simulate.py's closed-loop driver, keyed to what was sent.
CREATE TABLE IF NOT EXISTS offer_lab.sim_sends (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dataset_id    TEXT NOT NULL REFERENCES offer_lab.dataset_manifest(dataset_id) ON DELETE CASCADE,
  customer_id   UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  period_index  INTEGER NOT NULL,          -- 0-based period counter, not a calendar date
  was_holdback  BOOLEAN NOT NULL DEFAULT FALSE,
  redeemed      BOOLEAN NOT NULL DEFAULT FALSE,
  opted_out     BOOLEAN NOT NULL DEFAULT FALSE,
  sent_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sim_sends_customer ON offer_lab.sim_sends (customer_id, period_index);
