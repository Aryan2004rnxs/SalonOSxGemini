import React, { useEffect, useState } from 'react';
import { fetchAttendanceReportRange } from '../../api/attendance';
import type { StaffRangeReport } from '../../api/attendance';
import { exportToCSV } from '../../utils/export';

function formatISTTime(isoStr: string | null | undefined): string {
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

function formatHoursAndMins(totalMins: number): string {
  if (totalMins <= 0) return '0h 0m';
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hrs === 0) return `${mins}m`;
  if (mins === 0) return `${hrs}h`;
  return `${hrs}h ${mins}m`;
}

type RangePreset = 'today' | 'this_week' | 'this_month' | 'last_month' | 'custom';

function getPresetDates(preset: RangePreset): { startDate: string; endDate: string } {
  const now = new Date();
  const todayISO = now.toISOString().substring(0, 10);

  if (preset === 'today') {
    return { startDate: todayISO, endDate: todayISO };
  } else if (preset === 'this_week') {
    const dayOfWeek = now.getDay();
    const firstDay = new Date(now);
    firstDay.setDate(now.getDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1)); // Monday as start of week
    return { startDate: firstDay.toISOString().substring(0, 10), endDate: todayISO };
  } else if (preset === 'this_month') {
    const firstDay = new Date(now.getFullYear(), now.getMonth(), 1);
    return { startDate: firstDay.toISOString().substring(0, 10), endDate: todayISO };
  } else if (preset === 'last_month') {
    const firstDay = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastDay = new Date(now.getFullYear(), now.getMonth(), 0);
    return { startDate: firstDay.toISOString().substring(0, 10), endDate: lastDay.toISOString().substring(0, 10) };
  }

  return { startDate: todayISO, endDate: todayISO };
}

export const AttendanceReports: React.FC = () => {
  const [preset, setPreset] = useState<RangePreset>('this_month');
  const [startDate, setStartDate] = useState<string>(() => getPresetDates('this_month').startDate);
  const [endDate, setEndDate] = useState<string>(() => getPresetDates('this_month').endDate);
  const [reports, setReports] = useState<StaffRangeReport[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [selectedStaff, setSelectedStaff] = useState<StaffRangeReport | null>(null);

  const loadRangeReport = async (sDate: string, eDate: string) => {
    setLoading(true);
    try {
      const res = await fetchAttendanceReportRange(sDate, eDate);
      setReports(res.staffReports || []);
      if (selectedStaff) {
        const updated = res.staffReports.find((r) => r.user_id === selectedStaff.user_id);
        if (updated) setSelectedStaff(updated);
      }
    } catch (err) {
      console.error('Failed to load range report:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadRangeReport(startDate, endDate);
  }, [startDate, endDate]);

  const handlePresetChange = (newPreset: RangePreset) => {
    setPreset(newPreset);
    if (newPreset !== 'custom') {
      const dates = getPresetDates(newPreset);
      setStartDate(dates.startDate);
      setEndDate(dates.endDate);
    }
  };

  const handleExportCSV = () => {
    const headers = [
      'Staff Name',
      'Role',
      'Date Range',
      'Total Days',
      'Present Days',
      'Half Days',
      'Absent Days',
      'Leave Days',
      'Late Count',
      'Total Late (Mins)',
      'Total Worked Hours',
      'Total Break Hours',
      'Payable Days',
    ];
    const rows = reports.map((r) => [
      r.display_name,
      r.role,
      `${startDate} to ${endDate}`,
      r.total_days,
      r.present_days,
      r.half_days,
      r.absent_days,
      r.leave_days,
      r.late_count,
      r.total_late_minutes,
      formatHoursAndMins(r.total_work_minutes),
      formatHoursAndMins(r.total_break_minutes),
      r.payable_days,
    ]);
    exportToCSV(`Attendance_Summary_Report_${startDate}_to_${endDate}.csv`, headers, rows);
  };

  const totalAssignedStaff = reports.length;
  const grandTotalPresentDays = reports.reduce((acc, r) => acc + r.present_days, 0);
  const grandTotalAbsentDays = reports.reduce((acc, r) => acc + r.absent_days, 0);
  const grandTotalWorkMins = reports.reduce((acc, r) => acc + r.total_work_minutes, 0);
  const grandTotalBreakMins = reports.reduce((acc, r) => acc + r.total_break_minutes, 0);

  return (
    <div className="space-y-6">
      {/* Top Header & Range Selection Bar */}
      <div className="att-section-header" style={{ flexWrap: 'wrap', gap: '1rem' }}>
        <div>
          <h1 className="att-h1">Attendance Analytics & Payroll Reports</h1>
          <p className="att-subtext">Individual staff breakdown, worked vs break hours & payroll calculations ({startDate} to {endDate})</p>
        </div>

        {/* Range Preset Selector Controls */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', gap: '0.25rem', backgroundColor: 'var(--bg-secondary)', padding: '0.25rem', borderRadius: 'var(--radius-lg)', border: '1px solid var(--border-color)', overflowX: 'auto' }}>
            {(['today', 'this_week', 'this_month', 'last_month', 'custom'] as RangePreset[]).map((p) => (
              <button
                key={p}
                onClick={() => handlePresetChange(p)}
                className={`att-btn att-btn-sm ${preset === p ? 'att-btn-primary' : 'att-btn-secondary'}`}
                style={{ textTransform: 'capitalize', whiteSpace: 'nowrap' }}
              >
                {p.replace('_', ' ')}
              </button>
            ))}
          </div>

          {preset === 'custom' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', backgroundColor: 'var(--bg-secondary)', padding: '0.25rem 0.5rem', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-color)' }}>
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="att-input"
                style={{ padding: '0.2rem 0.4rem', fontSize: '0.75rem' }}
              />
              <span style={{ fontSize: '0.75rem', fontWeight: 600 }}>to</span>
              <input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="att-input"
                style={{ padding: '0.2rem 0.4rem', fontSize: '0.75rem' }}
              />
            </div>
          )}

          <button onClick={handleExportCSV} className="att-btn att-btn-emerald">
            ⬇ Export CSV
          </button>
        </div>
      </div>

      {/* Aggregate Overview Stat Grid */}
      <div className="att-stats-grid">
        <div className="att-stat-card">
          <div className="att-stat-lbl">Active Staff Members</div>
          <div className="att-stat-val">{totalAssignedStaff}</div>
        </div>

        <div className="att-stat-card">
          <div className="att-stat-lbl" style={{ color: '#10b981' }}>Total Present Days</div>
          <div className="att-stat-val" style={{ color: '#10b981' }}>{grandTotalPresentDays}</div>
        </div>

        <div className="att-stat-card">
          <div className="att-stat-lbl" style={{ color: '#ef4444' }}>Total Absent Days</div>
          <div className="att-stat-val" style={{ color: '#ef4444' }}>{grandTotalAbsentDays}</div>
        </div>

        <div className="att-stat-card">
          <div className="att-stat-lbl" style={{ color: '#f59e0b' }}>Total Worked Time</div>
          <div className="att-stat-val" style={{ color: '#f59e0b', fontSize: '1.5rem' }}>{formatHoursAndMins(grandTotalWorkMins)}</div>
        </div>

        <div className="att-stat-card">
          <div className="att-stat-lbl" style={{ color: '#3b82f6' }}>Total Break Time</div>
          <div className="att-stat-val" style={{ color: '#3b82f6', fontSize: '1.5rem' }}>{formatHoursAndMins(grandTotalBreakMins)}</div>
        </div>
      </div>

      {/* 1. DESKTOP VIEW: Staff Attendance Summary Table */}
      <div className="att-desktop-table">
        <div className="att-table-box">
          <table className="att-table">
            <thead>
              <tr>
                <th className="att-th">Staff Member</th>
                <th className="att-th">Role</th>
                <th className="att-th">Present / Total Days</th>
                <th className="att-th">Worked Hours</th>
                <th className="att-th">Break Hours</th>
                <th className="att-th">Late Arrivals</th>
                <th className="att-th">Payable Days</th>
                <th className="att-th" style={{ textAlign: 'right' }}>Individual Dossier</th>
              </tr>
            </thead>
            <tbody>
              {reports.map((r) => (
                <tr key={r.user_id} className="att-tr">
                  <td className="att-td" style={{ fontWeight: 700 }}>{r.display_name}</td>
                  <td className="att-td" style={{ color: 'var(--text-secondary)', fontSize: '0.75rem', fontWeight: 600 }}>{r.role}</td>
                  <td className="att-td">
                    <span style={{ fontWeight: 700, color: '#10b981' }}>{r.present_days}</span>
                    <span style={{ color: 'var(--text-tertiary)' }}> / {r.total_days} days</span>
                    {r.absent_days > 0 && <span style={{ color: '#ef4444', fontSize: '0.75rem', marginLeft: '0.5rem' }}>({r.absent_days} absent)</span>}
                  </td>
                  <td className="att-td" style={{ fontWeight: 700, fontFamily: 'monospace' }}>
                    {formatHoursAndMins(r.total_work_minutes)}
                  </td>
                  <td className="att-td" style={{ color: '#3b82f6', fontFamily: 'monospace' }}>
                    {formatHoursAndMins(r.total_break_minutes)}
                  </td>
                  <td className="att-td">
                    {r.late_count > 0 ? (
                      <span style={{ color: '#ef4444', fontWeight: 700 }}>{r.late_count} times ({formatHoursAndMins(r.total_late_minutes)})</span>
                    ) : (
                      <span style={{ color: '#10b981', fontWeight: 600 }}>✓ On Time</span>
                    )}
                  </td>
                  <td className="att-td">
                    <span style={{ fontWeight: 800, color: 'var(--text-primary)' }}>{r.payable_days}</span>
                    <span style={{ fontSize: '0.6875rem', color: 'var(--text-tertiary)', marginLeft: '0.25rem' }}>({Math.round((r.payable_days / (r.total_days || 1)) * 100)}%)</span>
                  </td>
                  <td className="att-td" style={{ textAlign: 'right' }}>
                    <button
                      onClick={() => setSelectedStaff(r)}
                      className="att-btn att-btn-primary att-btn-sm"
                    >
                      📊 View Calendar & Dossier
                    </button>
                  </td>
                </tr>
              ))}

              {reports.length === 0 && !loading && (
                <tr>
                  <td colSpan={8} style={{ textAlign: 'center', padding: '2.5rem', color: 'var(--text-tertiary)' }}>
                    No attendance records found for this date range.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 2. MOBILE VIEW: Mobile Native Summary Cards (< 768px) */}
      <div className="att-mobile-cards">
        {reports.map((r) => (
          <div key={r.user_id} className="att-mobile-card">
            <div className="att-mobile-card-header">
              <div>
                <div className="att-mobile-staff-name">{r.display_name}</div>
                <div className="att-mobile-staff-role">{r.role}</div>
              </div>
              <span className="att-badge-in">
                {r.payable_days} Payable Days
              </span>
            </div>

            <div className="att-mobile-card-body">
              <div className="att-mobile-info-row">
                <span className="att-mobile-lbl">Present Days:</span>
                <span style={{ fontWeight: 700, color: '#10b981' }}>{r.present_days} / {r.total_days}</span>
              </div>
              <div className="att-mobile-info-row">
                <span className="att-mobile-lbl">Worked Hours:</span>
                <span style={{ fontFamily: 'monospace', fontWeight: 700 }}>{formatHoursAndMins(r.total_work_minutes)}</span>
              </div>
              <div className="att-mobile-info-row">
                <span className="att-mobile-lbl">Break Hours:</span>
                <span style={{ fontFamily: 'monospace', color: '#3b82f6' }}>{formatHoursAndMins(r.total_break_minutes)}</span>
              </div>
              <div className="att-mobile-info-row">
                <span className="att-mobile-lbl">Late Arrivals:</span>
                {r.late_count > 0 ? (
                  <span style={{ color: '#ef4444', fontWeight: 700 }}>{r.late_count} times</span>
                ) : (
                  <span style={{ color: '#10b981' }}>✓ On Time</span>
                )}
              </div>
            </div>

            <div className="att-mobile-card-actions">
              <button
                onClick={() => setSelectedStaff(r)}
                className="att-btn att-btn-primary"
              >
                📊 View Calendar & Dossier
              </button>
            </div>
          </div>
        ))}
      </div>

      {/* Individual Staff Dossier & Visual 7-Column Calendar Modal */}
      {selectedStaff && (
        <div className="att-modal-backdrop">
          <div className="att-modal-box">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '1rem', paddingBottom: '0.75rem', borderBottom: '1px solid var(--border-color)' }}>
              <div>
                <h3 style={{ fontSize: '1.125rem', fontWeight: 800, color: 'var(--text-primary)' }}>{selectedStaff.display_name}</h3>
                <p style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '0.125rem' }}>Role: {selectedStaff.role} | Period: {startDate} to {endDate}</p>
              </div>
              <button
                onClick={() => setSelectedStaff(null)}
                className="att-btn att-btn-secondary"
                style={{ padding: '0.3rem 0.6rem', fontSize: '0.875rem', fontWeight: 800, borderRadius: '0.375rem' }}
                title="Close Dossier"
              >
                ✕
              </button>
            </div>

            {/* Quick Payroll Summary Tiles */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat( auto-fit, minmax(110px, 1fr) )', gap: '0.5rem', marginBottom: '1.25rem', backgroundColor: 'var(--bg-secondary)', padding: '0.875rem', borderRadius: '0.75rem' }}>
              <div>
                <div style={{ fontSize: '0.625rem', fontWeight: 700, color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Present Days</div>
                <div style={{ fontSize: '1.125rem', fontWeight: 800, color: '#10b981' }}>{selectedStaff.present_days} days</div>
              </div>
              <div>
                <div style={{ fontSize: '0.625rem', fontWeight: 700, color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Absent Days</div>
                <div style={{ fontSize: '1.125rem', fontWeight: 800, color: '#ef4444' }}>{selectedStaff.absent_days} days</div>
              </div>
              <div>
                <div style={{ fontSize: '0.625rem', fontWeight: 700, color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Total Worked</div>
                <div style={{ fontSize: '1.125rem', fontWeight: 800, color: '#f59e0b' }}>{formatHoursAndMins(selectedStaff.total_work_minutes)}</div>
              </div>
              <div>
                <div style={{ fontSize: '0.625rem', fontWeight: 700, color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Total Breaks</div>
                <div style={{ fontSize: '1.125rem', fontWeight: 800, color: '#3b82f6' }}>{formatHoursAndMins(selectedStaff.total_break_minutes)}</div>
              </div>
              <div>
                <div style={{ fontSize: '0.625rem', fontWeight: 700, color: 'var(--text-secondary)', textTransform: 'uppercase' }}>Payable Days</div>
                <div style={{ fontSize: '1.125rem', fontWeight: 800, color: 'var(--text-primary)' }}>{selectedStaff.payable_days} days</div>
              </div>
            </div>

            {/* Visual 7-Column Calendar Grid Header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
              <h4 style={{ fontSize: '0.8125rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-secondary)' }}>
                📅 Monthly Attendance Calendar Grid
              </h4>
              <div style={{ display: 'flex', gap: '0.5rem', fontSize: '0.6875rem', fontWeight: 600 }}>
                <span style={{ color: '#10b981' }}>🟢 Present</span>
                <span style={{ color: '#f59e0b' }}>🟡 Late</span>
                <span style={{ color: '#ef4444' }}>🔴 Absent</span>
              </div>
            </div>

            {/* Day Header Row */}
            <div className="att-calendar-grid" style={{ marginBottom: '0.25rem' }}>
              {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((day) => (
                <div key={day} className="att-calendar-day-header">{day}</div>
              ))}
            </div>

            {/* Calendar Cells Grid */}
            <div className="att-calendar-grid">
              {Object.values(selectedStaff.daily_logs).map((log) => {
                const isPresent = log.status === 'present';
                const isAbsent = log.status === 'absent';
                const isLate = log.is_late || log.late_mins > 0;
                const dateNum = new Date(log.date).getDate();

                let bgColor = 'var(--bg-secondary)';
                let borderColor = 'var(--border-color)';
                let statusBadge = <span style={{ color: 'var(--text-tertiary)', fontSize: '0.625rem' }}>Off</span>;

                if (isPresent && !isLate) {
                  bgColor = 'rgba(16, 185, 129, 0.1)';
                  borderColor = 'rgba(16, 185, 129, 0.3)';
                  statusBadge = <span style={{ color: '#059669', fontWeight: 800, fontSize: '0.625rem' }}>PRESENT</span>;
                } else if (isPresent && isLate) {
                  bgColor = 'rgba(245, 158, 11, 0.1)';
                  borderColor = 'rgba(245, 158, 11, 0.3)';
                  statusBadge = <span style={{ color: '#d97706', fontWeight: 800, fontSize: '0.625rem' }}>LATE</span>;
                } else if (isAbsent) {
                  bgColor = 'rgba(239, 68, 68, 0.08)';
                  borderColor = 'rgba(239, 68, 68, 0.25)';
                  statusBadge = <span style={{ color: '#dc2626', fontWeight: 800, fontSize: '0.625rem' }}>ABSENT</span>;
                }

                return (
                  <div
                    key={log.date}
                    className="att-calendar-cell"
                    style={{ backgroundColor: bgColor, borderColor: borderColor }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span className="att-calendar-cell-date">{dateNum}</span>
                      {statusBadge}
                    </div>

                    {isPresent && (
                      <div style={{ fontSize: '0.5625rem', color: 'var(--text-secondary)', marginTop: '0.2rem' }}>
                        <div>IN: {formatISTTime(log.first_in)}</div>
                        {log.work_mins > 0 && <div style={{ color: 'var(--text-primary)', fontWeight: 600 }}>Work: {formatHoursAndMins(log.work_mins)}</div>}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
