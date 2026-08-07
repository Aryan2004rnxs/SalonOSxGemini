-- Branch attribution — which branch of an org may contact a given customer.
--
-- Reference: docs/architecture/DECISIONS.md D-050,
--            docs/architecture/08-opportunity-finder.md §5 (S2 eligibility)
--
-- WHY THIS EXISTS
-- ---------------
-- `customers` is unique on `(org_id, phone_number)`: the customer belongs to the
-- ORG, not to a branch. Without a filter, a two-branch org running a weekly scan
-- targets every org customer from every branch — so a customer who has gone to
-- Kothrud for a year gets a "we miss you" from Baner, and gets it twice.
--
-- WHY NOT `customers.branch_id`
-- -----------------------------
-- The column exists (`salonos_schema.sql:307-308`) and is the obvious candidate.
-- It is the wrong one, for three independent reasons:
--
--   1. It is a FIRST-SEEN-AT STAMP, not current membership. It is written only in
--      the INSERT arm of `upsert_walkin_customer` (`018:156-166`) and appears in
--      NO `ON CONFLICT DO UPDATE SET` arm in any writer; a repo-wide search for
--      an `UPDATE customers ... branch_id` returns nothing. So it records where
--      someone was first billed, years ago, and never moves.
--   2. It is NULLABLE WITH NO DEFAULT — added by `ALTER TABLE`, so every row that
--      predates that migration is NULL. `WHERE branch_id = $1` silently drops all
--      of them, and silent under-targeting is indistinguishable from a quiet week.
--   3. It misattributes precisely the cross-branch case `03-churned.md` already
--      documents as a thing not to get wrong.
--
-- `invoices.branch_id` is `NOT NULL` (`salonos_schema.sql:103`) and records where
-- the customer was actually served. Derive from the transaction, never from a
-- cache — the same rule as D-028 (recency from `invoices`, not
-- `customers.last_visit_date`).
--
-- SINGLE-VALUED BY CONSTRUCTION
-- -----------------------------
-- Attribution resolves to exactly ONE branch per customer: the branch of their
-- most recent COMPLETED invoice. That is deliberate. "Any branch they have ever
-- visited" would let two branches claim the same person and each send in the same
-- week — the actual real-world complaint. Most-recent also tracks a customer who
-- switches branches, which "branch with the most visits" does not.
--
-- Ties (same day, two branches) break on invoice count, then on branch_id, so the
-- result is deterministic across runs. A re-run must select the same people.
--
-- THIS IS AN AUDIENCE FILTER, NOT A SECURITY BOUNDARY
-- ---------------------------------------------------
-- The `customers` RLS policy is ORG-scoped, not branch-scoped
-- (`salonos_rls.sql:351-355`: `org_id = auth.jwt()->'app_metadata'->>'org_id'`
-- AND role IN ('OWNER','MANAGER')). Every OWNER can already read every customer
-- in their org, by design. So this filter removes no leak and creates no
-- tenancy boundary — it decides who it is APPROPRIATE to message. Do not cite it
-- as a tenant isolation control; that is `org_id` and RLS, and it is unchanged.
--
-- Params: $1 = org_id
-- Returns one row per customer that has at least one COMPLETED invoice.
-- Customers with none are absent — the caller records `NO_BRANCH_ATTRIBUTION`
-- rather than defaulting them to the scanning branch, because defaulting would
-- silently hand every never-billed customer to whichever branch scanned first.

WITH completed AS (
    SELECT
        i.customer_id,
        i.branch_id,
        i.created_at
      FROM public.invoices i
     WHERE i.org_id = $1
       AND i.status = 'COMPLETED'          -- every revenue/visit query filters this
       AND i.customer_id IS NOT NULL       -- FK is ON DELETE SET NULL
),
per_branch AS (
    SELECT
        customer_id,
        branch_id,
        count(*)        AS visits_at_branch,
        max(created_at) AS last_seen_at_branch
      FROM completed
     GROUP BY customer_id, branch_id
),
ranked AS (
    SELECT
        customer_id,
        branch_id,
        visits_at_branch,
        last_seen_at_branch,
        row_number() OVER (
            PARTITION BY customer_id
            ORDER BY last_seen_at_branch DESC,   -- most recent branch wins
                     visits_at_branch   DESC,    -- tie: where they go more often
                     branch_id                   -- tie: deterministic, not arbitrary
        ) AS rn
      FROM per_branch
)
SELECT
    customer_id,
    branch_id                          AS attributed_branch_id,
    visits_at_branch,
    last_seen_at_branch
  FROM ranked
 WHERE rn = 1;
