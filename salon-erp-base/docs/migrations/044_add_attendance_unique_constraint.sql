-- ====================================================================================
-- MIGRATION 044 — ADD UNIQUE CONSTRAINT ON PUBLIC.ATTENDANCE (USER_ID, ATTENDANCE_DATE)
-- ====================================================================================
-- Ensures PostgREST on_conflict=user_id,attendance_date queries succeed without 400 Bad Request.
-- ====================================================================================

ALTER TABLE public.attendance DROP CONSTRAINT IF EXISTS attendance_days_one_per_day;
ALTER TABLE public.attendance DROP CONSTRAINT IF EXISTS attendance_user_date_unique;
ALTER TABLE public.attendance ADD CONSTRAINT attendance_user_date_unique UNIQUE (user_id, attendance_date);
