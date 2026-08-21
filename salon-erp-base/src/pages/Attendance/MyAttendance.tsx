import React, { useEffect, useState } from 'react';
import { checkInStaff, checkOutStaff, fetchAttendanceSettings } from '../../api/attendance';
import { AttendanceSettings } from '../../types/attendance';
import { LiveStatusBadge } from '../../components/attendance/LiveStatusBadge';
import { SelfieCaptureModal } from '../../components/attendance/SelfieCaptureModal';
import { getCurrentPosition, calculateDistanceMeters } from '../../utils/geofence';

export const MyAttendance: React.FC = () => {
  const [isCheckedIn, setIsCheckedIn] = useState<boolean>(false);
  const [inTime, setInTime] = useState<string | null>(null);
  const [settings, setSettings] = useState<AttendanceSettings | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [actionLoading, setActionLoading] = useState<boolean>(false);
  const [showSelfieModal, setShowSelfieModal] = useState<boolean>(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    fetchAttendanceSettings()
      .then((res) => setSettings(res.settings || null))
      .catch(() => setSettings(null))
      .finally(() => setLoading(false));
  }, []);

  const handleStartPunch = async () => {
    setMsg(null);

    // 1. Check Geofence if required
    if (settings?.require_geofence) {
      try {
        setActionLoading(true);
        const pos = await getCurrentPosition();
        const userLat = pos.coords.latitude;
        const userLng = pos.coords.longitude;
        const targetLat = settings.geofence_lat || 0;
        const targetLng = settings.geofence_lng || 0;
        const radius = settings.geofence_radius_meters || 100;

        const dist = calculateDistanceMeters(userLat, userLng, targetLat, targetLng);
        if (dist > radius) {
          setMsg(`Error: You are ${Math.round(dist)}m away from the salon (allowed radius: ${radius}m). Please check in from the salon.`);
          setActionLoading(false);
          return;
        }
      } catch (err: any) {
        setMsg(`Error: Location verification failed: ${err.message}`);
        setActionLoading(false);
        return;
      } finally {
        setActionLoading(false);
      }
    }

    // 2. Check Photo if required
    if (settings?.require_photo_on_checkin && !isCheckedIn) {
      setShowSelfieModal(true);
      return;
    }

    // Execute punch directly
    await executePunch();
  };

  const executePunch = async (photoBlob?: Blob) => {
    setActionLoading(true);
    setMsg(null);
    try {
      let photoUrl: string | undefined;
      if (photoBlob) {
        // Mock photo URL or blob reference
        photoUrl = `https://storage.salon/selfies/${Date.now()}.jpg`;
      }

      if (isCheckedIn) {
        await checkOutStaff(undefined, false, { out_photo_url: photoUrl });
        setIsCheckedIn(false);
        setInTime(null);
        setMsg('Successfully checked out!');
      } else {
        await checkInStaff(undefined, false, { in_photo_url: photoUrl });
        setIsCheckedIn(true);
        setInTime(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
        setMsg('Successfully checked in!');
      }
    } catch (err: any) {
      setMsg(`Error: ${err.message}`);
    } finally {
      setActionLoading(false);
      setShowSelfieModal(false);
    }
  };

  if (loading) {
    return <div className="p-8 text-center text-sm text-gray-500">Loading attendance portal...</div>;
  }

  const selfCheckinEnabled = settings?.self_checkin_enabled ?? false;

  return (
    <div className="p-6 max-w-2xl mx-auto space-y-6">
      <div className="border-b border-gray-200 pb-4">
        <h1 className="text-2xl font-bold text-gray-900 tracking-tight">My Attendance</h1>
        <p className="text-sm text-gray-500">Self-service check-in and attendance history</p>
      </div>

      {msg && (
        <div className={`p-4 rounded-xl text-sm font-medium ${msg.startsWith('Error') ? 'bg-rose-50 text-rose-700 border border-rose-200' : 'bg-emerald-50 text-emerald-700 border border-emerald-200'}`}>
          {msg}
        </div>
      )}

      {/* Check In Action Box */}
      <div className="bg-white rounded-2xl border border-gray-200 p-8 shadow-sm text-center space-y-4">
        <div className="flex justify-center">
          <LiveStatusBadge status={isCheckedIn ? 'present' : 'absent'} badgeText={isCheckedIn ? `IN FLOOR (since ${inTime})` : 'NOT CHECKED IN'} size="lg" />
        </div>

        {selfCheckinEnabled ? (
          <div className="space-y-3 pt-2">
            <button
              onClick={handleStartPunch}
              disabled={actionLoading}
              className={`w-full py-4 text-base font-bold rounded-xl shadow-md transition-all ${
                isCheckedIn
                  ? 'bg-rose-600 hover:bg-rose-700 text-white'
                  : 'bg-emerald-600 hover:bg-emerald-700 text-white'
              } disabled:opacity-50`}
            >
              {actionLoading ? 'Verifying & Processing...' : isCheckedIn ? 'CHECK OUT' : 'CHECK IN NOW'}
            </button>
            
            <div className="flex justify-center gap-4 text-xs text-gray-400">
              {settings?.require_geofence && <span>📍 Geofence Active</span>}
              {settings?.require_photo_on_checkin && <span>📷 Selfie Check Active</span>}
            </div>
          </div>
        ) : (
          <div className="p-4 bg-amber-50 rounded-xl text-xs text-amber-800 border border-amber-200">
            Self check-in is disabled for this branch. Please ask the receptionist or branch manager to mark your attendance.
          </div>
        )}
      </div>

      {showSelfieModal && (
        <SelfieCaptureModal
          onCapture={(blob) => executePunch(blob)}
          onCancel={() => setShowSelfieModal(false)}
        />
      )}
    </div>
  );
};
