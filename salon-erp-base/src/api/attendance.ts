import { AttendanceSettings, RosterMember, AttendanceRecord } from '../types/attendance';

const API_BASE = import.meta.env.VITE_ORCHESTRATOR_URL || 'http://localhost:8000';

async function getAuthHeader(): Promise<Record<string, string>> {
  const token = localStorage.getItem('supabase.auth.token') || localStorage.getItem('token') || '';
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function fetchTodayRoster(): Promise<{ ok: boolean; date: string; roster: RosterMember[] }> {
  const headers = await getAuthHeader();
  const res = await fetch(`${API_BASE}/api/attendance/today`, { headers });
  if (!res.ok) {
    throw new Error(`Failed to fetch today roster (${res.status})`);
  }
  return res.json();
}

export async function fetchAttendanceSettings(): Promise<{ ok: boolean; settings: AttendanceSettings }> {
  const headers = await getAuthHeader();
  const res = await fetch(`${API_BASE}/api/attendance/settings`, { headers });
  if (!res.ok) {
    throw new Error(`Failed to fetch attendance settings (${res.status})`);
  }
  return res.json();
}

export async function updateAttendanceSettings(settings: Partial<AttendanceSettings>): Promise<{ ok: boolean; settings: AttendanceSettings }> {
  const headers = await getAuthHeader();
  const res = await fetch(`${API_BASE}/api/attendance/settings`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || `Failed to update attendance settings (${res.status})`);
  }
  return res.json();
}

export async function checkInStaff(
  userId?: string,
  isManual = false,
  extra?: { in_photo_url?: string; in_lat?: number; in_lng?: number }
): Promise<{ ok: boolean; session: any }> {
  const headers = await getAuthHeader();
  const res = await fetch(`${API_BASE}/api/attendance/checkin`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      user_id: userId,
      in_method: isManual ? 'manual' : 'self',
      ...extra,
    }),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || `Check-in failed (${res.status})`);
  }
  return res.json();
}

export async function checkOutStaff(
  userId?: string,
  isManual = false,
  extra?: { out_photo_url?: string; out_lat?: number; out_lng?: number }
): Promise<{ ok: boolean; session: any }> {
  const headers = await getAuthHeader();
  const res = await fetch(`${API_BASE}/api/attendance/checkout`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      user_id: userId,
      out_method: isManual ? 'manual' : 'self',
      ...extra,
    }),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || `Check-out failed (${res.status})`);
  }
  return res.json();
}

export async function submitAttendanceCorrection(
  targetTable: 'attendance' | 'attendance_sessions',
  targetId: string,
  reason: string,
  updates: Record<string, any>
): Promise<{ ok: boolean; updated: any }> {
  const headers = await getAuthHeader();
  const res = await fetch(`${API_BASE}/api/attendance/correct`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target_table: targetTable,
      target_id: targetId,
      reason,
      updates,
    }),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || `Correction failed (${res.status})`);
  }
  return res.json();
}

export async function fetchLeaveTypes(): Promise<{ ok: boolean; leave_types: any[] }> {
  const headers = await getAuthHeader();
  const res = await fetch(`${API_BASE}/api/attendance/leave-types`, { headers });
  if (!res.ok) return { ok: false, leave_types: [] };
  return res.json();
}

export async function fetchLeaveRequests(): Promise<{ ok: boolean; leave_requests: any[] }> {
  const headers = await getAuthHeader();
  const res = await fetch(`${API_BASE}/api/attendance/leave-requests`, { headers });
  if (!res.ok) return { ok: false, leave_requests: [] };
  return res.json();
}

export async function createLeaveRequest(payload: {
  leave_type_id: string;
  start_date: string;
  end_date: string;
  reason?: string;
}): Promise<{ ok: boolean; request: any }> {
  const headers = await getAuthHeader();
  const res = await fetch(`${API_BASE}/api/attendance/leave-requests`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || `Leave application failed (${res.status})`);
  }
  return res.json();
}

export async function updateLeaveRequestStatus(
  requestId: string,
  status: 'approved' | 'rejected'
): Promise<{ ok: boolean; request: any }> {
  const headers = await getAuthHeader();
  const res = await fetch(`${API_BASE}/api/attendance/leave-requests/${requestId}/status`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || `Updating status failed (${res.status})`);
  }
  return res.json();
}
