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

function getPunctualityAndStatus(
  firstIn: string | null,
  lastOut: string | null,
  currentStatus: string,
  shiftStart = '10:00',
  shiftEnd = '19:00',
  graceMins = 15,
  isPastDate = false
) {
  const now = new Date();
  
  if (!firstIn) {
    if (isPastDate) {
      return {
        effectiveStatus: currentStatus === 'pending' ? 'absent' : currentStatus,
        lateText: 'Absent (No Show)',
        isLate: false,
        earlyText: '',
        isEarly: false,
      };
    }

    const [sH, sM] = shiftStart.split(':').map(Number);
    const cutoff = new Date();
    cutoff.setHours(sH, sM + graceMins, 0, 0);

    if (now > cutoff && currentStatus === 'pending') {
      return {
        effectiveStatus: 'absent',
        lateText: 'Auto Absent (No Show)',
        isLate: false,
        earlyText: '',
        isEarly: false,
      };
    }
    return {
      effectiveStatus: currentStatus,
      lateText: 'Not Checked In',
      isLate: false,
      earlyText: '',
      isEarly: false,
    };
  }

  // Calculate Late Arrival
  const inDate = new Date(firstIn);
  const [sH, sM] = shiftStart.split(':').map(Number);
  const expectedIn = new Date(inDate);
  expectedIn.setHours(sH, sM + graceMins, 0, 0);

  let isLate = false;
  let lateText = '✓ On Time';
  if (inDate > expectedIn) {
    isLate = true;
    const diffMins = Math.round((inDate.getTime() - expectedIn.getTime()) / 60000);
    lateText = `⚠️ Late by ${formatMinutes(diffMins)}`;
  }

  // Calculate Early Checkout if lastOut is set
  let isEarly = false;
  let earlyText = '';
  if (lastOut && shiftEnd) {
    const outDate = new Date(lastOut);
    const [eH, eM] = shiftEnd.split(':').map(Number);
    const expectedOut = new Date(outDate);
    expectedOut.setHours(eH, eM, 0, 0);

    if (outDate < expectedOut) {
      isEarly = true;
      const earlyMins = Math.round((expectedOut.getTime() - outDate.getTime()) / 60000);
      earlyText = `⚠️ Left ${formatMinutes(earlyMins)} early`;
    }
  }

  return {
    effectiveStatus: 'present',
    isLate,
    lateText,
    isEarly,
    earlyText,
  };
}

export const AttendanceReports: React.FC = () => {
  const todayISO = new Date().toISOString().substring(0, 10);
  const [selectedDate, setSelectedDate] = useState<string>(todayISO);
  const [roster, setRoster] = useState<RosterMember[]>([]);
  const [loading, setLoading] = useState<boolean>(false);

  const isPastDate = selectedDate < todayISO;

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
  const presentCount = roster.filter((r) => r.status === 'present' || r.badge === 'IN' || !!r.first_in_time).length;
  const absentCount = roster.filter((r) => r.status === 'absent' || (!r.first_in_time && isPastDate)).length;
  const lateCount = roster.filter((r) => {
    const p = getPunctualityAndStatus(r.first_in_time || null, r.last_out_time || null, r.status, r.shift_start || '10:00', r.shift_end || '19:00', r.grace_period_minutes || 15, isPastDate);
    return p.isLate;
  }).length;

  const handleExport = () => {
    const headers = ['Date', 'Staff Name', 'Role', 'Status', 'First In (IST)', 'Last Out (IST)', 'Punctuality Info'];
    const rows = roster.map((r) => {
      const p = getPunctualityAndStatus(r.first_in_time || null, r.last_out_time || null, r.status, r.shift_start || '10:00', r.shift_end || '19:00', r.grace_period_minutes || 15, isPastDate);
      return [
        selectedDate,
        r.display_name,
        r.role,
        r.first_in_time ? 'PRESENT' : 'ABSENT',
        formatISTTime(r.first_in_time),
        formatISTTime(r.last_out_time),
        p.lateText,
      ];
    });
    exportToCSV(`Attendance_Report_IST_${selectedDate}.csv`, headers, rows);
  };

  return (
    <div className="space-y-6">
      <div className="att-section-header">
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

      {/* 1. DESKTOP VIEW: Table (> 768px) */}
      <div className="att-desktop-table">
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
              {roster.map((m) => {
                const p = getPunctualityAndStatus(m.first_in_time || null, m.last_out_time || null, m.status, m.shift_start || '10:00', m.shift_end || '19:00', m.grace_period_minutes || 15, isPastDate);
                const isPresent = !!m.first_in_time;
                return (
                  <tr key={m.user_id} className="att-tr">
                    <td className="att-td" style={{ fontWeight: 600 }}>{m.display_name}</td>
                    <td className="att-td" style={{ color: 'var(--text-secondary)' }}>{m.role}</td>
                    <td className="att-td" style={{ textTransform: 'uppercase', fontSize: '0.75rem', fontWeight: 700, color: isPresent ? '#10b981' : '#ef4444' }}>
                      {isPresent ? 'PRESENT' : 'ABSENT'}
                    </td>
                    <td className="att-td" style={{ fontFamily: 'monospace', fontSize: '0.75rem' }}>{formatISTTime(m.first_in_time)}</td>
                    <td className="att-td" style={{ fontFamily: 'monospace', fontSize: '0.75rem' }}>{formatISTTime(m.last_out_time)}</td>
                    <td className="att-td">
                      {p.isLate ? (
                        <span style={{ color: '#ef4444', fontWeight: 700, fontSize: '0.75rem' }}>{p.lateText}</span>
                      ) : isPresent ? (
                        <span style={{ color: '#10b981', fontWeight: 600, fontSize: '0.75rem' }}>✓ On Time</span>
                      ) : (
                        <span style={{ color: 'var(--text-tertiary)', fontSize: '0.75rem' }}>--</span>
                      )}
                    </td>
                  </tr>
                );
              })}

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

      {/* 2. MOBILE VIEW: Mobile Native Cards (< 768px) */}
      <div className="att-mobile-cards">
        {roster.map((m) => {
          const p = getPunctualityAndStatus(m.first_in_time || null, m.last_out_time || null, m.status, m.shift_start || '10:00', m.shift_end || '19:00', m.grace_period_minutes || 15, isPastDate);
          const isPresent = !!m.first_in_time;
          return (
            <div key={m.user_id} className="att-mobile-card">
              <div className="att-mobile-card-header">
                <div>
                  <div className="att-mobile-staff-name">{m.display_name}</div>
                  <div className="att-mobile-staff-role">{m.role}</div>
                </div>
                <span className={`att-badge-${isPresent ? 'in' : 'absent'}`}>
                  {isPresent ? 'PRESENT' : 'ABSENT'}
                </span>
              </div>

              <div className="att-mobile-card-body">
                <div className="att-mobile-info-row">
                  <span className="att-mobile-lbl">First In (IST):</span>
                  <span style={{ fontFamily: 'monospace', fontWeight: 600 }}>{formatISTTime(m.first_in_time)}</span>
                </div>

                <div className="att-mobile-info-row">
                  <span className="att-mobile-lbl">Last Out (IST):</span>
                  <span style={{ fontFamily: 'monospace', fontWeight: 600 }}>{formatISTTime(m.last_out_time)}</span>
                </div>

                <div className="att-mobile-info-row">
                  <span className="att-mobile-lbl">Punctuality:</span>
                  {p.isLate ? (
                    <span style={{ color: '#ef4444', fontWeight: 700 }}>{p.lateText}</span>
                  ) : isPresent ? (
                    <span style={{ color: '#10b981', fontWeight: 600 }}>✓ On Time</span>
                  ) : (
                    <span style={{ color: 'var(--text-tertiary)' }}>--</span>
                  )}
                </div>
              </div>
            </div>
          );
        })}

        {roster.length === 0 && !loading && (
          <div style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-tertiary)', background: 'var(--bg-primary)', borderRadius: '0.75rem', border: '1px solid var(--border-color)' }}>
            No attendance records found for {selectedDate}.
          </div>
        )}
      </div>
    </div>
  );
};
