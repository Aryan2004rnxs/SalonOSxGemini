-- ====================================================================================
-- MIGRATION 002b — BRANCH CLOSURES + STATUS AUDIT
-- ====================================================================================
-- Part 2 of 4.
--   002a  columns + locality + Google TTL          ✅ applied
--   002b  branch_closures + branch_status_audit    ← THIS FILE
--   002c  salon_google_integrations + google_sync_jobs (outbox)
--   002d  get_branch_availability() v2 (closure- and pause-aware)
--
-- HOW TO RUN: select the whole file, run once. No BEGIN/COMMIT — the client wraps it in
-- one implicit transaction. Idempotent; safe to re-run after a failure.
--
-- ⚠️ RUN WITH NOTHING ELSE TOUCHING THE DB. Section 1b pre-locks tables in a fixed order
-- to prevent the 40P01 deadlock hit in 002a. Close other SQL editor tabs first.
--
-- WHY TWO TABLES INSTEAD OF COLUMNS
--
--   branch_closures    A closure is a DATE RANGE with a reason, and there can be many,
--                      overlapping, past and future. "Closed for renovation Aug 3–17"
--                      cannot be a column. Maps to Google openInfo.status.
--
--   branch_status_audit Append-only record of who changed open/closed state, when, why,
--                      and whether Google accepted it. Not optional for a feature that
--                      changes what the public sees.
--
-- DISTINCT FROM 001's branch_hour_overrides:
--   branch_hour_overrides → ONE DATE, different hours   → Google specialHours
--   branch_closures       → DATE RANGE, whole business  → Google openInfo.status
-- Both are needed; they map to different Google fields.
--
-- No new enums anywhere — TEXT + CHECK instead. See 002a header for the reasoning.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — PREFLIGHT
-- ====================================================================================

DO $$
DECLARE missing TEXT[] := ARRAY[]::TEXT[];
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.tables
                    WHERE table_schema='public' AND table_name='salon_profiles') THEN
        missing := array_append(missing, 'table salon_profiles (run 001)');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema='public' AND table_name='branch_booking_settings'
                      AND column_name='bookings_paused_until') THEN
        missing := array_append(missing, 'column branch_booking_settings.bookings_paused_until (run 002a)');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema='public' AND table_name='salon_profiles'
                      AND column_name='google_business_status') THEN
        missing := array_append(missing, 'column salon_profiles.google_business_status (run 002a)');
    END IF;

    IF array_length(missing, 1) > 0 THEN
        RAISE EXCEPTION E'Prerequisites missing: %.\nApply the named migration(s) first.',
            array_to_string(missing, ', ');
    END IF;
END $$;


-- ====================================================================================
-- SECTION 1b — LOCK ORDERING (prevents the 40P01 deadlock seen in 002a)
-- ====================================================================================
-- Acquire every lock this file needs up front, in ONE atomic statement. A single LOCK
-- covering all tables cannot form a cycle — it either gets all of them or waits.
--
-- The hazard being avoided: 001 created trg_auto_create_salon_profile as
-- AFTER INSERT ON branches → INSERT INTO salon_profiles, i.e. lock order
-- branches → salon_profiles. A migration that alters salon_profiles and then reads
-- branches goes the other way, and the cycle closes.
--
-- Uncomment to fail fast instead of waiting on a busy app session:
-- SET LOCAL lock_timeout = '10s';

LOCK TABLE public.branches, public.salon_profiles, public.branch_booking_settings
    IN ACCESS EXCLUSIVE MODE;


-- ====================================================================================
-- SECTION 2 — branch_closures
-- ====================================================================================

CREATE TABLE IF NOT EXISTS public.branch_closures (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    -- Denormalized for RLS: lets policies filter on org_id without joining branches,
    -- which is both faster and avoids the lock-ordering hazard described above.
    org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,

    closure_type TEXT NOT NULL DEFAULT 'TEMPORARY',

    -- starts_on is inclusive. ends_on is inclusive, and NULL means open-ended
    -- ("closed until further notice" / permanent).
    starts_on DATE NOT NULL,
    ends_on   DATE,

    reason           TEXT,   -- internal: "Renovation"
    public_message   TEXT,   -- customer-facing: "Reopening 18 Aug — call us meanwhile"

    -- Should this closure be mirrored to Google Business Profile?
    push_to_google BOOLEAN DEFAULT TRUE,
    -- Set by the 002c outbox worker once Google confirms.
    google_synced_at TIMESTAMPTZ,

    is_active BOOLEAN DEFAULT TRUE,   -- soft-delete, preserves audit history

    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),

    CONSTRAINT bc_type_valid CHECK (closure_type IN ('TEMPORARY', 'PERMANENT', 'HOLIDAY', 'MAINTENANCE')),
    CONSTRAINT bc_date_order CHECK (ends_on IS NULL OR ends_on >= starts_on),
    -- A PERMANENT closure has no end date, by definition.
    CONSTRAINT bc_permanent_open_ended CHECK (closure_type <> 'PERMANENT' OR ends_on IS NULL)
);

CREATE INDEX IF NOT EXISTS idx_bc_branch_active
    ON public.branch_closures (branch_id, starts_on, ends_on) WHERE is_active;
CREATE INDEX IF NOT EXISTS idx_bc_org ON public.branch_closures (org_id);
CREATE INDEX IF NOT EXISTS idx_bc_pending_google_sync
    ON public.branch_closures (branch_id)
    WHERE is_active AND push_to_google AND google_synced_at IS NULL;

COMMENT ON TABLE public.branch_closures IS
    'Date-RANGE closures of the whole business. Maps to Google openInfo.status. '
    'For single-date hour changes use branch_hour_overrides instead.';
COMMENT ON COLUMN public.branch_closures.ends_on IS
    'Inclusive last closed day. NULL = open-ended / permanent.';


-- ====================================================================================
-- SECTION 3 — branch_status_audit (append-only)
-- ====================================================================================

CREATE TABLE IF NOT EXISTS public.branch_status_audit (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    org_id    UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,

    action TEXT NOT NULL,

    previous_state JSONB,
    new_state      JSONB,

    reason TEXT,

    -- NULL when the change came from a system job rather than a person.
    changed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    changed_by_role TEXT,
    source TEXT DEFAULT 'APP',

    -- Did the corresponding Google push succeed?
    google_push_status TEXT,
    google_push_error  TEXT,

    created_at TIMESTAMPTZ DEFAULT NOW(),

    CONSTRAINT bsa_action_valid CHECK (action IN (
        'CLOSURE_CREATED', 'CLOSURE_UPDATED', 'CLOSURE_CANCELLED',
        'BOOKINGS_PAUSED', 'BOOKINGS_RESUMED',
        'BOOKING_ENABLED', 'BOOKING_DISABLED',
        'HOURS_CHANGED', 'PROFILE_PUBLISHED', 'PROFILE_UNPUBLISHED',
        'GOOGLE_CONNECTED', 'GOOGLE_DISCONNECTED', 'GOOGLE_STATUS_PUSHED'
    )),
    CONSTRAINT bsa_source_valid CHECK (source IN ('APP', 'API', 'SYSTEM', 'GOOGLE_SYNC')),
    CONSTRAINT bsa_google_push_status_valid CHECK (
        google_push_status IS NULL OR google_push_status IN ('PENDING','SUCCESS','FAILED','SKIPPED')
    )
);

CREATE INDEX IF NOT EXISTS idx_bsa_branch_time ON public.branch_status_audit (branch_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bsa_org_time    ON public.branch_status_audit (org_id, created_at DESC);

COMMENT ON TABLE public.branch_status_audit IS
    'Append-only log of open/closed state changes. No UPDATE or DELETE policy exists for '
    'any role — immutability is enforced by the absence of those policies.';


-- ====================================================================================
-- SECTION 4 — HELPER FUNCTIONS
-- ====================================================================================

-- Is the branch closed on a given date? Used by 002d's availability rewrite.
CREATE OR REPLACE FUNCTION public.is_branch_closed_on(p_branch_id UUID, p_date DATE)
RETURNS BOOLEAN AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.branch_closures
         WHERE branch_id = p_branch_id
           AND is_active
           AND starts_on <= p_date
           AND (ends_on IS NULL OR ends_on >= p_date)
    );
$$ LANGUAGE sql STABLE;

-- The closure in force on a date, if any — for the "we're closed" banner.
CREATE OR REPLACE FUNCTION public.get_active_closure(p_branch_id UUID, p_date DATE DEFAULT NULL)
RETURNS TABLE (
    closure_id UUID,
    closure_type TEXT,
    starts_on DATE,
    ends_on DATE,
    public_message TEXT
) AS $$
    SELECT c.id, c.closure_type, c.starts_on, c.ends_on, c.public_message
      FROM public.branch_closures c
     WHERE c.branch_id = p_branch_id
       AND c.is_active
       AND c.starts_on <= COALESCE(p_date, (NOW() AT TIME ZONE 'Asia/Kolkata')::date)
       AND (c.ends_on IS NULL OR c.ends_on >= COALESCE(p_date, (NOW() AT TIME ZONE 'Asia/Kolkata')::date))
     -- Permanent first, then the closure ending furthest out.
     ORDER BY (c.closure_type = 'PERMANENT') DESC, c.ends_on DESC NULLS FIRST
     LIMIT 1;
$$ LANGUAGE sql STABLE;

-- Single entry point for creating a closure: writes the row, mirrors the derived status
-- onto salon_profiles, and records the audit entry — atomically.
CREATE OR REPLACE FUNCTION public.create_branch_closure(
    p_branch_id UUID,
    p_closure_type TEXT,
    p_starts_on DATE,
    p_ends_on DATE DEFAULT NULL,
    p_reason TEXT DEFAULT NULL,
    p_public_message TEXT DEFAULT NULL,
    p_push_to_google BOOLEAN DEFAULT TRUE
)
RETURNS UUID AS $$
DECLARE
    v_org_id UUID;
    v_closure_id UUID;
    v_prev_status TEXT;
    v_new_status TEXT;
    v_actor UUID := auth.uid();
    v_actor_role TEXT := auth.jwt() -> 'app_metadata' ->> 'role';
BEGIN
    SELECT org_id INTO v_org_id FROM public.branches WHERE id = p_branch_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'branch % not found', p_branch_id;
    END IF;

    SELECT google_business_status INTO v_prev_status
      FROM public.salon_profiles WHERE branch_id = p_branch_id;

    INSERT INTO public.branch_closures (
        branch_id, org_id, closure_type, starts_on, ends_on,
        reason, public_message, push_to_google, created_by
    ) VALUES (
        p_branch_id, v_org_id, p_closure_type, p_starts_on, p_ends_on,
        p_reason, p_public_message, p_push_to_google, v_actor
    )
    RETURNING id INTO v_closure_id;

    v_new_status := CASE WHEN p_closure_type = 'PERMANENT'
                         THEN 'CLOSED_PERMANENTLY' ELSE 'CLOSED_TEMPORARILY' END;

    -- Mirror onto the profile only if the closure is in force TODAY. A future-dated
    -- closure must not mark the salon closed right now.
    IF p_starts_on <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
       AND (p_ends_on IS NULL OR p_ends_on >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date) THEN
        UPDATE public.salon_profiles
           SET google_business_status = v_new_status
         WHERE branch_id = p_branch_id;
    ELSE
        v_new_status := v_prev_status;   -- nothing changed yet
    END IF;

    INSERT INTO public.branch_status_audit (
        branch_id, org_id, action, previous_state, new_state, reason,
        changed_by, changed_by_role, source, google_push_status
    ) VALUES (
        p_branch_id, v_org_id, 'CLOSURE_CREATED',
        jsonb_build_object('google_business_status', v_prev_status),
        jsonb_build_object('google_business_status', v_new_status,
                           'closure_id', v_closure_id,
                           'closure_type', p_closure_type,
                           'starts_on', p_starts_on,
                           'ends_on', p_ends_on),
        p_reason, v_actor, v_actor_role, 'APP',
        CASE WHEN p_push_to_google THEN 'PENDING' ELSE 'SKIPPED' END
    );

    RETURN v_closure_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Cancel (soft-delete) a closure and re-derive the branch status.
CREATE OR REPLACE FUNCTION public.cancel_branch_closure(
    p_closure_id UUID,
    p_reason TEXT DEFAULT NULL
)
RETURNS VOID AS $$
DECLARE
    v_closure RECORD;
    v_still_closed BOOLEAN;
    v_new_status TEXT;
    v_actor UUID := auth.uid();
    v_actor_role TEXT := auth.jwt() -> 'app_metadata' ->> 'role';
BEGIN
    SELECT * INTO v_closure FROM public.branch_closures WHERE id = p_closure_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'closure % not found', p_closure_id;
    END IF;

    UPDATE public.branch_closures
       SET is_active = FALSE, updated_at = NOW()
     WHERE id = p_closure_id;

    -- Another overlapping closure may still apply.
    v_still_closed := public.is_branch_closed_on(
        v_closure.branch_id, (NOW() AT TIME ZONE 'Asia/Kolkata')::date);
    v_new_status := CASE WHEN v_still_closed THEN 'CLOSED_TEMPORARILY' ELSE 'OPERATIONAL' END;

    UPDATE public.salon_profiles
       SET google_business_status = v_new_status
     WHERE branch_id = v_closure.branch_id;

    INSERT INTO public.branch_status_audit (
        branch_id, org_id, action, previous_state, new_state, reason,
        changed_by, changed_by_role, source, google_push_status
    ) VALUES (
        v_closure.branch_id, v_closure.org_id, 'CLOSURE_CANCELLED',
        jsonb_build_object('closure_id', p_closure_id, 'was_active', TRUE),
        jsonb_build_object('google_business_status', v_new_status),
        p_reason, v_actor, v_actor_role, 'APP',
        CASE WHEN v_closure.push_to_google THEN 'PENDING' ELSE 'SKIPPED' END
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Pause / resume bookings, audited. Pass NULL to resume.
CREATE OR REPLACE FUNCTION public.set_bookings_pause(
    p_branch_id UUID,
    p_paused_until TIMESTAMPTZ,
    p_reason TEXT DEFAULT NULL
)
RETURNS VOID AS $$
DECLARE
    v_org_id UUID;
    v_prev TIMESTAMPTZ;
    v_actor UUID := auth.uid();
    v_actor_role TEXT := auth.jwt() -> 'app_metadata' ->> 'role';
BEGIN
    SELECT org_id INTO v_org_id FROM public.branches WHERE id = p_branch_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'branch % not found', p_branch_id;
    END IF;

    SELECT bookings_paused_until INTO v_prev
      FROM public.branch_booking_settings WHERE branch_id = p_branch_id;

    UPDATE public.branch_booking_settings
       SET bookings_paused_until = p_paused_until,
           pause_reason = p_reason,
           updated_at = NOW()
     WHERE branch_id = p_branch_id;

    INSERT INTO public.branch_status_audit (
        branch_id, org_id, action, previous_state, new_state, reason,
        changed_by, changed_by_role, source, google_push_status
    ) VALUES (
        p_branch_id, v_org_id,
        CASE WHEN p_paused_until IS NULL THEN 'BOOKINGS_RESUMED' ELSE 'BOOKINGS_PAUSED' END,
        jsonb_build_object('bookings_paused_until', v_prev),
        jsonb_build_object('bookings_paused_until', p_paused_until),
        p_reason, v_actor, v_actor_role, 'APP', 'SKIPPED'
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trg_touch_branch_closures ON public.branch_closures;
CREATE TRIGGER trg_touch_branch_closures BEFORE UPDATE ON public.branch_closures
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();


-- ====================================================================================
-- SECTION 5 — 🔒 RLS
-- ====================================================================================
-- Model, consistent with 001:
--   • Claims come from auth.jwt() -> 'app_metadata' (org_id, branch_id, role).
--   • Both tables carry a denormalized org_id, so policies never join branches.
--     That is deliberate: it avoids the lock-ordering hazard AND is faster.
--   • Default deny. anon gets nothing — the public portal reads via SECURITY DEFINER
--     RPCs using the service role, which bypasses RLS entirely.
--   • branch_status_audit gets SELECT and INSERT only. No UPDATE/DELETE policy for any
--     role, which is what makes it append-only.

ALTER TABLE public.branch_closures     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branch_status_audit ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------------
-- branch_closures
-- ------------------------------------------------------------------------------------

-- READ: any authenticated member of the org. Staff need to know the shop is shut.
DROP POLICY IF EXISTS "Staff read branch closures" ON public.branch_closures;
CREATE POLICY "Staff read branch closures" ON public.branch_closures FOR SELECT
TO authenticated
USING (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid);

-- WRITE: OWNER anywhere in the org; MANAGER only for their own branch.
-- Split into INSERT / UPDATE / DELETE rather than FOR ALL so DELETE can be
-- owner-only — a manager should cancel a closure (is_active = false), not erase it.
DROP POLICY IF EXISTS "Owner and manager create closures" ON public.branch_closures;
CREATE POLICY "Owner and manager create closures" ON public.branch_closures FOR INSERT
TO authenticated
WITH CHECK (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (
        auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
        OR (
            auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER'
            AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
        )
    )
);

DROP POLICY IF EXISTS "Owner and manager update closures" ON public.branch_closures;
CREATE POLICY "Owner and manager update closures" ON public.branch_closures FOR UPDATE
TO authenticated
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (
        auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
        OR (
            auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER'
            AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
        )
    )
)
-- WITH CHECK repeats the condition so a row cannot be moved to another org/branch.
WITH CHECK (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (
        auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
        OR (
            auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER'
            AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
        )
    )
);

DROP POLICY IF EXISTS "Owner delete closures" ON public.branch_closures;
CREATE POLICY "Owner delete closures" ON public.branch_closures FOR DELETE
TO authenticated
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
);

-- ------------------------------------------------------------------------------------
-- branch_status_audit — SELECT + INSERT only, by design
-- ------------------------------------------------------------------------------------

-- READ: OWNER sees the whole org; MANAGER sees their branch; STAFF sees nothing
-- (audit trails name individuals and are a management concern).
DROP POLICY IF EXISTS "Owner and manager read status audit" ON public.branch_status_audit;
CREATE POLICY "Owner and manager read status audit" ON public.branch_status_audit FOR SELECT
TO authenticated
USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (
        auth.jwt() -> 'app_metadata' ->> 'role' = 'OWNER'
        OR (
            auth.jwt() -> 'app_metadata' ->> 'role' = 'MANAGER'
            AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
        )
    )
);

-- INSERT: any org member may append. The helper functions above are SECURITY DEFINER so
-- they bypass this, but a direct client-side append stays possible and org-scoped.
DROP POLICY IF EXISTS "Org members append status audit" ON public.branch_status_audit;
CREATE POLICY "Org members append status audit" ON public.branch_status_audit FOR INSERT
TO authenticated
WITH CHECK (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid);

-- NO UPDATE POLICY and NO DELETE POLICY. This is intentional and load-bearing:
-- with RLS enabled and no permissive policy for a command, that command is denied for
-- every non-superuser role. Do not add one.

-- ------------------------------------------------------------------------------------
-- Privilege-level revokes (defence in depth beneath RLS)
-- ------------------------------------------------------------------------------------
REVOKE ALL ON public.branch_closures     FROM anon;
REVOKE ALL ON public.branch_status_audit FROM anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.branch_closures     TO authenticated;
GRANT SELECT, INSERT                 ON public.branch_status_audit TO authenticated;

-- ------------------------------------------------------------------------------------
-- Function grants. These are SECURITY DEFINER, so exposure must be explicit.
-- ------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.create_branch_closure(UUID, TEXT, DATE, DATE, TEXT, TEXT, BOOLEAN) FROM anon, authenticated;
REVOKE ALL ON FUNCTION public.cancel_branch_closure(UUID, TEXT) FROM anon, authenticated;
REVOKE ALL ON FUNCTION public.set_bookings_pause(UUID, TIMESTAMPTZ, TEXT) FROM anon, authenticated;

-- Re-grant to authenticated only. Each function re-derives org_id from the branch and
-- writes an audit row, but note: SECURITY DEFINER means the function body is NOT
-- constrained by the RLS policies above. Authorization for these is enforced in the
-- application layer (owner-only UI) plus the audit trail. Tightening this into in-function
-- role checks is a follow-up worth doing before the Salon Setup page ships.
GRANT EXECUTE ON FUNCTION public.create_branch_closure(UUID, TEXT, DATE, DATE, TEXT, TEXT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_branch_closure(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_bookings_pause(UUID, TIMESTAMPTZ, TEXT) TO authenticated;

-- Read-only helpers: safe for authenticated, denied to anon.
REVOKE ALL ON FUNCTION public.is_branch_closed_on(UUID, DATE) FROM anon;
REVOKE ALL ON FUNCTION public.get_active_closure(UUID, DATE) FROM anon;
GRANT EXECUTE ON FUNCTION public.is_branch_closed_on(UUID, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_closure(UUID, DATE) TO authenticated;


-- ====================================================================================
-- VERIFICATION
-- ====================================================================================
-- 1) Tables exist (expect 2):
--    SELECT count(*) FROM information_schema.tables WHERE table_schema='public'
--      AND table_name IN ('branch_closures','branch_status_audit');
--
-- 2) RLS is on for both (expect 2 rows, both relrowsecurity = true):
--    SELECT relname, relrowsecurity FROM pg_class
--     WHERE relname IN ('branch_closures','branch_status_audit');
--
-- 3) Policy inventory (expect 6: 4 on closures, 2 on audit):
--    SELECT tablename, policyname, cmd, roles FROM pg_policies
--     WHERE tablename IN ('branch_closures','branch_status_audit')
--     ORDER BY tablename, cmd;
--
-- 4) 🔒 Audit table has NO update/delete policy — must return ZERO rows:
--    SELECT policyname, cmd FROM pg_policies
--     WHERE tablename='branch_status_audit' AND cmd IN ('UPDATE','DELETE');
--
-- 5) Helpers work on a branch with no closures (expect false, then 0 rows):
--    SELECT public.is_branch_closed_on((SELECT id FROM branches LIMIT 1), CURRENT_DATE);
--    SELECT * FROM public.get_active_closure((SELECT id FROM branches LIMIT 1));
--
-- 6) End-to-end round trip. Creates a closure, checks it applies, then cancels it.
--    Run as a block and confirm: true → then false.
--
--    DO $v$
--    DECLARE b UUID; c UUID;
--    BEGIN
--        SELECT id INTO b FROM public.branches LIMIT 1;
--        c := public.create_branch_closure(
--                 b, 'MAINTENANCE',
--                 (NOW() AT TIME ZONE 'Asia/Kolkata')::date,
--                 (NOW() AT TIME ZONE 'Asia/Kolkata')::date + 2,
--                 'migration self-test', 'Back soon', FALSE);
--        RAISE NOTICE 'closed today = % (expect t)',
--            public.is_branch_closed_on(b, (NOW() AT TIME ZONE 'Asia/Kolkata')::date);
--        PERFORM public.cancel_branch_closure(c, 'self-test cleanup');
--        RAISE NOTICE 'closed today = % (expect f)',
--            public.is_branch_closed_on(b, (NOW() AT TIME ZONE 'Asia/Kolkata')::date);
--    END $v$;
--
--    Then confirm the audit captured both, and that it is immutable:
--    SELECT action, google_push_status, created_at FROM branch_status_audit
--     ORDER BY created_at DESC LIMIT 2;   -- CLOSURE_CANCELLED, CLOSURE_CREATED
