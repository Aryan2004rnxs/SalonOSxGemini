-- ====================================================================================
-- MIGRATION 013a — ADD appointment_status.ARRIVED  (RUN THIS FIRST, ON ITS OWN)
-- ====================================================================================
-- ⚠️  THIS FILE MUST BE EXECUTED BY ITSELF, BEFORE 013b. Do not paste both together.
--
-- WHY IT IS SPLIT
-- ---------------
-- Postgres will not let a new enum value be USED in the same transaction that ADDED it:
--
--     ERROR: unsafe use of new value "ARRIVED" of enum type appointment_status
--     HINT:  New enum values must be committed before they can be used.
--
-- Supabase's SQL editor wraps whatever you paste in a single transaction. So 013b — which
-- references 'ARRIVED' in function bodies and WHERE clauses — cannot run in the same
-- statement batch as this ALTER TYPE. Splitting the files is the only reliable way to
-- guarantee the commit boundary, and getting it wrong fails the whole migration.
--
-- HOW TO RUN
--   1. Run THIS file. Confirm the notice.
--   2. Then run 013b_arrival_and_checkin.sql.
--
-- Idempotent and safe to re-run. Requires migrations 011 and 012.
-- ====================================================================================

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_enum e
          JOIN pg_type t ON t.oid = e.enumtypid
         WHERE t.typname = 'appointment_status' AND e.enumlabel = 'ARRIVED'
    ) THEN
        -- Appended rather than positioned with BEFORE/AFTER: ordering by enum position is
        -- never relied on here, and BEFORE/AFTER forces an index rewrite on some versions.
        ALTER TYPE appointment_status ADD VALUE 'ARRIVED';
        RAISE NOTICE 'Added appointment_status.ARRIVED. Now run 013b.';
    ELSE
        RAISE NOTICE 'appointment_status.ARRIVED already present. Safe to run 013b.';
    END IF;
END $$;

-- Columns are added here too: they are plain DDL with no dependency on the new label, and
-- keeping them beside it means 013b contains only logic.

-- When staff confirmed the customer was physically present. Distinct from completed_at (when
-- the service finished) and from start_time (when it was meant to begin) — the gap between
-- those last two is the salon's real punctuality, which no existing column could answer.
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS arrived_at TIMESTAMPTZ;

COMMENT ON COLUMN public.appointments.arrived_at IS
    'When staff confirmed the customer was physically present. Set by check_in_appointment(); '
    'never inferred from the clock. See migration 013.';

-- Look-ups by the invoice a booking was checked in against (used by the completion trigger
-- in 013b, which fires on every invoice status change and must not table-scan).
CREATE INDEX IF NOT EXISTS idx_appointments_invoice_live
    ON public.appointments (invoice_id)
    WHERE invoice_id IS NOT NULL;
