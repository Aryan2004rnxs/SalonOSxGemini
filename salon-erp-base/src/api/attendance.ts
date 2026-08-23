import { supabase } from '../lib/supabase';
import type { AttendanceSettings, RosterMember, ShiftDefinition } from '../types/attendance';

let cachedTenantCtx: { userId?: string; orgId?: string; branchId?: string; timestamp: number } | null = null;

async function getTenantContext() {
  const now = Date.now();
  if (cachedTenantCtx && (now - cachedTenantCtx.timestamp < 300000)) {
    return cachedTenantCtx;
  }

  const { data: { session } } = await supabase.auth.getSession();
  const user = session?.user;
  let userId = user?.id;
  let orgId = user?.app_metadata?.org_id;
  let branchId = user?.app_metadata?.branch_id;

  if (!orgId && userId) {
    const { data: mem } = await supabase
      .from('memberships')
      .select('org_id')
      .eq('user_id', userId)
      .limit(1);
    if (mem && mem[0]) orgId = mem[0].org_id;
  }

  if (!branchId && orgId) {
    const { data: br } = await supabase
      .from('branches')
      .select('id')
      .eq('org_id', orgId)
      .limit(1);
    if (br && br[0]) branchId = br[0].id;
  }

  cachedTenantCtx = { userId, orgId, branchId, timestamp: now };
  return cachedTenantCtx;
}

export async function fetchFloorRoster(targetDate?: string): Promise<{ ok: boolean; date: string; roster: RosterMember[] }> {
  const selectedDateStr = targetDate || new Date().toISOString().substring(0, 10);
  const todayStr = new Date().toISOString().substring(0, 10);
  const isPastDate = selectedDateStr < todayStr;
  const { orgId, branchId } = await getTenantContext();

  let setQuery = supabase.from('attendance_settings').select('*').eq('is_active', true);
  if (branchId) setQuery = setQuery.eq('branch_id', branchId);

  let memQuery = supabase.from('memberships').select('user_id, role, is_active, users(id, full_name, phone_number)').eq('is_active', true);
  if (orgId) memQuery = memQuery.eq('org_id', orgId);

  let attQuery = supabase.from('attendance').select('*').eq('attendance_date', selectedDateStr);
  if (branchId) attQuery = attQuery.eq('branch_id', branchId);

  let sessQuery = supabase.from('attendance_sessions').select('*').eq('attendance_date', selectedDateStr);
  if (branchId) sessQuery = sessQuery.eq('branch_id', branchId);

  const [setRes, memRes, attRes, sessRes] = await Promise.all([
    setQuery.limit(1),
    memQuery,
    attQuery,
    sessQuery,
  ]);

  const setRows = setRes.data;
  const settings: AttendanceSettings = setRows && setRows[0] ? (setRows[0] as AttendanceSettings) : {
    shift_name: 'General Shift',
    shift_start: '10:00',
    shift_end: '19:00',
    grace_period_minutes: 15,
    shifts: [
      { id: 'shift_general', name: 'General Shift', start_time: '10:00', end_time: '19:00', grace_period_minutes: 15 }
    ],
    staff_shifts: {},
  };

  const shiftsList: ShiftDefinition[] = settings.shifts || [
    { id: 'shift_general', name: settings.shift_name || 'General Shift', start_time: settings.shift_start || '10:00', end_time: settings.shift_end || '19:00', grace_period_minutes: settings.grace_period_minutes || 15 }
  ];
  const staffShiftMap = settings.staff_shifts || {};

  const mems = memRes.data;
  const userMap = new Map<string, { user_id: string; display_name: string; role: string }>();
  if (mems) {
    for (const m of mems) {
      if (!userMap.has(m.user_id)) {
        userMap.set(m.user_id, {
          user_id: m.user_id,
          display_name: (m.users as any)?.full_name || 'Staff Member',
          role: m.role || 'STAFF',
        });
      }
    }
  }

  const userIds = Array.from(userMap.keys());
  if (userIds.length === 0) {
    return { ok: true, date: selectedDateStr, roster: [] };
  }

  const attRows = attRes.data;
  const attMap = new Map<string, any>();
  if (attRows) {
    for (const a of attRows) {
      attMap.set(a.user_id, a);
    }
  }

  const sessionRows = sessRes.data || [];
  const openSessionMap = new Map<string, any>();
  for (const s of sessionRows) {
    if (!s.out_time) {
      openSessionMap.set(s.user_id, s);
    }
  }

  const roster: RosterMember[] = [];
  for (const [uId, uInfo] of userMap.entries()) {
    const att = attMap.get(uId) || {};
    const openSess = openSessionMap.get(uId);

    const assignedShiftId = staffShiftMap[uId];
    const assignedShift = shiftsList.find((s) => s.id === assignedShiftId) || shiftsList[0] || {
      name: settings.shift_name || 'General Shift',
      start_time: settings.shift_start || '10:00',
      end_time: settings.shift_end || '19:00',
      grace_period_minutes: settings.grace_period_minutes || 15,
    };

    let status = att.status || 'pending';
    let badge = 'NOT_IN';
    let statusText = 'Not checked in';

    const hasCheckedInToday = !!att.first_in_time || !!openSess;
    if (hasCheckedInToday && (isPastDate || status === 'pending')) {
      status = 'present';
    }

    if (openSess && !isPastDate) {
      badge = 'IN';
      const inTimeFormatted = openSess.in_time ? new Date(openSess.in_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      statusText = `In since ${inTimeFormatted}`;
      status = 'present';
    } else if (att.status) {
      status = att.status;
      badge = att.status.toUpperCase();
      statusText = att.status.replace('_', ' ').toUpperCase();
    } else if (hasCheckedInToday) {
      status = 'present';
      badge = 'PRESENT';
      statusText = 'PRESENT';
    }

    let isLate = att.is_late || false;
    let lateByMins = att.late_by_minutes || 0;
    if (att.first_in_time && (!isLate || lateByMins === 0)) {
      const inDate = new Date(att.first_in_time);
      const [sH, sM] = (assignedShift.start_time || '10:00').split(':').map(Number);
      const expectedIn = new Date(inDate);
      expectedIn.setHours(sH, sM + (assignedShift.grace_period_minutes || 15), 0, 0);

      if (inDate > expectedIn) {
        isLate = true;
        lateByMins = Math.round((inDate.getTime() - expectedIn.getTime()) / 60000);
      }
    }

    roster.push({
      user_id: uId,
      display_name: uInfo.display_name,
      role: uInfo.role,
      status,
      badge,
      status_text: statusText,
      first_in_time: att.first_in_time || (openSess ? openSess.in_time : null),
      last_out_time: att.last_out_time || null,
      is_late: isLate,
      late_by_minutes: lateByMins,
      total_worked_minutes: att.total_worked_minutes || 0,
      open_session_id: openSess ? openSess.id : null,
      shift_name: assignedShift.name,
      shift_start: assignedShift.start_time,
      shift_end: assignedShift.end_time,
      grace_period_minutes: assignedShift.grace_period_minutes,
    });
  }

  return { ok: true, date: selectedDateStr, roster };
}

export const fetchTodayRoster = () => fetchFloorRoster();

export interface StaffRangeReport {
  user_id: string;
  display_name: string;
  role: string;
  total_days: number;
  present_days: number;
  absent_days: number;
  half_days: number;
  leave_days: number;
  late_count: number;
  total_late_minutes: number;
  total_work_minutes: number;
  total_break_minutes: number;
  payable_days: number;
  daily_logs: Record<string, {
    date: string;
    status: string;
    first_in?: string;
    last_out?: string;
    work_mins: number;
    break_mins: number;
    is_late: boolean;
    late_mins: number;
  }>;
}

export async function fetchAttendanceReportRange(startDate: string, endDate: string): Promise<{ ok: boolean; staffReports: StaffRangeReport[]; settings: AttendanceSettings }> {
  const { orgId, branchId } = await getTenantContext();

  let setQuery = supabase.from('attendance_settings').select('*').eq('is_active', true);
  if (branchId) setQuery = setQuery.eq('branch_id', branchId);

  let memQuery = supabase.from('memberships').select('user_id, role, is_active, users(id, full_name, phone_number)').eq('is_active', true);
  if (orgId) memQuery = memQuery.eq('org_id', orgId);

  let attQuery = supabase.from('attendance')
    .select('*')
    .gte('attendance_date', startDate)
    .lte('attendance_date', endDate);
  if (branchId) attQuery = attQuery.eq('branch_id', branchId);

  let sessQuery = supabase.from('attendance_sessions')
    .select('*')
    .gte('attendance_date', startDate)
    .lte('attendance_date', endDate);
  if (branchId) sessQuery = sessQuery.eq('branch_id', branchId);

  const [setRes, memRes, attRes, sessRes] = await Promise.all([
    setQuery.limit(1),
    memQuery,
    attQuery,
    sessQuery,
  ]);

  const settings: AttendanceSettings = setRes.data && setRes.data[0] ? (setRes.data[0] as AttendanceSettings) : {
    shift_name: 'General Shift',
    shift_start: '10:00',
    shift_end: '19:00',
    grace_period_minutes: 15,
    shifts: [{ id: 'shift_general', name: 'General Shift', start_time: '10:00', end_time: '19:00', grace_period_minutes: 15 }],
    staff_shifts: {},
  };

  const mems = memRes.data || [];
  const userMap = new Map<string, { user_id: string; display_name: string; role: string }>();
  for (const m of mems) {
    if (!userMap.has(m.user_id)) {
      userMap.set(m.user_id, {
        user_id: m.user_id,
        display_name: (m.users as any)?.full_name || 'Staff Member',
        role: m.role || 'STAFF',
      });
    }
  }

  const attRows = attRes.data || [];
  const sessRows = sessRes.data || [];

  // Group attendance rows by user_id and attendance_date
  const userAttMap = new Map<string, Map<string, any>>();
  for (const a of attRows) {
    if (!userAttMap.has(a.user_id)) userAttMap.set(a.user_id, new Map());
    userAttMap.get(a.user_id)!.set(a.attendance_date, a);
  }

  // Calculate Break minutes per user per date from attendance_sessions
  const userBreakMap = new Map<string, Map<string, number>>();
  for (const s of sessRows) {
    if (s.out_time && s.in_time && s.duration_minutes) {
      if (!userBreakMap.has(s.user_id)) userBreakMap.set(s.user_id, new Map());
      const uMap = userBreakMap.get(s.user_id)!;
      const currentBreak = uMap.get(s.attendance_date) || 0;
      // If there are multiple sessions, session breaks are calculated between out_time of previous session & in_time of next session or explicit session duration
      uMap.set(s.attendance_date, currentBreak + (s.duration_minutes || 0));
    }
  }

  // Calculate total days in date range
  const dStart = new Date(startDate);
  const dEnd = new Date(endDate);
  const totalDaysInRange = Math.max(1, Math.round((dEnd.getTime() - dStart.getTime()) / (86400 * 1000)) + 1);

  const staffReports: StaffRangeReport[] = [];

  for (const [uId, uInfo] of userMap.entries()) {
    const datesMap = userAttMap.get(uId) || new Map();
    const breaksMap = userBreakMap.get(uId) || new Map();

    let presentDays = 0;
    let absentDays = 0;
    let halfDays = 0;
    let leaveDays = 0;
    let lateCount = 0;
    let totalLateMins = 0;
    let totalWorkMins = 0;
    let totalBreakMins = 0;
    const dailyLogs: Record<string, any> = {};

    // Loop through each date in date range
    const currDate = new Date(dStart);
    while (currDate <= dEnd) {
      const dStr = currDate.toISOString().substring(0, 10);
      const att = datesMap.get(dStr);
      const breakMins = breaksMap.get(dStr) || 0;

      let status = att?.status || 'pending';
      let isLate = att?.is_late || false;
      let lateMins = att?.late_by_minutes || 0;
      let firstIn = att?.first_in_time || null;
      let lastOut = att?.last_out_time || null;

      let workMins = att?.total_worked_minutes || 0;
      if (workMins === 0 && firstIn && lastOut) {
        workMins = Math.max(0, Math.round((new Date(lastOut).getTime() - new Date(firstIn).getTime()) / 60000));
      }

      if (status === 'present') {
        presentDays += 1;
      } else if (status === 'half_day') {
        halfDays += 1;
      } else if (status === 'absent') {
        absentDays += 1;
      } else if (status === 'on_leave' || status === 'holiday' || status === 'week_off') {
        leaveDays += 1;
      } else if (dStr < new Date().toISOString().substring(0, 10)) {
        absentDays += 1;
        status = 'absent';
      }

      if (isLate || lateMins > 0) {
        lateCount += 1;
        totalLateMins += lateMins;
      }

      totalWorkMins += workMins;
      totalBreakMins += breakMins;

      dailyLogs[dStr] = {
        date: dStr,
        status,
        first_in: firstIn,
        last_out: lastOut,
        work_mins: workMins,
        break_mins: breakMins,
        is_late: isLate,
        late_mins: lateMins,
      };

      currDate.setDate(currDate.getDate() + 1);
    }

    const payableDays = presentDays + (halfDays * 0.5) + leaveDays;

    staffReports.push({
      user_id: uId,
      display_name: uInfo.display_name,
      role: uInfo.role,
      total_days: totalDaysInRange,
      present_days: presentDays,
      absent_days: absentDays,
      half_days: halfDays,
      leave_days: leaveDays,
      late_count: lateCount,
      total_late_minutes: totalLateMins,
      total_work_minutes: totalWorkMins,
      total_break_minutes: totalBreakMins,
      payable_days: payableDays,
      daily_logs: dailyLogs,
    });
  }

  return { ok: true, staffReports, settings };
}

export async function fetchAttendanceSettings(): Promise<{ ok: boolean; settings: AttendanceSettings }> {
  const { branchId } = await getTenantContext();
  let query = supabase.from('attendance_settings').select('*').eq('is_active', true);
  if (branchId) query = query.eq('branch_id', branchId);
  const { data } = await query.limit(1);

  if (data && data.length > 0) {
    return { ok: true, settings: data[0] as AttendanceSettings };
  }

  return {
    ok: true,
    settings: {
      shift_name: 'General Shift',
      shift_start: '10:00',
      shift_end: '19:00',
      grace_period_minutes: 15,
      half_day_threshold_minutes: 240,
      auto_absent_cutoff: '14:00',
      attendance_mode: 'session',
      self_checkin_enabled: false,
      require_photo_on_checkin: false,
      require_geofence: false,
      geofence_lat: 19.0760,
      geofence_lng: 72.8777,
      geofence_radius_meters: 100,
      week_off_days: [0],
      shifts: [
        { id: 'shift_morning', name: 'Morning Shift', start_time: '09:00', end_time: '18:00', grace_period_minutes: 15 },
        { id: 'shift_general', name: 'General Shift', start_time: '10:00', end_time: '19:00', grace_period_minutes: 15 },
        { id: 'shift_evening', name: 'Evening Shift', start_time: '12:00', end_time: '21:00', grace_period_minutes: 15 },
      ],
      staff_shifts: {},
    },
  };
}

export async function updateAttendanceSettings(settings: Partial<AttendanceSettings>): Promise<{ ok: boolean; settings: AttendanceSettings }> {
  const { orgId, branchId } = await getTenantContext();
  const { data: existing } = await supabase.from('attendance_settings').select('id').limit(1);

  const payload: Record<string, any> = {
    ...settings,
    is_active: true,
  };
  if (orgId) payload.org_id = orgId;
  if (branchId) payload.branch_id = branchId;

  let resData;
  if (existing && existing.length > 0) {
    const { data, error } = await supabase
      .from('attendance_settings')
      .update(payload)
      .eq('id', existing[0].id)
      .select();
    if (error) throw new Error(error.message);
    resData = data[0];
  } else {
    const { data, error } = await supabase
      .from('attendance_settings')
      .insert([payload])
      .select();
    if (error) throw new Error(error.message);
    resData = data[0];
  }

  return { ok: true, settings: resData as AttendanceSettings };
}

async function safeWriteAttendance(
  userId: string,
  attendanceDate: string,
  payload: Record<string, any>
) {
  const { data: existing } = await supabase
    .from('attendance')
    .select('id')
    .eq('user_id', userId)
    .eq('attendance_date', attendanceDate)
    .limit(1);

  if (existing && existing.length > 0) {
    const { data, error } = await supabase
      .from('attendance')
      .update(payload)
      .eq('id', existing[0].id)
      .select();
    if (error) {
      await supabase.from('attendance').upsert({ user_id: userId, attendance_date: attendanceDate, ...payload }, { onConflict: 'user_id,attendance_date' });
    }
    return data ? data[0] : null;
  } else {
    const { data, error } = await supabase
      .from('attendance')
      .insert([{ user_id: userId, attendance_date: attendanceDate, ...payload }])
      .select();
    if (error) {
      await supabase.from('attendance').upsert({ user_id: userId, attendance_date: attendanceDate, ...payload }, { onConflict: 'user_id,attendance_date' });
    }
    return data ? data[0] : null;
  }
}

export async function checkInStaff(
  targetUserId?: string,
  isManual = false,
  extra?: { in_photo_url?: string; in_lat?: number; in_lng?: number; target_date?: string }
): Promise<{ ok: boolean; session: any }> {
  const { userId: currentUserId, orgId, branchId } = await getTenantContext();
  const targetUser = targetUserId || currentUserId;
  if (!targetUser) throw new Error('User context missing');

  const selectedDateStr = extra?.target_date || new Date().toISOString().substring(0, 10);
  const nowIso = new Date().toISOString();
  const inMethod = isManual || targetUser !== currentUserId ? 'manual' : 'self';

  const { count } = await supabase
    .from('attendance_sessions')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', targetUser)
    .eq('attendance_date', selectedDateStr);

  const sessionSeq = (count || 0) + 1;

  const sessionPayload: Record<string, any> = {
    user_id: targetUser,
    attendance_date: selectedDateStr,
    session_seq: sessionSeq,
    in_time: nowIso,
    in_method: inMethod,
    in_marked_by: currentUserId || targetUser,
    in_photo_url: extra?.in_photo_url,
    in_lat: extra?.in_lat,
    in_lng: extra?.in_lng,
  };
  if (orgId) sessionPayload.org_id = orgId;
  if (branchId) sessionPayload.branch_id = branchId;

  const { data: sess, error: sessErr } = await supabase
    .from('attendance_sessions')
    .insert([sessionPayload])
    .select();

  if (sessErr) {
    console.error('CheckIn Session Error:', sessErr);
    throw new Error(sessErr.message);
  }

  const { data: existingAtt } = await supabase
    .from('attendance')
    .select('first_in_time')
    .eq('user_id', targetUser)
    .eq('attendance_date', selectedDateStr)
    .limit(1);

  const firstIn = existingAtt && existingAtt[0]?.first_in_time ? existingAtt[0].first_in_time : nowIso;

  const { settings } = await fetchAttendanceSettings();
  const staffShiftMap = settings.staff_shifts || {};
  const shiftsList = settings.shifts || [];
  const assignedShiftId = staffShiftMap[targetUser];
  const assignedShift = shiftsList.find((s) => s.id === assignedShiftId) || shiftsList[0] || { start_time: '10:00', grace_period_minutes: 15 };

  const inDate = new Date(firstIn);
  const [sH, sM] = (assignedShift.start_time || '10:00').split(':').map(Number);
  const expectedIn = new Date(inDate);
  expectedIn.setHours(sH, sM + (assignedShift.grace_period_minutes || 15), 0, 0);

  let isLate = false;
  let lateByMinutes = 0;
  if (inDate > expectedIn) {
    isLate = true;
    lateByMinutes = Math.round((inDate.getTime() - expectedIn.getTime()) / 60000);
  }

  const attendancePayload: Record<string, any> = {
    status: 'present',
    first_in_time: firstIn,
    is_late: isLate,
    late_by_minutes: lateByMinutes,
    marked_by_user_id: currentUserId || targetUser,
  };
  if (orgId) attendancePayload.org_id = orgId;
  if (branchId) attendancePayload.branch_id = branchId;

  await safeWriteAttendance(targetUser, selectedDateStr, attendancePayload);

  return { ok: true, session: sess ? sess[0] : null };
}

export async function checkOutStaff(
  targetUserId?: string,
  isManual = false,
  extra?: { out_photo_url?: string; out_lat?: number; out_lng?: number; target_date?: string; is_break?: boolean }
): Promise<{ ok: boolean; session: any }> {
  const { userId: currentUserId, orgId, branchId } = await getTenantContext();
  const targetUser = targetUserId || currentUserId;
  if (!targetUser) throw new Error('User context missing');

  const selectedDateStr = extra?.target_date || new Date().toISOString().substring(0, 10);
  const nowIso = new Date().toISOString();
  const outMethod = isManual || targetUser !== currentUserId ? 'manual' : 'self';

  const { data: openSess } = await supabase
    .from('attendance_sessions')
    .select('*')
    .eq('user_id', targetUser)
    .eq('attendance_date', selectedDateStr)
    .is('out_time', null)
    .limit(1);

  if (openSess && openSess.length > 0) {
    const s = openSess[0];
    const duration = Math.max(1, Math.round((new Date(nowIso).getTime() - new Date(s.in_time).getTime()) / 60000));

    await supabase
      .from('attendance_sessions')
      .update({
        out_time: nowIso,
        out_method: outMethod,
        out_marked_by: currentUserId || targetUser,
        out_photo_url: extra?.out_photo_url,
        out_lat: extra?.out_lat,
        out_lng: extra?.out_lng,
        duration_minutes: duration,
      })
      .eq('id', s.id);
  }

  const attendancePayload: Record<string, any> = {
    marked_by_user_id: currentUserId || targetUser,
    status: 'present',
  };
  if (!extra?.is_break) {
    attendancePayload.last_out_time = nowIso;
  }

  if (orgId) attendancePayload.org_id = orgId;
  if (branchId) attendancePayload.branch_id = branchId;

  await safeWriteAttendance(targetUser, selectedDateStr, attendancePayload);

  return { ok: true, session: openSess ? openSess[0] : null };
}

export async function submitAttendanceCorrection(
  _targetTable: 'attendance' | 'attendance_sessions',
  targetId: string,
  _reason: string,
  updates: Record<string, any>,
  targetDate?: string
): Promise<{ ok: boolean; updated: any }> {
  const { userId: currentUserId, orgId, branchId } = await getTenantContext();
  const selectedDateStr = targetDate || new Date().toISOString().substring(0, 10);
  const reqUpdates = { ...updates, is_manually_corrected: true };

  const payload: Record<string, any> = {
    marked_by_user_id: currentUserId || targetId,
    ...reqUpdates,
  };
  if (orgId) payload.org_id = orgId;
  if (branchId) payload.branch_id = branchId;

  const res = await safeWriteAttendance(targetId, selectedDateStr, payload);
  return { ok: true, updated: res };
}

export async function quickMarkStatus(userId: string, status: 'present' | 'absent' | 'half_day' | 'on_leave' | 'holiday' | 'week_off', targetDate?: string): Promise<void> {
  const { userId: currentUserId, orgId, branchId } = await getTenantContext();
  const selectedDateStr = targetDate || new Date().toISOString().substring(0, 10);

  const payload: Record<string, any> = {
    status: status,
    marked_by_user_id: currentUserId || userId,
  };
  if (orgId) payload.org_id = orgId;
  if (branchId) payload.branch_id = branchId;

  await safeWriteAttendance(userId, selectedDateStr, payload);
}

export async function fetchLeaveTypes(): Promise<{ ok: boolean; leave_types: any[] }> {
  const { orgId } = await getTenantContext();
  let query = supabase.from('leave_types').select('*');
  if (orgId) query = query.eq('org_id', orgId);
  const { data } = await query;
  return {
    ok: true,
    leave_types: data || [
      { id: 'lt_casual', name: 'Casual Leave', is_paid: true },
      { id: 'lt_sick', name: 'Sick Leave', is_paid: true },
    ],
  };
}

export async function fetchLeaveRequests(): Promise<{ ok: boolean; leave_requests: any[] }> {
  const { branchId } = await getTenantContext();
  let query = supabase.from('leave_requests').select('*, leave_types(name)').order('created_at', { ascending: false });
  if (branchId) query = query.eq('branch_id', branchId);
  const { data } = await query;
  return { ok: true, leave_requests: data || [] };
}

export async function createLeaveRequest(payload: { leave_type_id: string; start_date: string; end_date: string; reason?: string }): Promise<{ ok: boolean; request: any }> {
  const { userId, orgId, branchId } = await getTenantContext();
  const reqPayload: Record<string, any> = {
    ...payload,
    user_id: userId,
    status: 'pending',
  };
  if (orgId) reqPayload.org_id = orgId;
  if (branchId) reqPayload.branch_id = branchId;

  const { data, error } = await supabase
    .from('leave_requests')
    .insert([reqPayload])
    .select();
  if (error) throw new Error(error.message);
  return { ok: true, request: data[0] };
}

export async function updateLeaveRequestStatus(requestId: string, status: 'approved' | 'rejected'): Promise<{ ok: boolean; request: any }> {
  const { userId } = await getTenantContext();
  const { data, error } = await supabase
    .from('leave_requests')
    .update({ status, approved_by: userId })
    .eq('id', requestId)
    .select();
  if (error) throw new Error(error.message);
  return { ok: true, request: data[0] };
}

export async function fetchHolidays(): Promise<any[]> {
  const { orgId } = await getTenantContext();
  let query = supabase.from('holidays').select('*').order('holiday_date', { ascending: true });
  if (orgId) query = query.eq('org_id', orgId);
  const { data } = await query;
  return data || [];
}

export async function addHoliday(holiday_date: string, name: string): Promise<any> {
  const { orgId, branchId } = await getTenantContext();
  const payload: Record<string, any> = {
    holiday_date,
    name,
    is_recurring_yearly: true,
  };
  if (orgId) payload.org_id = orgId;
  if (branchId) payload.branch_id = branchId;

  const { data, error } = await supabase
    .from('holidays')
    .insert([payload])
    .select();
  if (error) throw new Error(error.message);
  return data[0];
}

export async function deleteHoliday(id: string): Promise<void> {
  const { error } = await supabase.from('holidays').delete().eq('id', id);
  if (error) throw new Error(error.message);
}
