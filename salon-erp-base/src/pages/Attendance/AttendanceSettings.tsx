import React, { useEffect, useState } from 'react';
import { fetchAttendanceSettings, updateAttendanceSettings, fetchHolidays, addHoliday, deleteHoliday } from '../../api/attendance';
import type { AttendanceSettings } from '../../types/attendance';

export const AttendanceSettingsView: React.FC = () => {
  const [settings, setSettings] = useState<AttendanceSettings>({
    shift_name: 'Default Shift',
    shift_start: '10:00',
    shift_end: '20:00',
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
  });

  const [holidays, setHolidays] = useState<any[]>([]);
  const [newHolidayName, setNewHolidayName] = useState<string>('');
  const [newHolidayDate, setNewHolidayDate] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [msg, setMsg] = useState<string | null>(null);

  const loadData = async () => {
    setLoading(true);
    try {
      const [setRes, holRes] = await Promise.all([
        fetchAttendanceSettings(),
        fetchHolidays().catch(() => []),
      ]);
      if (setRes.settings) setSettings(setRes.settings);
      setHolidays(holRes || []);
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
    <div className="space-y-6" style={{ maxWidth: '800px', margin: '0 auto' }}>
      <div className="att-section-header">
        <div>
          <h1 className="att-h1">Attendance & Shift Settings</h1>
          <p className="att-subtext">Configure shifts, grace periods, breaks, geofencing & holiday calendar</p>
        </div>
      </div>

      {msg && (
        <div className={`att-card ${msg.startsWith('Error') ? 'att-badge-absent' : 'att-badge-in'}`} style={{ padding: '1rem' }}>
          {msg}
        </div>
      )}

      <form onSubmit={handleSaveSettings} className="space-y-6">
        {/* Shift Configurations */}
        <div className="att-card space-y-4">
          <h3 style={{ fontSize: '1rem', fontWeight: 700, borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>
            Shift Schedule & Timing
          </h3>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
            <div className="att-form-group">
              <label className="att-label">Shift Name</label>
              <input
                type="text"
                value={settings.shift_name}
                onChange={(e) => setSettings({ ...settings, shift_name: e.target.value })}
                className="att-input"
              />
            </div>

            <div className="att-form-group">
              <label className="att-label">Shift Start Time</label>
              <input
                type="time"
                value={settings.shift_start || '10:00'}
                onChange={(e) => setSettings({ ...settings, shift_start: e.target.value })}
                className="att-input"
              />
            </div>

            <div className="att-form-group">
              <label className="att-label">Shift End Time</label>
              <input
                type="time"
                value={settings.shift_end || ''}
                onChange={(e) => setSettings({ ...settings, shift_end: e.target.value || null })}
                className="att-input"
              />
            </div>

            <div className="att-form-group">
              <label className="att-label">Grace Period (Minutes)</label>
              <input
                type="number"
                value={settings.grace_period_minutes}
                onChange={(e) => setSettings({ ...settings, grace_period_minutes: parseInt(e.target.value) || 0 })}
                className="att-input"
              />
            </div>
          </div>
        </div>

        {/* Break & Session Tracking Options */}
        <div className="att-card space-y-4">
          <h3 style={{ fontSize: '1rem', fontWeight: 700, borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>
            Hour-Based Break & Session Tracking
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

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.5rem 0' }}>
            <div>
              <div style={{ fontWeight: 600, fontSize: '0.875rem' }}>Require Photo / Selfie on Check-in</div>
              <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>Prompts webcam selfie capture before check-in</div>
            </div>
            <input
              type="checkbox"
              checked={settings.require_photo_on_checkin}
              onChange={(e) => setSettings({ ...settings, require_photo_on_checkin: e.target.checked })}
              style={{ width: '20px', height: '20px', accentColor: '#10b981' }}
            />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.5rem 0' }}>
            <div>
              <div style={{ fontWeight: 600, fontSize: '0.875rem' }}>Require Geofence Location Verification</div>
              <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>Verifies staff GPS coordinates are inside salon radius</div>
            </div>
            <input
              type="checkbox"
              checked={settings.require_geofence}
              onChange={(e) => setSettings({ ...settings, require_geofence: e.target.checked })}
              style={{ width: '20px', height: '20px', accentColor: '#10b981' }}
            />
          </div>
        </div>

        {/* Week Off Selection */}
        <div className="att-card space-y-4">
          <h3 style={{ fontSize: '1rem', fontWeight: 700, borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>
            Weekly Off Days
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

        {/* Holiday Declarations Section */}
        <div className="att-card space-y-4">
          <h3 style={{ fontSize: '1rem', fontWeight: 700, borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>
            Official Salon Holiday Declarations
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
            {saving ? 'Saving Settings...' : 'Save Settings'}
          </button>
        </div>
      </form>
    </div>
  );
};
