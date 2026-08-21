import { supabase } from '../lib/supabase';
import type { AttendanceSettings, RosterMember } from '../types/attendance';

export async function fetchTodayRoster(): Promise<{ ok: boolean; date: string; roster: RosterMember[] }> {
  const todayStr = new Date().toISOString().substring(0, 10);

  // 1. Fetch settings for shift times & grace period
  const { data: setRows } = await supabase
    .from('attendance_settings')
    .select('*')
    .eq('is_active', true)
    .limit(1);

  const settings = setRows && setRows[0] ? setRows[0] : {
    shift_start: '10:00',
    grace_period_minutes: 15,
  };

  // 2. Fetch memberships for org staff members
  const { data: mems, error: memErr } = await supabase
    .from('memberships')
    .select('user_id, role, is_active, users(id, full_name, phone_number)')
    .eq('is_active', true);

  if (memErr) {
    console.error('Error fetching memberships:', memErr);
  }

  // 3. Deduplicate by user_id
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
    return { ok: true, date: todayStr, roster: [] };
  }

  // 4. Fetch today's daily attendance rollups
  const { data: attRows } = await supabase
    .from('attendance')
    .select('*')
    .eq('attendance_date', todayStr)
    .in('user_id', userIds);

  const attMap = new Map<string, any>();
  if (attRows) {
    for (const a of attRows) {
      attMap.set(a.user_id, a);
    }
  }

  // 5. Fetch open sessions
  const { data: sessionRows } = await supabase
    .from('attendance_sessions')
    .select('*')
    .eq('attendance_date', todayStr)
    .is('out_time', null);

  const openSessionMap = new Map<string, any>();
  if (sessionRows) {
    for (const s of sessionRows) {
      openSessionMap.set(s.user_id, s);
    }
  }

  // 6. Build roster array
  const roster: RosterMember[] = [];
  for (const [uId, uInfo] of userMap.entries()) {
    const att = attMap.get(uId) || {};
    const openSess = openSessionMap.get(uId);

    let status = att.status || 'pending';
    let badge = 'NOT_IN';
    let statusText = 'Not checked in';

    if (openSess) {
      badge = 'IN';
      const inTimeFormatted = openSess.in_time ? new Date(openSess.in_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      statusText = `In since ${inTimeFormatted}`;
      status = 'present';
    } else if (att.status) {
      status = att.status;
      badge = att.status.toUpperCase();
      statusText = att.status.replace('_', ' ').toUpperCase();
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
      is_late: att.is_late || false,
      late_by_minutes: att.late_by_minutes || 0,
      total_worked_minutes: att.total_worked_minutes || 0,
      open_session_id: openSess ? openSess.id : null,
      shift_start: settings.shift_start || '10:00',
      grace_period_minutes: settings.grace_period_minutes || 15,
    });

  }

  return { ok: true, date: todayStr, roster };
}

export async function fetchAttendanceSettings(): Promise<{ ok: boolean; settings: AttendanceSettings }> {
  const { data } = await supabase
    .from('attendance_settings')
    .select('*')
    .eq('is_active', true)
    .limit(1);

  if (data && data.length > 0) {
    return { ok: true, settings: data[0] as AttendanceSettings };
  }

  return {
    ok: true,
    settings: {
      shift_name: 'Default Shift',
      shift_start: '10:00',
      shift_end: '20:00',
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
    },
  };
}

export async function updateAttendanceSettings(settings: Partial<AttendanceSettings>): Promise<{ ok: boolean; settings: AttendanceSettings }> {
  const { data: existing } = await supabase.from('attendance_settings').select('id').limit(1);

  let resData;
  if (existing && existing.length > 0) {
    const { data, error } = await supabase
      .from('attendance_settings')
      .update(settings)
      .eq('id', existing[0].id)
      .select();
    if (error) throw new Error(error.message);
    resData = data[0];
  } else {
    const { data, error } = await supabase
      .from('attendance_settings')
      .insert([settings])
      .select();
    if (error) throw new Error(error.message);
    resData = data[0];
  }

  return { ok: true, settings: resData as AttendanceSettings };
}

export async function checkInStaff(
  userId?: string,
  isManual = false,
  extra?: { in_photo_url?: string; in_lat?: number; in_lng?: number }
): Promise<{ ok: boolean; session: any }> {
  const targetUser = userId || (await supabase.auth.getUser()).data.user?.id;
  if (!targetUser) throw new Error('User context missing');

  const todayStr = new Date().toISOString().substring(0, 10);
  const nowIso = new Date().toISOString();

  // 1. Insert session
  const { data: sess, error: sessErr } = await supabase
    .from('attendance_sessions')
    .insert([{
      user_id: targetUser,
      attendance_date: todayStr,
      in_time: nowIso,
      in_method: isManual ? 'manual' : 'self',
      in_photo_url: extra?.in_photo_url,
      in_lat: extra?.in_lat,
      in_lng: extra?.in_lng,
    }])
    .select();

  if (sessErr) {
    throw new Error(sessErr.message);
  }

  // 2. Upsert daily attendance record
  const { data: existingAtt } = await supabase
    .from('attendance')
    .select('first_in_time')
    .eq('user_id', targetUser)
    .eq('attendance_date', todayStr)
    .limit(1);

  const firstIn = existingAtt && existingAtt[0]?.first_in_time ? existingAtt[0].first_in_time : nowIso;

  await supabase
    .from('attendance')
    .upsert({
      user_id: targetUser,
      attendance_date: todayStr,
      status: 'present',
      first_in_time: firstIn,
    }, { onConflict: 'user_id,attendance_date' });

  return { ok: true, session: sess ? sess[0] : null };
}

export async function checkOutStaff(
  userId?: string,
  isManual = false,
  extra?: { out_photo_url?: string; out_lat?: number; out_lng?: number }
): Promise<{ ok: boolean; session: any }> {
  const targetUser = userId || (await supabase.auth.getUser()).data.user?.id;
  if (!targetUser) throw new Error('User context missing');

  const todayStr = new Date().toISOString().substring(0, 10);
  const nowIso = new Date().toISOString();

  // Find open session
  const { data: openSess } = await supabase
    .from('attendance_sessions')
    .select('*')
    .eq('user_id', targetUser)
    .is('out_time', null)
    .limit(1);

  if (openSess && openSess.length > 0) {
    const s = openSess[0];
    const duration = Math.max(1, Math.round((new Date(nowIso).getTime() - new Date(s.in_time).getTime()) / 60000));

    await supabase
      .from('attendance_sessions')
      .update({
        out_time: nowIso,
        out_method: isManual ? 'manual' : 'self',
        out_photo_url: extra?.out_photo_url,
        out_lat: extra?.out_lat,
        out_lng: extra?.out_lng,
        duration_minutes: duration,
      })
      .eq('id', s.id);
  }

  // Update daily attendance last_out_time
  await supabase
    .from('attendance')
    .upsert({
      user_id: targetUser,
      attendance_date: todayStr,
      last_out_time: nowIso,
    }, { onConflict: 'user_id,attendance_date' });

  return { ok: true, session: openSess ? openSess[0] : null };
}

export async function submitAttendanceCorrection(
  _targetTable: 'attendance' | 'attendance_sessions',
  targetId: string,
  _reason: string,
  updates: Record<string, any>
): Promise<{ ok: boolean; updated: any }> {

  const todayStr = new Date().toISOString().substring(0, 10);
  const reqUpdates = { ...updates, is_manually_corrected: true };

  // Update attendance table by user_id & date if targetTable is attendance
  const { data, error } = await supabase
    .from('attendance')
    .upsert({
      user_id: targetId,
      attendance_date: todayStr,
      ...reqUpdates,
    }, { onConflict: 'user_id,attendance_date' })
    .select();

  if (error) throw new Error(error.message);
  return { ok: true, updated: data ? data[0] : null };
}

export async function quickMarkStatus(userId: string, status: 'present' | 'absent' | 'half_day' | 'on_leave' | 'holiday' | 'week_off'): Promise<void> {
  const todayStr = new Date().toISOString().substring(0, 10);
  const { error } = await supabase
    .from('attendance')
    .upsert({
      user_id: userId,
      attendance_date: todayStr,
      status: status,
    }, { onConflict: 'user_id,attendance_date' });

  if (error) throw new Error(error.message);
}

export async function fetchLeaveTypes(): Promise<{ ok: boolean; leave_types: any[] }> {
  const { data } = await supabase.from('leave_types').select('*');
  return {
    ok: true,
    leave_types: data || [
      { id: 'lt_casual', name: 'Casual Leave', is_paid: true },
      { id: 'lt_sick', name: 'Sick Leave', is_paid: true },
    ],
  };
}

export async function fetchLeaveRequests(): Promise<{ ok: boolean; leave_requests: any[] }> {
  const { data } = await supabase.from('leave_requests').select('*, leave_types(name)').order('created_at', { ascending: false });
  return { ok: true, leave_requests: data || [] };
}

export async function createLeaveRequest(payload: { leave_type_id: string; start_date: string; end_date: string; reason?: string }): Promise<{ ok: boolean; request: any }> {
  const user = (await supabase.auth.getUser()).data.user;
  const { data, error } = await supabase
    .from('leave_requests')
    .insert([{ ...payload, user_id: user?.id, status: 'pending' }])
    .select();
  if (error) throw new Error(error.message);
  return { ok: true, request: data[0] };
}

export async function updateLeaveRequestStatus(requestId: string, status: 'approved' | 'rejected'): Promise<{ ok: boolean; request: any }> {
  const { data, error } = await supabase
    .from('leave_requests')
    .update({ status })
    .eq('id', requestId)
    .select();
  if (error) throw new Error(error.message);
  return { ok: true, request: data[0] };
}

export async function fetchHolidays(): Promise<any[]> {
  const { data } = await supabase.from('holidays').select('*').order('holiday_date', { ascending: true });
  return data || [];
}

export async function addHoliday(holiday_date: string, name: string): Promise<any> {
  const { data, error } = await supabase.from('holidays').insert([{ holiday_date, name, is_recurring_yearly: true }]).select();
  if (error) throw new Error(error.message);
  return data[0];
}

export async function deleteHoliday(id: string): Promise<void> {
  const { error } = await supabase.from('holidays').delete().eq('id', id);
  if (error) throw new Error(error.message);
}
