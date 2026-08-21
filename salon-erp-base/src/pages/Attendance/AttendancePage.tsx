import { useState } from 'react';
import { AttendanceDashboard } from './AttendanceDashboard';
import { AttendanceSettingsView } from './AttendanceSettings';
import { MyAttendance } from './MyAttendance';
import { AttendanceReports } from './AttendanceReports';
import { LeaveManagement } from './LeaveManagement';
import './attendance.css';

export default function AttendancePage() {
  const [activeTab, setActiveTab] = useState<'roster' | 'my' | 'leave' | 'reports' | 'settings'>('roster');

  return (
    <div className="attendance-page-container">
      {/* Top Module Header */}
      <div className="att-top-header">
        <div className="att-header-title">
          <span className="att-header-dot" />
          <span>Attendance Center</span>
        </div>

        <div className="att-tabs-nav">
          <button
            onClick={() => setActiveTab('roster')}
            className={`att-tab-btn ${activeTab === 'roster' ? 'active' : ''}`}
          >
            Floor Roster
          </button>
          <button
            onClick={() => setActiveTab('my')}
            className={`att-tab-btn ${activeTab === 'my' ? 'active' : ''}`}
          >
            My Attendance
          </button>
          <button
            onClick={() => setActiveTab('leave')}
            className={`att-tab-btn ${activeTab === 'leave' ? 'active' : ''}`}
          >
            Structured Leave
          </button>
          <button
            onClick={() => setActiveTab('reports')}
            className={`att-tab-btn ${activeTab === 'reports' ? 'active' : ''}`}
          >
            Reports
          </button>
          <button
            onClick={() => setActiveTab('settings')}
            className={`att-tab-btn ${activeTab === 'settings' ? 'active' : ''}`}
          >
            Settings
          </button>
        </div>
      </div>

      {/* Main Tab Content */}
      <main className="att-content-wrap animate-slide-up">
        {activeTab === 'roster' && <AttendanceDashboard />}
        {activeTab === 'my' && <MyAttendance />}
        {activeTab === 'leave' && <LeaveManagement />}
        {activeTab === 'reports' && <AttendanceReports />}
        {activeTab === 'settings' && <AttendanceSettingsView />}
      </main>
    </div>
  );
}
