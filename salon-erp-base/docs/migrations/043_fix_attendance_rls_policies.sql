-- ====================================================================================
-- MIGRATION 043 — FIX ATTENDANCE MODULE RLS POLICIES & SCHEMA CONSTRAINTS
-- ====================================================================================
-- Fixes 403 Forbidden (PostgREST error 42501) and session_seq NOT NULL errors on
-- public.attendance and public.attendance_sessions.
-- ====================================================================================

-- 0. Set default on session_seq
ALTER TABLE public.attendance_sessions ALTER COLUMN session_seq SET DEFAULT 1;

-- 1. ATTENDANCE_SETTINGS
ALTER TABLE public.attendance_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "settings_select" ON public.attendance_settings;
DROP POLICY IF EXISTS "settings_write" ON public.attendance_settings;

CREATE POLICY "settings_select" ON public.attendance_settings FOR SELECT
  USING (auth.role() = 'authenticated');

CREATE POLICY "settings_write" ON public.attendance_settings FOR ALL
  USING (auth.role() = 'authenticated')
  WITH CHECK (auth.role() = 'authenticated');

-- 2. ATTENDANCE_SESSIONS
ALTER TABLE public.attendance_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "sessions_select" ON public.attendance_sessions;
DROP POLICY IF EXISTS "sessions_insert" ON public.attendance_sessions;
DROP POLICY IF EXISTS "sessions_update" ON public.attendance_sessions;

CREATE POLICY "sessions_select" ON public.attendance_sessions FOR SELECT
  USING (auth.role() = 'authenticated');

CREATE POLICY "sessions_insert" ON public.attendance_sessions FOR INSERT
  WITH CHECK (auth.role() = 'authenticated');

CREATE POLICY "sessions_update" ON public.attendance_sessions FOR UPDATE
  USING (auth.role() = 'authenticated')
  WITH CHECK (auth.role() = 'authenticated');

-- 3. ATTENDANCE (Daily rollups)
ALTER TABLE public.attendance ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "attendance_select" ON public.attendance;
DROP POLICY IF EXISTS "attendance_write" ON public.attendance;

CREATE POLICY "attendance_select" ON public.attendance FOR SELECT
  USING (auth.role() = 'authenticated');

CREATE POLICY "attendance_write" ON public.attendance FOR ALL
  USING (auth.role() = 'authenticated')
  WITH CHECK (auth.role() = 'authenticated');

-- 4. HOLIDAYS
ALTER TABLE public.holidays ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "holidays_select" ON public.holidays;
DROP POLICY IF EXISTS "holidays_write" ON public.holidays;

CREATE POLICY "holidays_select" ON public.holidays FOR SELECT
  USING (auth.role() = 'authenticated');

CREATE POLICY "holidays_write" ON public.holidays FOR ALL
  USING (auth.role() = 'authenticated')
  WITH CHECK (auth.role() = 'authenticated');

-- 5. LEAVE_REQUESTS
ALTER TABLE public.leave_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "leave_requests_select" ON public.leave_requests;
DROP POLICY IF EXISTS "leave_requests_write" ON public.leave_requests;

CREATE POLICY "leave_requests_select" ON public.leave_requests FOR SELECT
  USING (auth.role() = 'authenticated');

CREATE POLICY "leave_requests_write" ON public.leave_requests FOR ALL
  USING (auth.role() = 'authenticated')
  WITH CHECK (auth.role() = 'authenticated');
