import React, { useEffect, useState } from 'react';
import { fetchTodayRoster } from '../../api/attendance';
import { RosterMember } from '../../types/attendance';
import { exportToCSV } from '../../utils/export';

export const AttendanceReports: React.FC = () => {
  const [roster, setRoster] = useState<RosterMember[]>([]);
  const [loading, setLoading] = useState<boolean>(true);

  useEffect(() => {
    fetchTodayRoster()
      .then((res) => setRoster(res.roster || []))
      .catch(() => setRoster([]))
      .finally(() => setLoading(false));
  }, []);

  const handleExportCSV = () => {
    const headers = ['Staff Name', 'Role', 'Status', 'First In Time', 'Last Out Time', 'Is Late', 'Late Minutes'];
    const rows = roster.map((r) => [
      r.display_name,
      r.role,
      r.status,
      r.first_in_time ? new Date(r.first_in_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '--',
      r.last_out_time ? new Date(r.last_out_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '--',
      r.is_late ? 'YES' : 'NO',
      r.late_by_minutes || 0,
    ]);

    exportToCSV(`attendance_report_${new Date().toISOString().split('T')[0]}.csv`, headers, rows);
  };

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-gray-200 pb-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 tracking-tight">Attendance Reports</h1>
          <p className="text-sm text-gray-500">Summary metrics & CSV exports for branch staff</p>
        </div>

        <button
          onClick={handleExportCSV}
          disabled={roster.length === 0}
          className="inline-flex items-center justify-center px-4 py-2 text-sm font-semibold text-white bg-emerald-600 rounded-lg shadow-sm hover:bg-emerald-700 disabled:opacity-50"
        >
          Export CSV Report
        </button>
      </div>

      {loading ? (
        <div className="p-8 text-center text-sm text-gray-500">Loading reports...</div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
          <div className="bg-white rounded-2xl border border-gray-200 p-5 shadow-sm">
            <span className="text-xs font-semibold text-gray-500 uppercase">Total Staff</span>
            <p className="text-2xl font-bold text-gray-900 mt-1">{roster.length}</p>
          </div>

          <div className="bg-white rounded-2xl border border-gray-200 p-5 shadow-sm">
            <span className="text-xs font-semibold text-gray-500 uppercase">Present Today</span>
            <p className="text-2xl font-bold text-emerald-600 mt-1">
              {roster.filter((r) => r.status === 'present' || r.badge === 'IN').length}
            </p>
          </div>

          <div className="bg-white rounded-2xl border border-gray-200 p-5 shadow-sm">
            <span className="text-xs font-semibold text-gray-500 uppercase">Late Marks</span>
            <p className="text-2xl font-bold text-amber-600 mt-1">
              {roster.filter((r) => r.is_late).length}
            </p>
          </div>

          <div className="bg-white rounded-2xl border border-gray-200 p-5 shadow-sm">
            <span className="text-xs font-semibold text-gray-500 uppercase">Absent / Half Day</span>
            <p className="text-2xl font-bold text-rose-600 mt-1">
              {roster.filter((r) => r.status === 'absent' || r.status === 'half_day').length}
            </p>
          </div>
        </div>
      )}
    </div>
  );
};
