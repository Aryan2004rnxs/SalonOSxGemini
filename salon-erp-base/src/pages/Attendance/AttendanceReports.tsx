import React, { useEffect, useState } from 'react';
import { fetchFloorRoster } from '../../api/attendance';
import type { RosterMember } from '../../types/attendance';
import { exportToCSV } from '../../utils/export';

function formatISTTime(isoStr: string | null): string {
  if (!isoStr) return '--';
  try {
    const d = new Date(isoStr);
    return d.toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZone: 'Asia/Kolkata',
    });
  } catch {
    return '--';
  }
}

function formatMinutes(mins: number): string {
  if (mins <= 0) return '0 mins';
  if (mins < 60) return `${mins} mins`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (remMins === 0) return `${hrs} ${hrs === 1 ? 'hr' : 'hrs'}`;
  return `${hrs} ${hrs === 1 ? 'hr' : 'hrs'} ${remMins} mins`;
}

export const AttendanceReports: React.FC = () => {
  const todayISO = new Date().toISOString().substring(0, 10);
  const [selectedDate, setSelectedDate] = useState<string>(todayISO);
  const [roster, setRoster] = useState<RosterMember[]>([]);
  const [loading, setLoading] = useState<boolean>(false);

  const loadData = async (dStr: string) => {
    setLoading(true);
    try {
      const res = await fetchFloorRoster(dStr);
      setRoster(res.roster || []);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData(selectedDate);
  }, [selectedDate]);

  const handlePrevDay = () => {
    const d = new Date(selectedDate);
    d.setDate(d.getDate() - 1);
    setSelectedDate(d.toISOString().substring(0, 10));
  };

  const handleNextDay = () => {
    const d = new Date(selectedDate);
    d.setDate(d.getDate() + 1);
    const nextStr = d.toISOString().substring(0, 10);
    if (nextStr <= todayISO) {
      setSelectedDate(nextStr);
    }
  };

  const totalStaff = roster.length;
  const presentCount = roster.filter((r) => r.status === 'present' || r.badge === 'IN').length;
  const absentCount = roster.filter((r) => r.status === 'absent').length;
  const lateCount = roster.filter((r) => r.is_late || (r.late_by_minutes && r.late_by_minutes > 0)).length;

  const handleExport = () => {
    const headers = ['Date', 'Staff Name', 'Role', 'Status', 'First In (IST)', 'Last Out (IST)', 'Is Late', 'Late Duration'];
    const rows = roster.map((r) => [
      selectedDate,
      r.display_name,
      r.role,
      r.status,
      formatISTTime(r.first_in_time),
      formatISTTime(r.last_out_time),
      r.is_late ? 'YES' : 'NO',
      formatMinutes(r.late_by_minutes || 0),
    ]);
    exportToCSV(`Attendance_Report_IST_${selectedDate}.csv`, headers, rows);
  };

  return (
    <div className="space-y-6">
      <div className="att-section-header" style={{ flexWrap: 'wrap', gap: '1rem' }}>
        <div>
          <h1 className="att-h1">Attendance Analytics & Reports (IST)</h1>
          <p className="att-subtext">Summary statistics & CSV report export for {selectedDate}</p>
        </div>

        {/* Controls */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', backgroundColor: 'var(--bg-secondary)', padding: '0.4rem 0.75rem', borderRadius: 'var(--radius-lg)', border: '1px solid var(--border-color)' }}>
            <button onClick={handlePrevDay} className="att-btn att-btn-secondary att-btn-sm">
              ◀ Prev
            </button>
            
            <input
              type="date"
              max={todayISO}
              value={selectedDate}
              onChange={(e) => e.target.value && setSelectedDate(e.target.value)}
              style={{
                padding: '0.3rem 0.5rem',
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--border-color)',
                backgroundColor: 'var(--bg-primary)',
                color: 'var(--text-primary)',
                fontWeight: 600,
                fontSize: '0.875rem'
              }}
            />

            <button
              onClick={handleNextDay}
              disabled={selectedDate >= todayISO}
              className="att-btn att-btn-secondary att-btn-sm"
            >
              Next ▶
            </button>
          </div>

          <button onClick={handleExport} className="att-btn att-btn-emerald">
            ⬇ Export CSV Report
          </button>
        </div>
      </div>

      {/* Stats Overview Grid */}
      <div className="att-stats-grid">
        <div className="att-stat-card">
          <div className="att-stat-lbl">Total Staff Assigned</div>
          <div className="att-stat-val">{totalStaff}</div>
        </div>

        <div className="att-stat-card">
          <div className="att-stat-lbl" style={{ color: '#10b981' }}>Present ({selectedDate})</div>
          <div className="att-stat-val" style={{ color: '#10b981' }}>{presentCount}</div>
        </div>

        <div className="att-stat-card">
          <div className="att-stat-lbl" style={{ color: '#ef4444' }}>Absent ({selectedDate})</div>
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
              <th className="att-th">First In (IST)</th>
              <th className="att-th">Last Out (IST)</th>
              <th className="att-th">Punctuality Info</th>
            </tr>
          </thead>
          <tbody>
            {roster.map((m) => (
              <tr key={m.user_id} className="att-tr">
                <td className="att-td" style={{ fontWeight: 600 }}>{m.display_name}</td>
                <td className="att-td" style={{ color: 'var(--text-secondary)' }}>{m.role}</td>
                <td className="att-td" style={{ textTransform: 'uppercase', fontSize: '0.75rem', fontWeight: 600 }}>{m.status}</td>
                <td className="att-td" style={{ fontFamily: 'monospace', fontSize: '0.75rem' }}>{formatISTTime(m.first_in_time)}</td>
                <td className="att-td" style={{ fontFamily: 'monospace', fontSize: '0.75rem' }}>{formatISTTime(m.last_out_time)}</td>
                <td className="att-td">
                  {m.is_late || (m.late_by_minutes && m.late_by_minutes > 0) ? (
                    <span style={{ color: '#ef4444', fontWeight: 600, fontSize: '0.75rem' }}>Late by {formatMinutes(m.late_by_minutes || 0)}</span>
                  ) : (
                    <span style={{ color: '#10b981', fontWeight: 600, fontSize: '0.75rem' }}>✓ On Time</span>
                  )}
                </td>
              </tr>
            ))}

            {roster.length === 0 && !loading && (
              <tr>
                <td colSpan={6} style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-tertiary)' }}>
                  No attendance records found for {selectedDate}.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
