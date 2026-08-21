import React, { useEffect, useState } from 'react';
import { fetchAttendanceSettings, updateAttendanceSettings, fetchHolidays, addHoliday, deleteHoliday, fetchTodayRoster } from '../../api/attendance';
import type { AttendanceSettings, ShiftDefinition, RosterMember } from '../../types/attendance';

export const AttendanceSettingsView: React.FC = () => {
  const [settings, setSettings] = useState<AttendanceSettings>({
    shift_name: 'General Shift',
    shift_start: '10:00',
    shift_end: '19:00',
    grace_period_minutes: 15,
    half_day_threshold_minutes: 240,
    auto_absent_cutoff: '14:00',
    attendance_mode: 'session',
    self_checkin_enabled: false,
    require_photo_on_checkin: false,
    require_geofence: false,
    geofence_lat: 19.0760,
    geofence_lng: 72.8777,
    geofence_radius_meters: 100,
    week_off_days: [0],
    shifts: [
      { id: 'shift_morning', name: 'Morning Shift', start_time: '09:00', end_time: '18:00', grace_period_minutes: 15 },
      { id: 'shift_general', name: 'General Shift', start_time: '10:00', end_time: '19:00', grace_period_minutes: 15 },
      { id: 'shift_evening', name: 'Evening Shift', start_time: '12:00', end_time: '21:00', grace_period_minutes: 15 },
    ],
    staff_shifts: {},
  });

  const [holidays, setHolidays] = useState<any[]>([]);
  const [staffList, setStaffList] = useState<RosterMember[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [msg, setMsg] = useState<string | null>(null);

  // New shift form state
  const [newShiftName, setNewShiftName] = useState<string>('');
  const [newShiftStart, setNewShiftStart] = useState<string>('09:00');
  const [newShiftEnd, setNewShiftEnd] = useState<string>('18:00');
  const [newShiftGrace, setNewShiftGrace] = useState<number>(15);

  // New holiday form state
  const [newHolidayName, setNewHolidayName] = useState<string>('');
  const [newHolidayDate, setNewHolidayDate] = useState<string>('');

  const loadData = async () => {
    setLoading(true);
    try {
      const [setRes, holRes, rosterRes] = await Promise.all([
        fetchAttendanceSettings(),
        fetchHolidays().catch(() => []),
        fetchTodayRoster().catch(() => ({ roster: [] })),
      ]);
      if (setRes.settings) {
        setSettings({
          ...setRes.settings,
          shifts: setRes.settings.shifts && setRes.settings.shifts.length > 0 ? setRes.settings.shifts : [
            { id: 'shift_morning', name: 'Morning Shift', start_time: '09:00', end_time: '18:00', grace_period_minutes: 15 },
            { id: 'shift_general', name: 'General Shift', start_time: '10:00', end_time: '19:00', grace_period_minutes: 15 },
            { id: 'shift_evening', name: 'Evening Shift', start_time: '12:00', end_time: '21:00', grace_period_minutes: 15 },
          ],
          staff_shifts: setRes.settings.staff_shifts || {},
        });
      }
      setHolidays(holRes || []);
      setStaffList(rosterRes.roster || []);
    } catch (err: any) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      await updateAttendanceSettings(settings);
      setMsg('Settings saved successfully!');
    } catch (err: any) {
      setMsg(`Error: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleAddShift = () => {
    if (!newShiftName.trim()) return;
    const newId = `shift_${Date.now()}`;
    const newShift: ShiftDefinition = {
      id: newId,
      name: newShiftName.trim(),
      start_time: newShiftStart,
      end_time: newShiftEnd,
      grace_period_minutes: newShiftGrace,
    };
    const updatedShifts = [...(settings.shifts || []), newShift];
    setSettings({ ...settings, shifts: updatedShifts });
    setNewShiftName('');
  };

  const handleDeleteShift = (shiftId: string) => {
    const updatedShifts = (settings.shifts || []).filter((s) => s.id !== shiftId);
    setSettings({ ...settings, shifts: updatedShifts });
  };

  const handleAssignStaffShift = (userId: string, shiftId: string) => {
    const updatedStaffShifts = { ...(settings.staff_shifts || {}), [userId]: shiftId };
    setSettings({ ...settings, staff_shifts: updatedStaffShifts });
  };

  const handleAddHoliday = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newHolidayDate || !newHolidayName.trim()) return;
    try {
      await addHoliday(newHolidayDate, newHolidayName.trim());
      setNewHolidayName('');
      setNewHolidayDate('');
      const holRes = await fetchHolidays();
      setHolidays(holRes || []);
    } catch (err: any) {
      alert(err.message || 'Failed to add holiday');
    }
  };

  const handleDeleteHoliday = async (id: string) => {
    try {
      await deleteHoliday(id);
      const holRes = await fetchHolidays();
      setHolidays(holRes || []);
    } catch (err: any) {
      alert(err.message || 'Failed to delete holiday');
    }
  };

  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  const toggleWeekOff = (dayIdx: number) => {
    const current = settings.week_off_days || [];
    const next = current.includes(dayIdx)
      ? current.filter((d) => d !== dayIdx)
      : [...current, dayIdx];
    setSettings({ ...settings, week_off_days: next });
  };

  if (loading) {
    return <div className="page-loader">Loading settings...</div>;
  }

  return (
    <div className="space-y-6" style={{ maxWidth: '850px', margin: '0 auto' }}>
      <div className="att-section-header">
        <div>
          <h1 className="att-h1">Attendance & Multi-Shift Settings</h1>
          <p className="att-subtext">Manage multiple salon shifts, assign staff, configure rules & holiday calendar</p>
        </div>
      </div>

      {msg && (
        <div className={`att-card ${msg.startsWith('Error') ? 'att-badge-absent' : 'att-badge-in'}`} style={{ padding: '1rem' }}>
          {msg}
        </div>
      )}

      <form onSubmit={handleSaveSettings} className="space-y-6">
        {/* 1. Multi-Shift Management Section */}
        <div className="att-card space-y-4">
          <h3 style={{ fontSize: '1rem', fontWeight: 700, borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>
            1. Multiple Salon Shifts
          </h3>

          <div className="att-table-box">
            <table className="att-table">
              <thead>
                <tr>
                  <th className="att-th">Shift Name</th>
                  <th className="att-th">Start Time</th>
                  <th className="att-th">End Time</th>
                  <th className="att-th">Grace Period</th>
                  <th className="att-th" style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {(settings.shifts || []).map((shift) => (
                  <tr key={shift.id} className="att-tr">
                    <td className="att-td" style={{ fontWeight: 700 }}>{shift.name}</td>
                    <td className="att-td" style={{ fontFamily: 'monospace' }}>{shift.start_time} AM</td>
                    <td className="att-td" style={{ fontFamily: 'monospace' }}>{shift.end_time} PM</td>
                    <td className="att-td" style={{ fontSize: '0.75rem' }}>{shift.grace_period_minutes} mins</td>
                    <td className="att-td" style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        onClick={() => handleDeleteShift(shift.id)}
                        className="att-btn att-btn-danger att-btn-sm"
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Add New Shift Form */}
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr 1fr auto', gap: '0.75rem', alignItems: 'flex-end', paddingTop: '0.5rem' }}>
            <div className="att-form-group" style={{ marginBottom: 0 }}>
              <label className="att-label">New Shift Name</label>
              <input
                type="text"
                placeholder="e.g. Morning / Night Shift"
                value={newShiftName}
                onChange={(e) => setNewShiftName(e.target.value)}
                className="att-input"
              />
            </div>
            <div className="att-form-group" style={{ marginBottom: 0 }}>
              <label className="att-label">Start Time</label>
              <input
                type="time"
                value={newShiftStart}
                onChange={(e) => setNewShiftStart(e.target.value)}
                className="att-input"
              />
            </div>
            <div className="att-form-group" style={{ marginBottom: 0 }}>
              <label className="att-label">End Time</label>
              <input
                type="time"
                value={newShiftEnd}
                onChange={(e) => setNewShiftEnd(e.target.value)}
                className="att-input"
              />
            </div>
            <div className="att-form-group" style={{ marginBottom: 0 }}>
              <label className="att-label">Grace (mins)</label>
              <input
                type="number"
                value={newShiftGrace}
                onChange={(e) => setNewShiftGrace(parseInt(e.target.value) || 0)}
                className="att-input"
              />
            </div>
            <button
              type="button"
              onClick={handleAddShift}
              disabled={!newShiftName.trim()}
              className="att-btn att-btn-emerald"
              style={{ height: '42px' }}
            >
              + Add Shift
            </button>
          </div>
        </div>

        {/* 2. Staff Shift Assignments Section */}
        <div className="att-card space-y-4">
          <h3 style={{ fontSize: '1rem', fontWeight: 700, borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>
            2. Assign Staff to Shifts
          </h3>
          <p className="att-subtext" style={{ marginTop: '-0.25rem' }}>
            Select which shift each staff member works. Their late & attendance status will automatically evaluate against their assigned shift.
          </p>

          <div className="att-table-box">
            <table className="att-table">
              <thead>
                <tr>
                  <th className="att-th">Staff Member</th>
                  <th className="att-th">Role</th>
                  <th className="att-th">Assigned Shift</th>
                </tr>
              </thead>
              <tbody>
                {staffList.map((st) => {
                  const assignedId = (settings.staff_shifts || {})[st.user_id] || (settings.shifts && settings.shifts[0] ? settings.shifts[0].id : 'shift_general');
                  return (
                    <tr key={st.user_id} className="att-tr">
                      <td className="att-td" style={{ fontWeight: 700 }}>{st.display_name}</td>
                      <td className="att-td" style={{ color: 'var(--text-secondary)', fontSize: '0.75rem' }}>{st.role}</td>
                      <td className="att-td">
                        <select
                          value={assignedId}
                          onChange={(e) => handleAssignStaffShift(st.user_id, e.target.value)}
                          className="att-select"
                          style={{ maxWidth: '240px' }}
                        >
                          {(settings.shifts || []).map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name} ({s.start_time} - {s.end_time})
                            </option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  );
                })}

                {staffList.length === 0 && (
                  <tr>
                    <td colSpan={3} style={{ textAlign: 'center', padding: '1.5rem', color: 'var(--text-tertiary)' }}>
                      No staff members found to assign shifts.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* 3. Break & Attendance Options */}
        <div className="att-card space-y-4">
          <h3 style={{ fontSize: '1rem', fontWeight: 700, borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>
            3. Break & Attendance Rules
          </h3>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.5rem 0' }}>
            <div>
              <div style={{ fontWeight: 600, fontSize: '0.875rem' }}>Track Tea / Lunch Break Check-outs</div>
              <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>Allows staff to punch out for breaks during their shift and punch back in</div>
            </div>
            <input
              type="checkbox"
              checked={settings.attendance_mode === 'session'}
              onChange={(e) => setSettings({ ...settings, attendance_mode: e.target.checked ? 'session' : 'single' })}
              style={{ width: '20px', height: '20px', accentColor: '#10b981' }}
            />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.5rem 0' }}>
            <div>
              <div style={{ fontWeight: 600, fontSize: '0.875rem' }}>Allow Staff Self Check-in</div>
              <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>Enable staff to punch from their own device</div>
            </div>
            <input
              type="checkbox"
              checked={settings.self_checkin_enabled}
              onChange={(e) => setSettings({ ...settings, self_checkin_enabled: e.target.checked })}
              style={{ width: '20px', height: '20px', accentColor: '#10b981' }}
            />
          </div>
        </div>

        {/* 4. Weekly Off Days */}
        <div className="att-card space-y-4">
          <h3 style={{ fontSize: '1rem', fontWeight: 700, borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>
            4. Weekly Off Days
          </h3>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
            {DAYS.map((dayName, idx) => {
              const isSelected = (settings.week_off_days || []).includes(idx);
              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => toggleWeekOff(idx)}
                  className={`att-btn ${isSelected ? 'att-btn-primary' : 'att-btn-secondary'}`}
                  style={{ borderRadius: 'var(--radius-full)' }}
                >
                  {dayName}
                </button>
              );
            })}
          </div>
        </div>

        {/* 5. Holiday Declarations Section */}
        <div className="att-card space-y-4">
          <h3 style={{ fontSize: '1rem', fontWeight: 700, borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>
            5. Official Salon Holiday Declarations
          </h3>

          <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'flex-end' }}>
            <div className="att-form-group" style={{ flex: 1, marginBottom: 0 }}>
              <label className="att-label">Holiday Name</label>
              <input
                type="text"
                placeholder="e.g. Diwali, Independence Day"
                value={newHolidayName}
                onChange={(e) => setNewHolidayName(e.target.value)}
                className="att-input"
              />
            </div>
            <div className="att-form-group" style={{ flex: 1, marginBottom: 0 }}>
              <label className="att-label">Holiday Date</label>
              <input
                type="date"
                value={newHolidayDate}
                onChange={(e) => setNewHolidayDate(e.target.value)}
                className="att-input"
              />
            </div>
            <button
              type="button"
              onClick={handleAddHoliday}
              disabled={!newHolidayDate || !newHolidayName.trim()}
              className="att-btn att-btn-emerald"
              style={{ height: '42px' }}
            >
              + Add Holiday
            </button>
          </div>

          <div className="att-table-box" style={{ marginTop: '1rem' }}>
            <table className="att-table">
              <thead>
                <tr>
                  <th className="att-th">Holiday Date</th>
                  <th className="att-th">Holiday Name</th>
                  <th className="att-th">Recurring Yearly</th>
                  <th className="att-th" style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {holidays.map((h) => (
                  <tr key={h.id} className="att-tr">
                    <td className="att-td" style={{ fontFamily: 'monospace', fontSize: '0.75rem' }}>{h.holiday_date}</td>
                    <td className="att-td" style={{ fontWeight: 600 }}>{h.name}</td>
                    <td className="att-td" style={{ fontSize: '0.75rem', color: '#10b981' }}>Yes (Yearly)</td>
                    <td className="att-td" style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        onClick={() => handleDeleteHoliday(h.id)}
                        className="att-btn att-btn-danger att-btn-sm"
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}

                {holidays.length === 0 && (
                  <tr>
                    <td colSpan={4} style={{ textAlign: 'center', padding: '1.5rem', color: 'var(--text-tertiary)' }}>
                      No holiday declarations added yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: '0.5rem' }}>
          <button
            type="submit"
            disabled={saving}
            className="att-btn att-btn-emerald"
            style={{ padding: '0.75rem 2rem', fontSize: '0.875rem' }}
          >
            {saving ? 'Saving Settings...' : 'Save Settings & Assignments'}
          </button>
        </div>
      </form>
    </div>
  );
};
