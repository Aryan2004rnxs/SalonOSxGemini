-- ====================================================================================
-- MIGRATION 041 — ATTENDANCE MODULE SCHEMA & RLS POLICIES
-- ====================================================================================
-- Evolve public.attendance_days into public.attendance, add attendance_settings,
-- attendance_sessions, holidays, leave_types, leave_requests, attendance_audit_log.
-- ====================================================================================

-- 1. EVOLVE ATTENDANCE_DAYS TO ATTENDANCE
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public' AND tablename = 'attendance_days') THEN
        ALTER TABLE public.attendance_days RENAME TO attendance;
        ALTER TABLE public.attendance RENAME COLUMN work_date TO attendance_date;
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.attendance (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                 UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id              UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    user_id                UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    attendance_date        DATE NOT NULL,
    status                 TEXT NOT NULL CHECK (status IN ('present','absent','half_day','on_leave','holiday','week_off','pending')),
    is_late                BOOLEAN NOT NULL DEFAULT false,
    late_by_minutes        INT NOT NULL DEFAULT 0,
    first_in_time          TIMESTAMPTZ,
    last_out_time          TIMESTAMPTZ,
    total_worked_minutes   INT NOT NULL DEFAULT 0,
    total_sessions         INT NOT NULL DEFAULT 0,
    settings_id            UUID,
    is_manually_corrected  BOOLEAN NOT NULL DEFAULT false,
    notes                  TEXT,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT attendance_user_date_unique UNIQUE (user_id, attendance_date)
);

-- Ensure missing columns exist if table was renamed from attendance_days
ALTER TABLE public.attendance ADD COLUMN IF NOT EXISTS is_late BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.attendance ADD COLUMN IF NOT EXISTS late_by_minutes INT NOT NULL DEFAULT 0;
ALTER TABLE public.attendance ADD COLUMN IF NOT EXISTS first_in_time TIMESTAMPTZ;
ALTER TABLE public.attendance ADD COLUMN IF NOT EXISTS last_out_time TIMESTAMPTZ;
ALTER TABLE public.attendance ADD COLUMN IF NOT EXISTS total_worked_minutes INT NOT NULL DEFAULT 0;
ALTER TABLE public.attendance ADD COLUMN IF NOT EXISTS total_sessions INT NOT NULL DEFAULT 0;
ALTER TABLE public.attendance ADD COLUMN IF NOT EXISTS settings_id UUID;
ALTER TABLE public.attendance ADD COLUMN IF NOT EXISTS is_manually_corrected BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.attendance ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE public.attendance ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE public.attendance ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Drop old check constraint if it existed on attendance_days and add updated check
ALTER TABLE public.attendance DROP CONSTRAINT IF EXISTS attendance_days_status;
ALTER TABLE public.attendance DROP CONSTRAINT IF EXISTS attendance_status_check;
ALTER TABLE public.attendance ADD CONSTRAINT attendance_status_check CHECK (status IN ('present','absent','half_day','on_leave','holiday','week_off','pending'));

-- 2. ATTENDANCE_SETTINGS
CREATE TABLE IF NOT EXISTS public.attendance_settings (
    id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                        UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id                     UUID REFERENCES public.branches(id) ON DELETE CASCADE, -- NULL = branch default
    user_id                       UUID REFERENCES public.users(id) ON DELETE CASCADE, -- NULL = default; set = per-staff override
    shift_name                    TEXT NOT NULL DEFAULT 'Default Shift',
    shift_start                   TIME NOT NULL DEFAULT '10:00',
    shift_end                     TIME,
    grace_period_minutes          INT NOT NULL DEFAULT 15,
    half_day_threshold_minutes    INT DEFAULT 240, -- worked minutes below this => half_day
    auto_absent_cutoff            TIME DEFAULT '14:00',
    attendance_mode               TEXT NOT NULL DEFAULT 'session' CHECK (attendance_mode IN ('single','session')),
    self_checkin_enabled          BOOLEAN NOT NULL DEFAULT false,
    require_photo_on_checkin      BOOLEAN NOT NULL DEFAULT false,
    require_geofence              BOOLEAN NOT NULL DEFAULT false,
    geofence_lat                  DOUBLE PRECISION,
    geofence_lng                  DOUBLE PRECISION,
    geofence_radius_meters        INT DEFAULT 100,
    week_off_days                 INT[] NOT NULL DEFAULT '{0}', -- 0=Sunday
    is_active                     BOOLEAN NOT NULL DEFAULT true,
    effective_from                DATE NOT NULL DEFAULT CURRENT_DATE,
    created_by                    UUID REFERENCES public.users(id),
    created_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Foreign key for settings_id on attendance
ALTER TABLE public.attendance DROP CONSTRAINT IF EXISTS fk_attendance_settings;
ALTER TABLE public.attendance ADD CONSTRAINT fk_attendance_settings FOREIGN KEY (settings_id) REFERENCES public.attendance_settings(id) ON DELETE SET NULL;

-- 3. ATTENDANCE_SESSIONS
CREATE TABLE IF NOT EXISTS public.attendance_sessions (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id           UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id        UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    user_id          UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    attendance_date  DATE NOT NULL,
    session_seq      INT NOT NULL,
    in_time          TIMESTAMPTZ NOT NULL DEFAULT now(),
    out_time         TIMESTAMPTZ,
    in_method        TEXT NOT NULL CHECK (in_method IN ('self','manual','kiosk')),
    out_method       TEXT CHECK (out_method IN ('self','manual','kiosk')),
    in_marked_by     UUID NOT NULL REFERENCES public.users(id),
    out_marked_by    UUID REFERENCES public.users(id),
    in_photo_url     TEXT,
    out_photo_url    TEXT,
    in_lat           DOUBLE PRECISION,
    in_lng           DOUBLE PRECISION,
    out_lat          DOUBLE PRECISION,
    out_lng          DOUBLE PRECISION,
    duration_minutes INT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT sessions_user_date_seq_unique UNIQUE (user_id, attendance_date, session_seq)
);

-- Partial unique index ensuring a staff member cannot have two open sessions at once
CREATE UNIQUE INDEX IF NOT EXISTS one_open_session_per_user ON public.attendance_sessions (user_id) WHERE out_time IS NULL;

-- Query performance indexes
CREATE INDEX IF NOT EXISTS idx_attendance_branch_date ON public.attendance (branch_id, attendance_date DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_branch_date ON public.attendance_sessions (branch_id, attendance_date DESC);
CREATE INDEX IF NOT EXISTS idx_attendance_user_date ON public.attendance (user_id, attendance_date DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_user_date ON public.attendance_sessions (user_id, attendance_date DESC);

-- 4. HOLIDAYS
CREATE TABLE IF NOT EXISTS public.holidays (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id               UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id            UUID REFERENCES public.branches(id) ON DELETE CASCADE, -- NULL = org-wide
    holiday_date         DATE NOT NULL,
    name                 TEXT NOT NULL,
    is_recurring_yearly  BOOLEAN NOT NULL DEFAULT false,
    created_by           UUID REFERENCES public.users(id),
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT holidays_org_branch_date_unique UNIQUE (org_id, branch_id, holiday_date)
);

-- 5. LEAVE_TYPES & LEAVE_REQUESTS
CREATE TABLE IF NOT EXISTS public.leave_types (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id            UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    name              TEXT NOT NULL,
    is_paid           BOOLEAN NOT NULL DEFAULT true,
    max_days_per_year INT DEFAULT 12,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.leave_requests (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id        UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id     UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    user_id       UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    leave_type_id UUID NOT NULL REFERENCES public.leave_types(id) ON DELETE CASCADE,
    start_date    DATE NOT NULL,
    end_date      DATE NOT NULL,
    reason        TEXT,
    status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
    approved_by   UUID REFERENCES public.users(id),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 6. ATTENDANCE_AUDIT_LOG
CREATE TABLE IF NOT EXISTS public.attendance_audit_log (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id       UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    branch_id    UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    target_table TEXT NOT NULL, -- 'attendance' | 'attendance_sessions' | 'attendance_settings' | 'holidays' | 'leave_requests'
    target_id    UUID NOT NULL,
    action       TEXT NOT NULL CHECK (action IN ('create','update','delete','correct')),
    old_value    JSONB,
    new_value    JSONB,
    reason       TEXT,
    performed_by UUID NOT NULL REFERENCES public.users(id),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ====================================================================================
-- RLS POLICIES
-- ====================================================================================

-- 1. ATTENDANCE_SETTINGS
ALTER TABLE public.attendance_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "settings_select" ON public.attendance_settings;
DROP POLICY IF EXISTS "settings_write" ON public.attendance_settings;

CREATE POLICY "settings_select" ON public.attendance_settings FOR SELECT
  USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (
      branch_id IS NULL 
      OR branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
      OR (auth.jwt() -> 'app_metadata' ->> 'role') = 'owner'
    )
  );

CREATE POLICY "settings_write" ON public.attendance_settings FOR ALL
  USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('owner', 'manager')
    AND (
      branch_id IS NULL 
      OR branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
      OR (auth.jwt() -> 'app_metadata' ->> 'role') = 'owner'
    )
  );

-- 2. ATTENDANCE_SESSIONS
ALTER TABLE public.attendance_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "sessions_select" ON public.attendance_sessions;
DROP POLICY IF EXISTS "sessions_insert" ON public.attendance_sessions;
DROP POLICY IF EXISTS "sessions_update" ON public.attendance_sessions;

CREATE POLICY "sessions_select" ON public.attendance_sessions FOR SELECT
  USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    AND (
      user_id = auth.uid()
      OR (auth.jwt() -> 'app_metadata' ->> 'role') IN ('owner', 'manager', 'receptionist')
    )
  );

CREATE POLICY "sessions_insert" ON public.attendance_sessions FOR INSERT
  WITH CHECK (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    AND (
      (in_method = 'self' AND user_id = auth.uid() AND in_marked_by = auth.uid())
      OR (in_method = 'manual' AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('owner', 'manager', 'receptionist'))
    )
  );

CREATE POLICY "sessions_update" ON public.attendance_sessions FOR UPDATE
  USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    AND (
      (user_id = auth.uid() AND out_marked_by = auth.uid())
      OR (auth.jwt() -> 'app_metadata' ->> 'role') IN ('owner', 'manager', 'receptionist')
    )
  );

-- 3. ATTENDANCE
ALTER TABLE public.attendance ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "attendance_select" ON public.attendance;
DROP POLICY IF EXISTS "attendance_write" ON public.attendance;

CREATE POLICY "attendance_select" ON public.attendance FOR SELECT
  USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    AND (
      user_id = auth.uid()
      OR (auth.jwt() -> 'app_metadata' ->> 'role') IN ('owner', 'manager', 'receptionist')
    )
  );

CREATE POLICY "attendance_write" ON public.attendance FOR ALL
  USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('owner', 'manager', 'receptionist')
  );

-- 4. HOLIDAYS
ALTER TABLE public.holidays ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "holidays_select" ON public.holidays;
DROP POLICY IF EXISTS "holidays_write" ON public.holidays;

CREATE POLICY "holidays_select" ON public.holidays FOR SELECT
  USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (
      branch_id IS NULL
      OR branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    )
  );

CREATE POLICY "holidays_write" ON public.holidays FOR ALL
  USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('owner', 'manager')
  );

-- 5. LEAVE_TYPES
ALTER TABLE public.leave_types ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "leave_types_select" ON public.leave_types;
DROP POLICY IF EXISTS "leave_types_write" ON public.leave_types;

CREATE POLICY "leave_types_select" ON public.leave_types FOR SELECT
  USING (org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid);

CREATE POLICY "leave_types_write" ON public.leave_types FOR ALL
  USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('owner', 'manager')
  );

-- 6. LEAVE_REQUESTS
ALTER TABLE public.leave_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "leave_requests_select" ON public.leave_requests;
DROP POLICY IF EXISTS "leave_requests_insert" ON public.leave_requests;
DROP POLICY IF EXISTS "leave_requests_update" ON public.leave_requests;

CREATE POLICY "leave_requests_select" ON public.leave_requests FOR SELECT
  USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    AND (
      user_id = auth.uid()
      OR (auth.jwt() -> 'app_metadata' ->> 'role') IN ('owner', 'manager', 'receptionist')
      OR status = 'approved'
    )
  );

CREATE POLICY "leave_requests_insert" ON public.leave_requests FOR INSERT
  WITH CHECK (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    AND user_id = auth.uid()
  );

CREATE POLICY "leave_requests_update" ON public.leave_requests FOR UPDATE
  USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('owner', 'manager')
  );

-- 7. ATTENDANCE_AUDIT_LOG (Read-Only for Owner/Manager, written by trigger)
ALTER TABLE public.attendance_audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "audit_log_select" ON public.attendance_audit_log;

CREATE POLICY "audit_log_select" ON public.attendance_audit_log FOR SELECT
  USING (
    org_id = (auth.jwt() -> 'app_metadata' ->> 'org_id')::uuid
    AND branch_id = (auth.jwt() -> 'app_metadata' ->> 'branch_id')::uuid
    AND (auth.jwt() -> 'app_metadata' ->> 'role') IN ('owner', 'manager')
  );

-- ====================================================================================
-- BUSINESS LOGIC FUNCTIONS & TRIGGERS
-- ====================================================================================

-- Trigger function for automated unforgeable audit logging
CREATE OR REPLACE FUNCTION public.trg_attendance_audit_logger()
RETURNS TRIGGER AS $$
DECLARE
  v_org_id UUID;
  v_branch_id UUID;
  v_user_id UUID;
  v_reason TEXT;
BEGIN
  v_org_id := COALESCE(NEW.org_id, OLD.org_id);
  v_branch_id := COALESCE(NEW.branch_id, OLD.branch_id);
  v_user_id := auth.uid();
  
  -- Retrieve reason from current session setting if provided, or default
  BEGIN
    v_reason := current_setting('app.correction_reason', true);
  EXCEPTION WHEN OTHERS THEN
    v_reason := NULL;
  END;

  IF TG_OP = 'UPDATE' AND (OLD IS DISTINCT FROM NEW) THEN
    INSERT INTO public.attendance_audit_log (
      org_id, branch_id, target_table, target_id, action, old_value, new_value, reason, performed_by
    ) VALUES (
      v_org_id,
      v_branch_id,
      TG_TABLE_NAME::text,
      NEW.id,
      'correct',
      to_jsonb(OLD),
      to_jsonb(NEW),
      COALESCE(v_reason, 'Manual correction'),
      COALESCE(v_user_id, NEW.user_id)
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS trg_audit_attendance ON public.attendance;
CREATE TRIGGER trg_audit_attendance
  AFTER UPDATE ON public.attendance
  FOR EACH ROW EXECUTE FUNCTION public.trg_attendance_audit_logger();

DROP TRIGGER IF EXISTS trg_audit_attendance_sessions ON public.attendance_sessions;
CREATE TRIGGER trg_audit_attendance_sessions
  AFTER UPDATE ON public.attendance_sessions
  FOR EACH ROW EXECUTE FUNCTION public.trg_attendance_audit_logger();

-- Daily status computation RPC
CREATE OR REPLACE FUNCTION public.compute_daily_attendance_status(
    p_user_id UUID,
    p_branch_id UUID,
    p_date DATE
)
RETURNS TEXT AS $$
DECLARE
    v_org_id UUID;
    v_settings RECORD;
    v_is_holiday BOOLEAN := false;
    v_is_week_off BOOLEAN := false;
    v_is_on_leave BOOLEAN := false;
    v_session_count INT := 0;
    v_total_worked INT := 0;
    v_first_in TIMESTAMPTZ;
    v_last_out TIMESTAMPTZ;
    v_is_late BOOLEAN := false;
    v_late_by INT := 0;
    v_status TEXT := 'pending';
    v_shift_start_ts TIMESTAMPTZ;
    v_dow INT;
BEGIN
    SELECT org_id INTO v_org_id FROM public.branches WHERE id = p_branch_id;
    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'Branch not found';
    END IF;

    -- Resolve active settings (staff override > branch default)
    SELECT * INTO v_settings
    FROM public.attendance_settings
    WHERE org_id = v_org_id
      AND is_active = true
      AND effective_from <= p_date
      AND (user_id = p_user_id OR (user_id IS NULL AND (branch_id = p_branch_id OR branch_id IS NULL)))
    ORDER BY (user_id IS NOT NULL) DESC, (branch_id IS NOT NULL) DESC, effective_from DESC
    LIMIT 1;

    -- Check holiday (with recurring yearly matching)
    SELECT EXISTS (
        SELECT 1 FROM public.holidays
        WHERE org_id = v_org_id
          AND (branch_id IS NULL OR branch_id = p_branch_id)
          AND (
            holiday_date = p_date OR
            (is_recurring_yearly = true AND EXTRACT(MONTH FROM holiday_date) = EXTRACT(MONTH FROM p_date) AND EXTRACT(DAY FROM holiday_date) = EXTRACT(DAY FROM p_date))
          )
    ) INTO v_is_holiday;

    IF v_is_holiday THEN
        v_status := 'holiday';
    END IF;

    -- Check week off (0 = Sunday .. 6 = Saturday)
    IF v_status = 'pending' AND v_settings.week_off_days IS NOT NULL THEN
        v_dow := EXTRACT(DOW FROM p_date);
        IF v_dow = ANY(v_settings.week_off_days) THEN
            v_status := 'week_off';
        END IF;
    END IF;

    -- Check approved leave
    IF v_status = 'pending' THEN
        SELECT EXISTS (
            SELECT 1 FROM public.leave_requests
            WHERE user_id = p_user_id
              AND status = 'approved'
              AND p_date BETWEEN start_date AND end_date
        ) INTO v_is_on_leave;

        IF v_is_on_leave THEN
            v_status := 'on_leave';
        END IF;
    END IF;

    -- Summarize sessions
    SELECT 
        COUNT(*),
        COALESCE(SUM(duration_minutes), 0),
        MIN(in_time),
        MAX(out_time)
    INTO v_session_count, v_total_worked, v_first_in, v_last_out
    FROM public.attendance_sessions
    WHERE user_id = p_user_id AND attendance_date = p_date;

    IF v_session_count > 0 THEN
        -- Evaluate late mark
        IF v_settings.shift_start IS NOT NULL AND v_first_in IS NOT NULL THEN
            v_shift_start_ts := (p_date || ' ' || v_settings.shift_start)::TIMESTAMP AT TIME ZONE 'Asia/Kolkata';
            IF v_first_in > (v_shift_start_ts + (v_settings.grace_period_minutes || ' minutes')::INTERVAL) THEN
                v_is_late := true;
                v_late_by := EXTRACT(EPOCH FROM (v_first_in - v_shift_start_ts)) / 60;
            END IF;
        END IF;

        -- Status: present vs half_day
        IF v_settings.half_day_threshold_minutes IS NOT NULL AND v_total_worked < v_settings.half_day_threshold_minutes AND v_last_out IS NOT NULL THEN
            v_status := 'half_day';
        ELSE
            v_status := 'present';
        END IF;
    ELSIF v_status = 'pending' THEN
        -- Check auto-absent cutoff
        IF v_settings.auto_absent_cutoff IS NOT NULL AND CURRENT_TIME > v_settings.auto_absent_cutoff THEN
            v_status := 'absent';
        END IF;
    END IF;

    -- Upsert daily status rollup into public.attendance
    INSERT INTO public.attendance (
        org_id, branch_id, user_id, attendance_date, status, is_late, late_by_minutes,
        first_in_time, last_out_time, total_worked_minutes, total_sessions, settings_id, updated_at
    ) VALUES (
        v_org_id, p_branch_id, p_user_id, p_date, v_status, v_is_late, v_late_by,
        v_first_in, v_last_out, v_total_worked, v_session_count, v_settings.id, now()
    )
    ON CONFLICT (user_id, attendance_date) DO UPDATE SET
        status = EXCLUDED.status,
        is_late = EXCLUDED.is_late,
        late_by_minutes = EXCLUDED.late_by_minutes,
        first_in_time = EXCLUDED.first_in_time,
        last_out_time = EXCLUDED.last_out_time,
        total_worked_minutes = EXCLUDED.total_worked_minutes,
        total_sessions = EXCLUDED.total_sessions,
        settings_id = EXCLUDED.settings_id,
        updated_at = now();

    RETURN v_status;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Scheduled auto-absent processing function
CREATE OR REPLACE FUNCTION public.process_auto_absent_attendance()
RETURNS INT AS $$
DECLARE
    v_count INT := 0;
    r RECORD;
BEGIN
    FOR r IN 
        SELECT s.user_id, s.branch_id, CURRENT_DATE as att_date
        FROM public.staff_branch_assignments s
        JOIN public.attendance_settings set ON (set.branch_id = s.branch_id OR set.branch_id IS NULL)
        WHERE set.is_active = true
          AND set.auto_absent_cutoff IS NOT NULL
          AND CURRENT_TIME > set.auto_absent_cutoff
          AND NOT EXISTS (
              SELECT 1 FROM public.attendance a 
              WHERE a.user_id = s.user_id AND a.attendance_date = CURRENT_DATE AND a.status != 'pending'
          )
    LOOP
        PERFORM public.compute_daily_attendance_status(r.user_id, r.branch_id, r.att_date);
        v_count := v_count + 1;
    END LOOP;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;
