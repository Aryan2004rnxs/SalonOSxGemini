import React, { useEffect, useState } from 'react';
import { fetchTodayRoster, checkInStaff, checkOutStaff, submitAttendanceCorrection } from '../../api/attendance';
import { RosterMember } from '../../types/attendance';
import { LiveStatusBadge } from '../../components/attendance/LiveStatusBadge';

export const AttendanceDashboard: React.FC = () => {
  const [roster, setRoster] = useState<RosterMember[]>([]);
  const [todayDate, setTodayDate] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [actionUserId, setActionUserId] = useState<string | null>(null);
  
  // Correction Modal State
  const [correctionTarget, setCorrectionTarget] = useState<RosterMember | null>(null);
  const [correctionReason, setCorrectionReason] = useState<string>('');
  const [newStatus, setNewStatus] = useState<string>('present');
  const [correcting, setCorrecting] = useState<boolean>(false);

  const loadData = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchTodayRoster();
      setRoster(data.roster || []);
      setTodayDate(data.date || new Date().toISOString().split('T')[0]);
    } catch (err: any) {
      setError(err.message || 'Failed to load today floor roster');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const handleProxyToggle = async (member: RosterMember) => {
    setActionUserId(member.user_id);
    try {
      if (member.badge === 'IN') {
        await checkOutStaff(member.user_id, true);
      } else {
        await checkInStaff(member.user_id, true);
      }
      await loadData();
    } catch (err: any) {
      alert(err.message || 'Action failed');
    } finally {
      setActionUserId(null);
    }
  };

  const handleSaveCorrection = async () => {
    if (!correctionTarget) return;
    if (!correctionReason.trim()) {
      alert('A non-empty correction reason is required for the audit log');
      return;
    }
    setCorrecting(true);
    try {
      await submitAttendanceCorrection(
        'attendance',
        correctionTarget.user_id,
        correctionReason.trim(),
        { status: newStatus }
      );
      setCorrectionTarget(null);
      setCorrectionReason('');
      await loadData();
    } catch (err: any) {
      alert(err.message || 'Correction failed');
    } finally {
      setCorrecting(false);
    }
  };

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-gray-200 pb-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 tracking-tight">Today Floor Roster</h1>
          <p className="text-sm text-gray-500 font-medium">Real-time attendance & proxy marking for {todayDate}</p>
        </div>
        <button
          onClick={loadData}
          disabled={loading}
          className="inline-flex items-center justify-center px-4 py-2 text-sm font-semibold text-gray-700 bg-white border border-gray-300 rounded-lg shadow-sm hover:bg-gray-50 disabled:opacity-50"
        >
          {loading ? 'Refreshing...' : 'Refresh Roster'}
        </button>
      </div>

      {error && (
        <div className="rounded-lg bg-rose-50 border border-rose-200 p-4 text-sm text-rose-700">
          {error}
        </div>
      )}

      {/* Roster Table */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm text-gray-600">
            <thead className="bg-gray-50 text-xs font-semibold text-gray-500 uppercase tracking-wider border-b border-gray-200">
              <tr>
                <th className="px-6 py-3.5">Staff Member</th>
                <th className="px-6 py-3.5">Role</th>
                <th className="px-6 py-3.5">Status</th>
                <th className="px-6 py-3.5">First In / Last Out</th>
                <th className="px-6 py-3.5">Late Info</th>
                <th className="px-6 py-3.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {roster.map((m) => (
                <tr key={m.user_id} className="hover:bg-gray-50/50 transition-colors">
                  <td className="px-6 py-4 font-semibold text-gray-900">{m.display_name}</td>
                  <td className="px-6 py-4 text-gray-500 font-medium">{m.role}</td>
                  <td className="px-6 py-4">
                    <LiveStatusBadge status={m.status} badgeText={m.status_text} />
                  </td>
                  <td className="px-6 py-4 text-xs font-mono text-gray-500">
                    {m.first_in_time ? new Date(m.first_in_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '--:--'}
                    {' / '}
                    {m.last_out_time ? new Date(m.last_out_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '--:--'}
                  </td>
                  <td className="px-6 py-4 text-xs">
                    {m.is_late ? (
                      <span className="text-amber-700 font-medium bg-amber-50 px-2 py-0.5 rounded">
                        Late by {m.late_by_minutes}m
                      </span>
                    ) : (
                      <span className="text-gray-400">On time</span>
                    )}
                  </td>
                  <td className="px-6 py-4 text-right space-x-2">
                    <button
                      onClick={() => handleProxyToggle(m)}
                      disabled={actionUserId === m.user_id}
                      className={`px-3 py-1.5 text-xs font-semibold rounded-lg shadow-sm transition-colors ${
                        m.badge === 'IN'
                          ? 'bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100'
                          : 'bg-emerald-600 text-white hover:bg-emerald-700'
                      }`}
                    >
                      {actionUserId === m.user_id ? 'Saving...' : m.badge === 'IN' ? 'Check Out' : 'Mark In'}
                    </button>
                    <button
                      onClick={() => {
                        setCorrectionTarget(m);
                        setNewStatus(m.status === 'pending' ? 'present' : m.status);
                      }}
                      className="px-2.5 py-1.5 text-xs font-medium text-gray-600 border border-gray-200 rounded-lg hover:bg-gray-50"
                    >
                      Correct
                    </button>
                  </td>
                </tr>
              ))}

              {roster.length === 0 && !loading && (
                <tr>
                  <td colSpan={6} className="px-6 py-8 text-center text-gray-400 text-sm">
                    No staff members assigned to this branch yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Correction Modal */}
      {correctionTarget && (
        <div className="fixed inset-0 bg-black/40 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-xl border border-gray-100 space-y-4">
            <h3 className="text-lg font-bold text-gray-900">Attendance Correction</h3>
            <p className="text-xs text-gray-500">
              Modifying status for <strong className="text-gray-800">{correctionTarget.display_name}</strong>. This action will write an unforgeable record to the audit log.
            </p>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">New Status</label>
                <select
                  value={newStatus}
                  onChange={(e) => setNewStatus(e.target.value)}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                >
                  <option value="present">Present</option>
                  <option value="absent">Absent</option>
                  <option value="half_day">Half Day</option>
                  <option value="on_leave">On Leave</option>
                  <option value="holiday">Holiday</option>
                  <option value="week_off">Week Off</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  Reason for Correction <span className="text-rose-500">*</span>
                </label>
                <textarea
                  value={correctionReason}
                  onChange={(e) => setCorrectionReason(e.target.value)}
                  placeholder="e.g. Staff forgot to check in at reception"
                  rows={3}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-gray-100">
              <button
                onClick={() => setCorrectionTarget(null)}
                className="px-4 py-2 text-xs font-semibold text-gray-600 hover:bg-gray-100 rounded-lg"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveCorrection}
                disabled={correcting || !correctionReason.trim()}
                className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg disabled:opacity-50"
              >
                {correcting ? 'Saving Audit...' : 'Commit Correction'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
