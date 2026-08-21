import React, { useEffect, useState } from 'react';
import { fetchTodayRoster } from '../../api/attendance';
import type { RosterMember } from '../../types/attendance';
import { exportToCSV } from '../../utils/export';

export const AttendanceReports: React.FC = () => {
  const [roster, setRoster] = useState<RosterMember[]>([]);

  useEffect(() => {
    fetchTodayRoster()
      .then((res) => setRoster(res.roster || []))
      .catch((err) => console.error(err));
  }, []);

  const totalStaff = roster.length;
  const presentCount = roster.filter((r) => r.status === 'present' || r.badge === 'IN').length;
  const absentCount = roster.filter((r) => r.status === 'absent').length;
  const lateCount = roster.filter((r) => r.is_late).length;

  const handleExport = () => {
    const headers = ['Staff Name', 'Role', 'Status', 'First In', 'Last Out', 'Is Late', 'Late Minutes'];
    const rows = roster.map((r) => [
      r.display_name,
      r.role,
      r.status,
      r.first_in_time ? r.first_in_time.substring(11, 16) : '--',
      r.last_out_time ? r.last_out_time.substring(11, 16) : '--',
      r.is_late ? 'YES' : 'NO',
      r.late_by_minutes,
    ]);
    exportToCSV(`Attendance_Report_${new Date().toISOString().substring(0, 10)}.csv`, headers, rows);
  };

  return (
    <div className="space-y-6">
      <div className="att-section-header">
        <div>
          <h1 className="att-h1">Attendance Analytics & Reports</h1>
          <p className="att-subtext">Summary statistics & CSV report export</p>
        </div>
        <button onClick={handleExport} className="att-btn att-btn-emerald">
          ⬇ Export CSV Report
        </button>
      </div>

      {/* Stats Overview Grid */}
      <div className="att-stats-grid">
        <div className="att-stat-card">
          <div className="att-stat-lbl">Total Staff Assigned</div>
          <div className="att-stat-val">{totalStaff}</div>
        </div>

        <div className="att-stat-card">
          <div className="att-stat-lbl" style={{ color: '#10b981' }}>Present Today</div>
          <div className="att-stat-val" style={{ color: '#10b981' }}>{presentCount}</div>
        </div>

        <div className="att-stat-card">
          <div className="att-stat-lbl" style={{ color: '#ef4444' }}>Absent Today</div>
          <div className="att-stat-val" style={{ color: '#ef4444' }}>{absentCount}</div>
        </div>

        <div className="att-stat-card">
          <div className="att-stat-lbl" style={{ color: '#f59e0b' }}>Late Markings</div>
          <div className="att-stat-val" style={{ color: '#f59e0b' }}>{lateCount}</div>
        </div>
      </div>

      {/* Summary Table */}
      <div className="att-table-box">
        <table className="att-table">
          <thead>
            <tr>
              <th className="att-th">Staff Member</th>
              <th className="att-th">Role</th>
              <th className="att-th">Status</th>
              <th className="att-th">Punctuality</th>
            </tr>
          </thead>
          <tbody>
            {roster.map((m) => (
              <tr key={m.user_id} className="att-tr">
                <td className="att-td" style={{ fontWeight: 600 }}>{m.display_name}</td>
                <td className="att-td" style={{ color: 'var(--text-secondary)' }}>{m.role}</td>
                <td className="att-td" style={{ textTransform: 'uppercase', fontSize: '0.75rem', fontWeight: 600 }}>{m.status}</td>
                <td className="att-td">
                  {m.is_late ? (
                    <span style={{ color: '#ef4444', fontWeight: 600, fontSize: '0.75rem' }}>Late ({m.late_by_minutes}m)</span>
                  ) : (
                    <span style={{ color: '#10b981', fontWeight: 600, fontSize: '0.75rem' }}>On Time</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
