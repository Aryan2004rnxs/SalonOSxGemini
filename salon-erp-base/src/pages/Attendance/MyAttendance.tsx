import React, { useEffect, useState } from 'react';
import { checkInStaff, checkOutStaff, fetchAttendanceSettings } from '../../api/attendance';
import type { AttendanceSettings } from '../../types/attendance';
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
    return <div className="page-loader">Loading attendance portal...</div>;
  }

  const selfCheckinEnabled = settings?.self_checkin_enabled ?? false;

  return (
    <div className="space-y-6" style={{ maxWidth: '600px', margin: '0 auto' }}>
      <div className="att-section-header">
        <div>
          <h1 className="att-h1">My Attendance</h1>
          <p className="att-subtext">Self-service check-in and punch status</p>
        </div>
      </div>

      {msg && (
        <div className={`att-card ${msg.startsWith('Error') ? 'att-badge-absent' : 'att-badge-in'}`} style={{ padding: '1rem' }}>
          {msg}
        </div>
      )}

      {/* Check In Action Box */}
      <div className="att-card" style={{ textAlign: 'center', padding: '2.5rem 1.5rem' }}>
        <div style={{ marginBottom: '1.5rem', display: 'flex', justifyContent: 'center' }}>
          <LiveStatusBadge status={isCheckedIn ? 'present' : 'absent'} badgeText={isCheckedIn ? `IN FLOOR (since ${inTime})` : 'NOT CHECKED IN'} size="lg" />
        </div>

        {selfCheckinEnabled ? (
          <div className="space-y-4">
            <button
              onClick={handleStartPunch}
              disabled={actionLoading}
              className={`att-btn ${isCheckedIn ? 'att-btn-danger' : 'att-btn-emerald'}`}
              style={{ width: '100%', padding: '1rem', fontSize: '1rem', fontWeight: 700, borderRadius: 'var(--radius-lg)' }}
            >
              {actionLoading ? 'Verifying & Processing...' : isCheckedIn ? 'CHECK OUT NOW' : 'CHECK IN NOW'}
            </button>
            
            <div style={{ display: 'flex', justifyContent: 'center', gap: '1rem', fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>
              {settings?.require_geofence && <span>📍 Geofence Active</span>}
              {settings?.require_photo_on_checkin && <span>📷 Selfie Check Active</span>}
            </div>
          </div>
        ) : (
          <div style={{ padding: '1rem', background: 'var(--bg-tertiary)', borderRadius: 'var(--radius-md)', fontSize: '0.8125rem', color: 'var(--text-secondary)' }}>
            Self check-in is disabled for this branch. Please ask the receptionist or manager to mark your attendance.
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
