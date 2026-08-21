export interface ShiftDefinition {
  id: string;
  name: string;
  start_time: string;
  end_time: string;
  grace_period_minutes: number;
}

export interface RosterMember {
  user_id: string;
  display_name: string;
  role: string;
  status: 'present' | 'absent' | 'half_day' | 'on_leave' | 'holiday' | 'week_off' | 'pending' | string;
  badge: 'IN' | 'OUT' | 'ABSENT' | 'LEAVE' | 'OFF' | 'BREAK' | 'NOT_IN' | string;
  status_text: string;
  first_in_time: string | null;
  last_out_time: string | null;
  is_late: boolean;
  late_by_minutes: number;
  total_worked_minutes?: number;
  open_session_id?: string | null;
  shift_name?: string;
  shift_start?: string;
  shift_end?: string | null;
  grace_period_minutes?: number;
}

export interface AttendanceSettings {
  id?: string;
  org_id?: string;
  branch_id?: string;
  shift_name?: string;
  shift_start?: string;
  shift_end?: string | null;
  grace_period_minutes?: number;
  half_day_threshold_minutes?: number;
  auto_absent_cutoff?: string | null;
  attendance_mode?: 'session' | 'single' | 'daily';
  self_checkin_enabled?: boolean;
  require_photo_on_checkin?: boolean;
  require_geofence?: boolean;
  geofence_lat?: number | null;
  geofence_lng?: number | null;
  geofence_radius_meters?: number | null;
  week_off_days?: number[];
  shifts?: ShiftDefinition[];
  staff_shifts?: Record<string, string>; // user_id -> shift_id
  is_active?: boolean;
}

export interface AttendanceRecord {
  id: string;
  org_id: string;
  branch_id: string;
  user_id: string;
  attendance_date: string;
  status: 'present' | 'absent' | 'half_day' | 'on_leave' | 'holiday' | 'week_off' | 'pending';
  first_in_time: string | null;
  last_out_time: string | null;
  total_worked_minutes: number;
  is_late: boolean;
  late_by_minutes: number;
  is_manually_corrected: boolean;
}
