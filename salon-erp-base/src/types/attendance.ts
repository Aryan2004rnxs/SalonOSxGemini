export interface AttendanceSettings {
  id?: string;
  org_id?: string;
  branch_id?: string;
  shift_name: string;
  shift_start: string;
  shift_end?: string | null;
  grace_period_minutes: number;
  half_day_threshold_minutes?: number | null;
  auto_absent_cutoff?: string | null;
  attendance_mode: 'single' | 'session';
  self_checkin_enabled: boolean;
  require_photo_on_checkin: boolean;
  require_geofence: boolean;
  geofence_lat?: number | null;
  geofence_lng?: number | null;
  geofence_radius_meters?: number | null;
  week_off_days: number[];
  is_active?: boolean;
}

export interface AttendanceSession {
  id: string;
  org_id: string;
  branch_id: string;
  user_id: string;
  attendance_date: string;
  session_seq: number;
  in_time: string;
  out_time?: string | null;
  in_method: 'self' | 'manual' | 'kiosk';
  out_method?: 'self' | 'manual' | 'kiosk' | null;
  in_marked_by: string;
  out_marked_by?: string | null;
  duration_minutes?: number | null;
}

export interface RosterMember {
  user_id: string;
  display_name: string;
  role: string;
  status: 'present' | 'absent' | 'half_day' | 'on_leave' | 'holiday' | 'week_off' | 'pending';
  badge: 'IN' | 'OUT' | 'NOT_IN' | string;
  status_text: string;
  first_in_time?: string | null;
  last_out_time?: string | null;
  is_late: boolean;
  late_by_minutes: number;
}

export interface AttendanceRecord {
  id: string;
  user_id: string;
  attendance_date: string;
  status: 'present' | 'absent' | 'half_day' | 'on_leave' | 'holiday' | 'week_off' | 'pending';
  is_late: boolean;
  late_by_minutes: number;
  first_in_time?: string | null;
  last_out_time?: string | null;
  total_worked_minutes: number;
  total_sessions: number;
  is_manually_corrected: boolean;
  notes?: string | null;
}
