import React, { useEffect, useState } from 'react';
import { fetchTodayRoster, checkInStaff, checkOutStaff, submitAttendanceCorrection } from '../../api/attendance';
import type { RosterMember } from '../../types/attendance';
import { LiveStatusBadge } from '../../components/attendance/LiveStatusBadge';
import { supabase } from '../../lib/supabase';

export const AttendanceDashboard: React.FC = () => {
  const [roster, setRoster] = useState<RosterMember[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [dateStr, setDateStr] = useState<string>('');
  const [correctingMember, setCorrectingMember] = useState<RosterMember | null>(null);
  const [correctionReason, setCorrectionReason] = useState<string>('');
  const [newStatus, setNewStatus] = useState<string>('present');
  const [submittingCorrection, setSubmittingCorrection] = useState<boolean>(false);
  const [actionLoading, setActionLoading] = useState<string | null>(null);

  const loadRoster = async () => {
    setLoading(true);
    try {
      const res = await fetchTodayRoster();
      if (res.roster && res.roster.length > 0) {
        setRoster(res.roster);
        setDateStr(res.date);
      } else {
        // Fallback: Query memberships table directly via Supabase client
        const { data: mems } = await supabase
          .from('memberships')
          .select('user_id, role, users(id, full_name, phone_number)')
          .eq('is_active', true);

        if (mems && mems.length > 0) {
          const fallbackRoster: RosterMember[] = mems.map((m: any) => ({
            user_id: m.user_id,
            display_name: m.users?.full_name || 'Staff',
            role: m.role || 'STAFF',
            status: 'pending',
            badge: 'NOT_IN',
            status_text: 'Not checked in',
            first_in_time: null,
            last_out_time: null,
            is_late: false,
            late_by_minutes: 0,
          }));
          setRoster(fallbackRoster);
          setDateStr(new Date().toISOString().substring(0, 10));
        } else {
          setRoster([]);
        }
      }
    } catch (err: any) {
      console.error('Failed to load roster:', err);
      // Extra fallback attempt on error
      const { data: mems } = await supabase
        .from('memberships')
        .select('user_id, role, users(id, full_name, phone_number)')
        .eq('is_active', true);

      if (mems && mems.length > 0) {
        const fallbackRoster: RosterMember[] = mems.map((m: any) => ({
          user_id: m.user_id,
          display_name: m.users?.full_name || 'Staff',
          role: m.role || 'STAFF',
          status: 'pending',
          badge: 'NOT_IN',
          status_text: 'Not checked in',
          first_in_time: null,
          last_out_time: null,
          is_late: false,
          late_by_minutes: 0,
        }));
        setRoster(fallbackRoster);
        setDateStr(new Date().toISOString().substring(0, 10));
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadRoster();
  }, []);

  const handleProxyCheckIn = async (user: RosterMember) => {
    setActionLoading(user.user_id);
    try {
      await checkInStaff(user.user_id, true);
      await loadRoster();
    } catch (err: any) {
      alert(err.message || 'Check-in failed');
    } finally {
      setActionLoading(null);
    }
  };

  const handleProxyCheckOut = async (user: RosterMember) => {
    setActionLoading(user.user_id);
    try {
      await checkOutStaff(user.user_id, true);
      await loadRoster();
    } catch (err: any) {
      alert(err.message || 'Check-out failed');
    } finally {
      setActionLoading(null);
    }
  };

  const handleCorrectionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!correctingMember || !correctionReason.trim()) return;
    setSubmittingCorrection(true);
    try {
      await submitAttendanceCorrection('attendance', correctingMember.user_id, correctionReason.trim(), {
        status: newStatus,
      });
      setCorrectingMember(null);
      setCorrectionReason('');
      await loadRoster();
    } catch (err: any) {
      alert(err.message || 'Correction failed');
    } finally {
      setSubmittingCorrection(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="att-section-header">
        <div>
          <h1 className="att-h1">Today Floor Roster</h1>
          <p className="att-subtext">Real-time attendance & proxy marking for {dateStr || 'Today'}</p>
        </div>
        <button onClick={loadRoster} className="att-btn att-btn-secondary">
          Refresh Roster
        </button>
      </div>

      {/* Roster Table */}
      <div className="att-table-box">
        <table className="att-table">
          <thead>
            <tr>
              <th className="att-th">Staff Member</th>
              <th className="att-th">Role</th>
              <th className="att-th">Status</th>
              <th className="att-th">First In / Last Out</th>
              <th className="att-th">Late Info</th>
              <th className="att-th" style={{ textAlign: 'right' }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {roster.map((member) => (
              <tr key={member.user_id} className="att-tr">
                <td className="att-td" style={{ fontWeight: 600 }}>{member.display_name}</td>
                <td className="att-td" style={{ color: 'var(--text-secondary)' }}>{member.role}</td>
                <td className="att-td">
                  <LiveStatusBadge status={member.status} badgeText={member.status_text} />
                </td>
                <td className="att-td" style={{ fontFamily: 'monospace', fontSize: '0.75rem' }}>
                  {member.first_in_time ? `${member.first_in_time.substring(11, 16)}` : '--'}
                  {member.last_out_time ? ` - ${member.last_out_time.substring(11, 16)}` : ''}
                </td>
                <td className="att-td">
                  {member.is_late ? (
                    <span style={{ color: '#ef4444', fontWeight: 600, fontSize: '0.75rem' }}>
                      Late ({member.late_by_minutes}m)
                    </span>
                  ) : (
                    <span style={{ color: 'var(--text-tertiary)', fontSize: '0.75rem' }}>On Time</span>
                  )}
                </td>
                <td className="att-td" style={{ textAlign: 'right' }}>
                  <div style={{ display: 'flex', gap: '0.375rem', justifyContent: 'flex-end' }}>
                    {member.badge === 'IN' ? (
                      <button
                        onClick={() => handleProxyCheckOut(member)}
                        disabled={actionLoading === member.user_id}
                        className="att-btn att-btn-danger att-btn-sm"
                      >
                        Check Out
                      </button>
                    ) : (
                      <button
                        onClick={() => handleProxyCheckIn(member)}
                        disabled={actionLoading === member.user_id}
                        className="att-btn att-btn-emerald att-btn-sm"
                      >
                        Check In
                      </button>
                    )}
                    <button
                      onClick={() => {
                        setCorrectingMember(member);
                        setNewStatus(member.status || 'present');
                      }}
                      className="att-btn att-btn-secondary att-btn-sm"
                    >
                      Correct
                    </button>
                  </div>
                </td>
              </tr>
            ))}

            {roster.length === 0 && !loading && (
              <tr>
                <td colSpan={6} style={{ textAlign: 'center', padding: '2.5rem', color: 'var(--text-tertiary)' }}>
                  No staff members assigned to this branch yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Correction Modal */}
      {correctingMember && (
        <div className="att-modal-backdrop">
          <form onSubmit={handleCorrectionSubmit} className="att-modal-box">
            <h3 style={{ fontSize: '1.125rem', fontWeight: 700, marginBottom: '1rem' }}>
              Attendance Correction for {correctingMember.display_name}
            </h3>

            <div className="att-form-group">
              <label className="att-label">New Attendance Status</label>
              <select
                value={newStatus}
                onChange={(e) => setNewStatus(e.target.value)}
                className="att-select"
              >
                <option value="present">Present</option>
                <option value="absent">Absent</option>
                <option value="half_day">Half Day</option>
                <option value="on_leave">On Leave</option>
                <option value="week_off">Week Off</option>
                <option value="holiday">Holiday</option>
              </select>
            </div>

            <div className="att-form-group">
              <label className="att-label">Reason for Correction (Required for Audit Log)</label>
              <textarea
                value={correctionReason}
                onChange={(e) => setCorrectionReason(e.target.value)}
                required
                rows={3}
                placeholder="State why this record is being updated..."
                className="att-textarea"
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '1rem' }}>
              <button
                type="button"
                onClick={() => setCorrectingMember(null)}
                className="att-btn att-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submittingCorrection || !correctionReason.trim()}
                className="att-btn att-btn-primary"
              >
                {submittingCorrection ? 'Saving...' : 'Apply Correction'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
