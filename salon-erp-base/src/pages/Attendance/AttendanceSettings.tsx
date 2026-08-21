import React, { useEffect, useState } from 'react';
import { fetchAttendanceSettings, updateAttendanceSettings } from '../../api/attendance';
import { AttendanceSettings } from '../../types/attendance';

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

  const [loading, setLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    fetchAttendanceSettings()
      .then((res) => {
        if (res.settings) setSettings(res.settings);
      })
      .catch((err) => console.error(err))
      .finally(() => setLoading(false));
  }, []);

  const handleSave = async (e: React.FormEvent) => {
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

  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  const toggleWeekOff = (dayIdx: number) => {
    const current = settings.week_off_days || [];
    const next = current.includes(dayIdx)
      ? current.filter((d) => d !== dayIdx)
      : [...current, dayIdx];
    setSettings({ ...settings, week_off_days: next });
  };

  if (loading) {
    return <div className="p-8 text-center text-sm text-gray-500">Loading settings...</div>;
  }

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div className="border-b border-gray-200 pb-4">
        <h1 className="text-2xl font-bold text-gray-900 tracking-tight">Attendance & Shift Settings</h1>
        <p className="text-sm text-gray-500">Configure shift schedules, grace periods, geofence, selfie verification & week-offs</p>
      </div>

      {msg && (
        <div className={`p-4 rounded-xl text-sm font-medium ${msg.startsWith('Error') ? 'bg-rose-50 text-rose-700 border border-rose-200' : 'bg-emerald-50 text-emerald-700 border border-emerald-200'}`}>
          {msg}
        </div>
      )}

      <form onSubmit={handleSave} className="space-y-6">
        {/* Shift Configurations */}
        <div className="bg-white rounded-2xl border border-gray-200 p-6 shadow-sm space-y-4">
          <h3 className="text-base font-bold text-gray-900 border-b border-gray-100 pb-2">Shift Schedule & Timing</h3>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Shift Name</label>
              <input
                type="text"
                value={settings.shift_name}
                onChange={(e) => setSettings({ ...settings, shift_name: e.target.value })}
                placeholder="e.g. Morning Shift"
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:ring-2 focus:ring-emerald-500"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Shift Start Time</label>
              <input
                type="time"
                value={settings.shift_start || '10:00'}
                onChange={(e) => setSettings({ ...settings, shift_start: e.target.value })}
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:ring-2 focus:ring-emerald-500"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Shift End Time (Optional)</label>
              <input
                type="time"
                value={settings.shift_end || ''}
                onChange={(e) => setSettings({ ...settings, shift_end: e.target.value || null })}
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:ring-2 focus:ring-emerald-500"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Grace Period (Minutes)</label>
              <input
                type="number"
                value={settings.grace_period_minutes}
                onChange={(e) => setSettings({ ...settings, grace_period_minutes: parseInt(e.target.value) || 0 })}
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:ring-2 focus:ring-emerald-500"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Auto-Absent Cutoff Time</label>
              <input
                type="time"
                value={settings.auto_absent_cutoff || '14:00'}
                onChange={(e) => setSettings({ ...settings, auto_absent_cutoff: e.target.value || null })}
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:ring-2 focus:ring-emerald-500"
              />
            </div>
          </div>
        </div>

        {/* Anti-Buddy Punching Controls */}
        <div className="bg-white rounded-2xl border border-gray-200 p-6 shadow-sm space-y-4">
          <h3 className="text-base font-bold text-gray-900 border-b border-gray-100 pb-2">Anti-Buddy Punching & Verification</h3>

          <div className="flex items-center justify-between py-2 border-b border-gray-50">
            <div>
              <h4 className="text-sm font-semibold text-gray-900">Allow Staff Self Check-in</h4>
              <p className="text-xs text-gray-500">Enable staff to punch themselves in/out from their own device</p>
            </div>
            <input
              type="checkbox"
              checked={settings.self_checkin_enabled}
              onChange={(e) => setSettings({ ...settings, self_checkin_enabled: e.target.checked })}
              className="h-5 w-5 rounded border-gray-300 text-emerald-600 focus:ring-emerald-500"
            />
          </div>

          <div className="flex items-center justify-between py-2 border-b border-gray-50">
            <div>
              <h4 className="text-sm font-semibold text-gray-900">Require Photo / Selfie on Check-in</h4>
              <p className="text-xs text-gray-500">Prompts webcam selfie capture before allowing self check-in</p>
            </div>
            <input
              type="checkbox"
              checked={settings.require_photo_on_checkin}
              onChange={(e) => setSettings({ ...settings, require_photo_on_checkin: e.target.checked })}
              className="h-5 w-5 rounded border-gray-300 text-emerald-600 focus:ring-emerald-500"
            />
          </div>

          <div className="flex items-center justify-between py-2 border-b border-gray-50">
            <div>
              <h4 className="text-sm font-semibold text-gray-900">Require Geofence Location Verification</h4>
              <p className="text-xs text-gray-500">Verifies staff GPS coordinates are within salon radius</p>
            </div>
            <input
              type="checkbox"
              checked={settings.require_geofence}
              onChange={(e) => setSettings({ ...settings, require_geofence: e.target.checked })}
              className="h-5 w-5 rounded border-gray-300 text-emerald-600 focus:ring-emerald-500"
            />
          </div>

          {settings.require_geofence && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3 bg-gray-50 rounded-xl border border-gray-200">
              <div>
                <label className="block text-[11px] font-semibold text-gray-700 mb-1">Salon Latitude</label>
                <input
                  type="number"
                  step="any"
                  value={settings.geofence_lat || 0}
                  onChange={(e) => setSettings({ ...settings, geofence_lat: parseFloat(e.target.value) || 0 })}
                  className="w-full rounded-lg border border-gray-300 px-2.5 py-1.5 text-xs bg-white"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-gray-700 mb-1">Salon Longitude</label>
                <input
                  type="number"
                  step="any"
                  value={settings.geofence_lng || 0}
                  onChange={(e) => setSettings({ ...settings, geofence_lng: parseFloat(e.target.value) || 0 })}
                  className="w-full rounded-lg border border-gray-300 px-2.5 py-1.5 text-xs bg-white"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-gray-700 mb-1">Allowed Radius (Meters)</label>
                <input
                  type="number"
                  value={settings.geofence_radius_meters || 100}
                  onChange={(e) => setSettings({ ...settings, geofence_radius_meters: parseInt(e.target.value) || 100 })}
                  className="w-full rounded-lg border border-gray-300 px-2.5 py-1.5 text-xs bg-white"
                />
              </div>
            </div>
          )}
        </div>

        {/* Week Off Selection */}
        <div className="bg-white rounded-2xl border border-gray-200 p-6 shadow-sm space-y-4">
          <h3 className="text-base font-bold text-gray-900 border-b border-gray-100 pb-2">Weekly Off Days</h3>
          <div className="flex flex-wrap gap-2">
            {DAYS.map((dayName, idx) => {
              const isSelected = (settings.week_off_days || []).includes(idx);
              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => toggleWeekOff(idx)}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold border transition-colors ${
                    isSelected
                      ? 'bg-emerald-600 text-white border-emerald-600 shadow-sm'
                      : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                  }`}
                >
                  {dayName}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex justify-end pt-2">
          <button
            type="submit"
            disabled={saving}
            className="px-6 py-2.5 bg-emerald-600 text-white font-semibold text-sm rounded-xl shadow-sm hover:bg-emerald-700 disabled:opacity-50"
          >
            {saving ? 'Saving Settings...' : 'Save Settings'}
          </button>
        </div>
      </form>
    </div>
  );
};
