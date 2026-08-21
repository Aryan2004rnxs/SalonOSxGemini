import React, { useState } from 'react';
import { AttendanceDashboard } from './AttendanceDashboard';
import { AttendanceSettingsView } from './AttendanceSettings';
import { MyAttendance } from './MyAttendance';
import { AttendanceReports } from './AttendanceReports';
import { LeaveManagement } from './LeaveManagement';

export default function AttendancePage() {
  const [activeTab, setActiveTab] = useState<'roster' | 'my' | 'leave' | 'reports' | 'settings'>('roster');

  return (
    <div className="min-h-screen bg-gray-50 text-gray-900 font-sans pb-20">
      {/* Top Module Header */}
      <div className="bg-white border-b border-gray-200 sticky top-0 z-30 shadow-xs">
        <div className="max-w-6xl mx-auto px-6 py-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="h-3 w-3 rounded-full bg-emerald-500" />
            <h2 className="text-lg font-bold text-gray-900 tracking-tight">Attendance Center</h2>
          </div>

          <div className="flex bg-gray-100 p-1 rounded-xl gap-1">
            <button
              onClick={() => setActiveTab('roster')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-all ${
                activeTab === 'roster' ? 'bg-white text-gray-900 shadow-xs' : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              Floor Roster
            </button>
            <button
              onClick={() => setActiveTab('my')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-all ${
                activeTab === 'my' ? 'bg-white text-gray-900 shadow-xs' : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              My Attendance
            </button>
            <button
              onClick={() => setActiveTab('leave')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-all ${
                activeTab === 'leave' ? 'bg-white text-gray-900 shadow-xs' : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              Structured Leave
            </button>
            <button
              onClick={() => setActiveTab('reports')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-all ${
                activeTab === 'reports' ? 'bg-white text-gray-900 shadow-xs' : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              Reports
            </button>
            <button
              onClick={() => setActiveTab('settings')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-all ${
                activeTab === 'settings' ? 'bg-white text-gray-900 shadow-xs' : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              Settings
            </button>
          </div>
        </div>
      </div>

      {/* Main Tab Content */}
      <main className="pt-4">
        {activeTab === 'roster' && <AttendanceDashboard />}
        {activeTab === 'my' && <MyAttendance />}
        {activeTab === 'leave' && <LeaveManagement />}
        {activeTab === 'reports' && <AttendanceReports />}
        {activeTab === 'settings' && <AttendanceSettingsView />}
      </main>
    </div>
  );
}
