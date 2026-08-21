-- ====================================================================================
-- MIGRATION 042 — PAYROLL ATTENDANCE PRORATION INTEGRATION (PHASE 3)
-- ====================================================================================
-- Updates public.attendance_summary() to read from public.attendance and support
-- status codes ('present','absent','half_day','on_leave','holiday','week_off').
-- Connects attendance status counts to base salary proration in compute_payroll().
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.attendance_summary(
    p_user_id UUID,
    p_from    DATE,
    p_to      DATE
)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $fn$
    WITH calendar AS (
        SELECT d::date AS attendance_date FROM generate_series(p_from, p_to, interval '1 day') AS d
    ),
    marked AS (
        SELECT c.attendance_date, a.status
          FROM calendar c
          LEFT JOIN public.attendance a
                 ON a.user_id = p_user_id AND a.attendance_date = c.attendance_date
    )
    SELECT jsonb_build_object(
        'days_in_period', (SELECT count(*) FROM calendar),
        'days_marked',    (SELECT count(*) FROM marked WHERE status IS NOT NULL AND status != 'pending'),
        'days_unmarked',  (SELECT count(*) FROM marked WHERE status IS NULL OR status = 'pending'),
        'expected_days',  (SELECT count(*) FROM marked
                            WHERE status IS NOT NULL AND status != 'pending'
                              AND LOWER(status) NOT IN ('holiday', 'week_off', 'weekly_off')),
        'present_equivalent', (SELECT COALESCE(SUM(
                                  CASE LOWER(status)
                                    WHEN 'present'     THEN 1.0
                                    WHEN 'half_day'    THEN 0.5
                                    WHEN 'on_leave'    THEN 1.0
                                    WHEN 'paid_leave'  THEN 1.0
                                    ELSE 0.0              -- absent, unpaid_leave
                                  END), 0)
                                FROM marked
                               WHERE status IS NOT NULL AND status != 'pending'
                                 AND LOWER(status) NOT IN ('holiday', 'week_off', 'weekly_off')),
        'complete', (SELECT count(*) = 0 FROM marked WHERE status IS NULL OR status = 'pending'),
        'by_status', (SELECT COALESCE(jsonb_object_agg(status, n), '{}'::jsonb)
                        FROM (SELECT status, count(*) AS n FROM marked
                               WHERE status IS NOT NULL AND status != 'pending' GROUP BY status) t)
    )
$fn$;

COMMENT ON FUNCTION public.attendance_summary(UUID, DATE, DATE) IS
    'Reads public.attendance for period [p_from, p_to] and computes {days_in_period, days_marked, '
    'days_unmarked, expected_days, present_equivalent, complete, by_status}. Complete is true ONLY '
    'when zero days in period are unmarked or pending. Migration 042.';

GRANT EXECUTE ON FUNCTION public.attendance_summary(UUID, DATE, DATE) TO authenticated;
