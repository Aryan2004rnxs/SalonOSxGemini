import React, { useEffect, useState } from 'react';
import { fetchTodayRoster, checkInStaff, checkOutStaff, submitAttendanceCorrection, quickMarkStatus } from '../../api/attendance';
import type { RosterMember } from '../../types/attendance';
import { LiveStatusBadge } from '../../components/attendance/LiveStatusBadge';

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
      setRoster(res.roster || []);
      setDateStr(res.date);
    } catch (err: any) {
      console.error('Failed to load roster:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadRoster();
    const timer = setInterval(() => {
      // Periodic refresh of live durations
      setRoster((prev) => [...prev]);
    }, 60000);
    return () => clearInterval(timer);
  }, []);

  const handleQuickMark = async (userId: string, status: 'present' | 'absent') => {
    setActionLoading(userId);
    try {
      await quickMarkStatus(userId, status);
      await loadRoster();
    } catch (err: any) {
      alert(err.message || 'Failed to update status');
    } finally {
      setActionLoading(null);
    }
  };

  const handleCheckIn = async (user: RosterMember) => {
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

  const handleCheckOut = async (user: RosterMember) => {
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

  const calculateLateDetails = (firstIn: string | null, shiftStart = '10:00', graceMins = 15) => {
    if (!firstIn) return { isLate: false, lateMins: 0, text: 'On Time' };
    const inDate = new Date(firstIn);
    const [sHours, sMins] = shiftStart.split(':').map(Number);
    const expectedTime = new Date(inDate);
    expectedTime.setHours(sHours, sMins + graceMins, 0, 0);

    if (inDate > expectedTime) {
      const diffMins = Math.round((inDate.getTime() - expectedTime.getTime()) / 60000);
      return { isLate: true, lateMins: diffMins, text: `Late by ${diffMins} mins` };
    }
    return { isLate: false, lateMins: 0, text: 'On Time' };
  };

  return (
    <div className="space-y-6">
      <div className="att-section-header">
        <div>
          <h1 className="att-h1">Today Floor Roster</h1>
          <p className="att-subtext">Real-time attendance & 1-tap receptionist marking for {dateStr || 'Today'}</p>
        </div>
        <button onClick={loadRoster} className="att-btn att-btn-secondary">
          🔄 Refresh Roster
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
              <th className="att-th">Check-In / Out Time</th>
              <th className="att-th">Shift & Late Info</th>
              <th className="att-th" style={{ textAlign: 'right' }}>Fast 1-Tap Marking</th>
            </tr>
          </thead>
          <tbody>
            {roster.map((member) => {
              const lateInfo = calculateLateDetails(member.first_in_time || null, member.shift_start || '10:00', member.grace_period_minutes || 15);
              const isCurrentlyIn = member.badge === 'IN';

              return (
                <tr key={member.user_id} className="att-tr">
                  <td className="att-td" style={{ fontWeight: 700, fontSize: '0.875rem' }}>
                    {member.display_name}
                  </td>
                  <td className="att-td" style={{ color: 'var(--text-secondary)', fontSize: '0.75rem', fontWeight: 600 }}>
                    {member.role}
                  </td>
                  <td className="att-td">
                    <LiveStatusBadge status={member.status} badgeText={member.status_text} />
                  </td>
                  <td className="att-td" style={{ fontFamily: 'monospace', fontSize: '0.75rem' }}>
                    {member.first_in_time ? (
                      <div>
                        <div>IN: {new Date(member.first_in_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
                        {member.last_out_time && <div>OUT: {new Date(member.last_out_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>}
                      </div>
                    ) : (
                      <span style={{ color: 'var(--text-tertiary)' }}>--</span>
                    )}
                  </td>
                  <td className="att-td">
                    <div style={{ fontSize: '0.75rem' }}>
                      <div style={{ color: 'var(--text-secondary)' }}>Shift: {member.shift_start || '10:00'} AM</div>
                      {lateInfo.isLate ? (
                        <span style={{ color: '#ef4444', fontWeight: 700 }}>⚠️ {lateInfo.text}</span>
                      ) : (
                        <span style={{ color: '#10b981', fontWeight: 600 }}>✓ On Time</span>
                      )}
                    </div>
                  </td>
                  <td className="att-td" style={{ textAlign: 'right' }}>
                    <div style={{ display: 'flex', gap: '0.375rem', justifyContent: 'flex-end', alignItems: 'center' }}>
                      {/* Fast 1-Tap Present Button */}
                      <button
                        onClick={() => handleQuickMark(member.user_id, 'present')}
                        disabled={actionLoading === member.user_id}
                        className="att-btn att-btn-emerald att-btn-sm"
                        title="1-Tap Mark Present"
                      >
                        ✓ Present
                      </button>

                      {/* Fast 1-Tap Absent Button */}
                      <button
                        onClick={() => handleQuickMark(member.user_id, 'absent')}
                        disabled={actionLoading === member.user_id}
                        className="att-btn att-btn-danger att-btn-sm"
                        title="1-Tap Mark Absent"
                      >
                        ✗ Absent
                      </button>

                      {/* Punch In / Out / Break Button */}
                      {isCurrentlyIn ? (
                        <button
                          onClick={() => handleCheckOut(member)}
                          disabled={actionLoading === member.user_id}
                          className="att-btn att-btn-secondary att-btn-sm"
                          style={{ borderColor: '#f59e0b', color: '#d97706' }}
                          title="Punch Out / Break Check-out"
                        >
                          ☕ Punch Out
                        </button>
                      ) : (
                        <button
                          onClick={() => handleCheckIn(member)}
                          disabled={actionLoading === member.user_id}
                          className="att-btn att-btn-secondary att-btn-sm"
                          style={{ borderColor: '#10b981', color: '#059669' }}
                          title="Punch In"
                        >
                          ⏱ Punch In
                        </button>
                      )}

                      <button
                        onClick={() => {
                          setCorrectingMember(member);
                          setNewStatus(member.status || 'present');
                        }}
                        className="att-btn att-btn-secondary att-btn-sm"
                      >
                        Edit
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}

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
