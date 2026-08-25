import React, { useEffect, useState } from 'react';
import { fetchFloorRoster, checkInStaff, checkOutStaff, submitAttendanceCorrection, quickMarkStatus } from '../../api/attendance';
import type { RosterMember } from '../../types/attendance';
import { LiveStatusBadge } from '../../components/attendance/LiveStatusBadge';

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

function calculateShiftCountdown(
  firstIn: string | null,
  _lastOut: string | null,
  isCurrentlyIn: boolean,
  shiftStart = '10:00',
  shiftEnd = '19:00',
  isPastDate = false
): { label: string; text: string; color: string; isEndingSoon: boolean } {
  if (isPastDate) {
    return {
      label: 'Past Date',
      text: `✓ Date Closed`,
      color: 'var(--text-tertiary)',
      isEndingSoon: false,
    };
  }

  const now = new Date();
  const [sH, sM] = shiftStart.split(':').map(Number);
  const [eH, eM] = shiftEnd.split(':').map(Number);

  const startTime = new Date();
  startTime.setHours(sH, sM, 0, 0);

  const endTime = new Date();
  endTime.setHours(eH, eM, 0, 0);

  if (isCurrentlyIn) {
    const remainingMs = endTime.getTime() - now.getTime();
    if (remainingMs > 0) {
      const remMins = Math.floor(remainingMs / 60000);
      const hrs = Math.floor(remMins / 60);
      const mins = remMins % 60;
      const text = hrs > 0 ? `${hrs}h ${mins}m left` : `${mins}m left`;
      const isEndingSoon = remMins <= 30;
      return {
        label: 'Shift Remaining',
        text: `⏳ ${text}`,
        color: isEndingSoon ? '#f59e0b' : '#10b981',
        isEndingSoon,
      };
    } else {
      const overMins = Math.floor((now.getTime() - endTime.getTime()) / 60000);
      const hrs = Math.floor(overMins / 60);
      const mins = overMins % 60;
      const text = hrs > 0 ? `+${hrs}h ${mins}m overtime` : `+${mins}m overtime`;
      return {
        label: 'Shift Time Over',
        text: `🔥 ${text}`,
        color: '#ef4444',
        isEndingSoon: true,
      };
    }
  } else if (!firstIn) {
    const untilStartMs = startTime.getTime() - now.getTime();
    if (untilStartMs > 0) {
      const startMins = Math.floor(untilStartMs / 60000);
      const hrs = Math.floor(startMins / 60);
      const mins = startMins % 60;
      const text = hrs > 0 ? `Starts in ${hrs}h ${mins}m` : `Starts in ${mins}m`;
      return {
        label: 'Shift Countdown',
        text: `⏱️ ${text}`,
        color: '#3b82f6',
        isEndingSoon: false,
      };
    } else {
      return {
        label: 'Shift Active',
        text: `⚠️ Not checked in`,
        color: '#ef4444',
        isEndingSoon: true,
      };
    }
  } else {
    return {
      label: 'Shift Complete',
      text: `✓ Shift Done`,
      color: 'var(--text-tertiary)',
      isEndingSoon: false,
    };
  }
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

export const AttendanceDashboard: React.FC = () => {
  const todayISO = new Date().toISOString().substring(0, 10);
  const [selectedDate, setSelectedDate] = useState<string>(todayISO);
  const [roster, setRoster] = useState<RosterMember[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [correctingMember, setCorrectingMember] = useState<RosterMember | null>(null);
  const [correctionReason, setCorrectionReason] = useState<string>('');
  const [newStatus, setNewStatus] = useState<string>('present');
  const [submittingCorrection, setSubmittingCorrection] = useState<boolean>(false);
  const [actionLoading, setActionLoading] = useState<{ id: string; action: string } | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [_ticker, setTicker] = useState<number>(0);

  const isPastDate = selectedDate < todayISO;

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  const loadRosterForDate = async (dStr: string) => {
    setLoading(true);
    try {
      const res = await fetchFloorRoster(dStr);
      setRoster(res.roster || []);
    } catch (err: any) {
      console.error('Failed to load roster:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadRosterForDate(selectedDate);
    const timer = setInterval(() => {
      setTicker((t) => t + 1);
    }, 10000);
    return () => clearInterval(timer);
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

  const handleToday = () => {
    setSelectedDate(todayISO);
  };

  const handleQuickMarkAbsent = async (user: RosterMember) => {
    setActionLoading({ id: user.user_id, action: 'absent' });
    try {
      await quickMarkStatus(user.user_id, 'absent', selectedDate);
      showToast(`✓ Marked ${user.display_name} as Absent`);
      await loadRosterForDate(selectedDate);
    } catch (err: any) {
      alert(err.message || 'Failed to mark absent');
    } finally {
      setActionLoading(null);
    }
  };

  const handleCheckIn = async (user: RosterMember) => {
    setActionLoading({ id: user.user_id, action: 'checkin' });
    try {
      await checkInStaff(user.user_id, true, { target_date: selectedDate });
      showToast(`✓ Checked in ${user.display_name} successfully!`);
      await loadRosterForDate(selectedDate);
    } catch (err: any) {
      alert(err.message || 'Check-in failed');
    } finally {
      setActionLoading(null);
    }
  };

  const handleTakeBreak = async (user: RosterMember) => {
    setActionLoading({ id: user.user_id, action: 'break' });
    try {
      await checkOutStaff(user.user_id, true, { target_date: selectedDate, is_break: true });
      showToast(`☕ ${user.display_name} is now on break`);
      await loadRosterForDate(selectedDate);
    } catch (err: any) {
      alert(err.message || 'Break failed');
    } finally {
      setActionLoading(null);
    }
  };

  const handleEndShift = async (user: RosterMember) => {
    setActionLoading({ id: user.user_id, action: 'end_shift' });
    try {
      await checkOutStaff(user.user_id, true, { target_date: selectedDate, is_break: false });
      showToast(`🚪 Ended shift for ${user.display_name}`);
      await loadRosterForDate(selectedDate);
    } catch (err: any) {
      alert(err.message || 'End shift failed');
    } finally {
      setActionLoading(null);
    }
  };

  const handleCorrectionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!correctingMember || !correctionReason.trim()) return;
    setSubmittingCorrection(true);
    try {
      await submitAttendanceCorrection('attendance', correctingMember.user_id, correctionReason.trim(), {
        status: newStatus,
      }, selectedDate);
      showToast(`✓ Updated status for ${correctingMember.display_name}`);
      setCorrectingMember(null);
      setCorrectionReason('');
      await loadRosterForDate(selectedDate);
    } catch (err: any) {
      alert(err.message || 'Correction failed');
    } finally {
      setSubmittingCorrection(false);
    }
  };

  const now = new Date();

  return (
    <div className="space-y-6">
      {/* Success Toast Banner */}
      {toastMessage && (
        <div style={{
          backgroundColor: '#10b981',
          color: '#ffffff',
          padding: '0.75rem 1.25rem',
          borderRadius: '0.5rem',
          fontWeight: 700,
          fontSize: '0.875rem',
          boxShadow: '0 4px 12px rgba(16, 185, 129, 0.25)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between'
        }}>
          <span>{toastMessage}</span>
          <button onClick={() => setToastMessage(null)} style={{ background: 'none', border: 'none', color: '#fff', cursor: 'pointer', fontWeight: 800 }}>✕</button>
        </div>
      )}

      {/* Date Selector Header Bar */}
      <div className="att-section-header">
        <div>
          <h1 className="att-h1">Attendance Floor Roster</h1>
          <p className="att-subtext">Real-time IST attendance & historical logs for {selectedDate}</p>
        </div>

        {/* Date Selector Controls */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', backgroundColor: 'var(--bg-secondary)', padding: '0.4rem 0.75rem', borderRadius: 'var(--radius-lg)', border: '1px solid var(--border-color)', flexWrap: 'wrap' }}>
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

          {selectedDate !== todayISO && (
            <button onClick={handleToday} className="att-btn att-btn-emerald att-btn-sm">
              Today
            </button>
          )}

          <button onClick={() => loadRosterForDate(selectedDate)} className="att-btn att-btn-secondary att-btn-sm">
            🔄 Refresh
          </button>
        </div>
      </div>

      {/* 1. DESKTOP VIEW: Table View (> 768px) */}
      <div className="att-desktop-table">
        <div className="att-table-box">
          <table className="att-table">
            <thead>
              <tr>
                <th className="att-th">Staff Member</th>
                <th className="att-th">Role</th>
                <th className="att-th">Status</th>
                <th className="att-th">Check-In / Out (IST)</th>
                <th className="att-th">Shift Info</th>
                <th className="att-th">Shift Timer</th>
                <th className="att-th" style={{ textAlign: 'right' }}>Quick Actions</th>
              </tr>
            </thead>
            <tbody>
              {roster.map((member) => {
                const pInfo = getPunctualityAndStatus(
                  member.first_in_time || null,
                  member.last_out_time || null,
                  member.status,
                  member.shift_start || '10:00',
                  member.shift_end || '19:00',
                  member.grace_period_minutes || 15,
                  isPastDate
                );

                const isCurrentlyIn = !isPastDate && (member.badge === 'IN' || !!member.open_session_id);

                const [sH, sM] = (member.shift_start || '10:00').split(':').map(Number);
                const preWindowTime = new Date();
                preWindowTime.setHours(sH, sM - 30, 0, 0);

                const isPreWindowOpen = isPastDate || now >= preWindowTime;

                const [eH, eM] = (member.shift_end || '19:00').split(':').map(Number);
                const shiftEndTime = new Date();
                shiftEndTime.setHours(eH, eM, 0, 0);

                const isShiftEnded = isPastDate || (member.first_in_time != null && member.last_out_time != null) || (!isCurrentlyIn && now > shiftEndTime && member.first_in_time != null);

                const countdown = calculateShiftCountdown(
                  member.first_in_time || null,
                  member.last_out_time || null,
                  isCurrentlyIn,
                  member.shift_start || '10:00',
                  member.shift_end || '19:00',
                  isPastDate
                );

                const isLoading = actionLoading?.id === member.user_id;

                return (
                  <tr key={member.user_id} className="att-tr">
                    <td className="att-td" style={{ fontWeight: 700, fontSize: '0.875rem' }}>
                      {member.display_name}
                    </td>
                    <td className="att-td" style={{ color: 'var(--text-secondary)', fontSize: '0.75rem', fontWeight: 600 }}>
                      {member.role}
                    </td>
                    <td className="att-td">
                      <LiveStatusBadge status={pInfo.effectiveStatus} badgeText={isCurrentlyIn ? 'IN FLOOR' : member.first_in_time && !isCurrentlyIn && !member.last_out_time ? 'ON BREAK' : undefined} />
                    </td>
                    <td className="att-td" style={{ fontFamily: 'monospace', fontSize: '0.75rem' }}>
                      {member.first_in_time ? (
                        <div>
                          <div>IN: {formatISTTime(member.first_in_time)}</div>
                          {member.last_out_time && <div style={{ color: 'var(--text-secondary)' }}>OUT: {formatISTTime(member.last_out_time)}</div>}
                        </div>
                      ) : (
                        <span style={{ color: 'var(--text-tertiary)' }}>--</span>
                      )}
                    </td>
                    <td className="att-td">
                      <div style={{ fontSize: '0.75rem' }}>
                        <div style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{member.shift_name || 'General Shift'}</div>
                        <div style={{ color: 'var(--text-secondary)', fontSize: '0.6875rem' }}>{member.shift_start || '10:00'} - {member.shift_end || '19:00'}</div>
                        {pInfo.isLate ? (
                          <span style={{ color: '#ef4444', fontWeight: 700 }}>{pInfo.lateText}</span>
                        ) : (
                          <span style={{ color: '#10b981', fontWeight: 600 }}>{pInfo.lateText}</span>
                        )}
                      </div>
                    </td>
                    <td className="att-td">
                      <div style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        padding: '0.25rem 0.6rem',
                        borderRadius: 'var(--radius-full)',
                        fontSize: '0.75rem',
                        fontWeight: 700,
                        backgroundColor: `${countdown.color}15`,
                        color: countdown.color,
                        border: `1px solid ${countdown.color}30`,
                        fontFamily: 'monospace'
                      }}>
                        {countdown.text}
                      </div>
                    </td>
                    <td className="att-td" style={{ textAlign: 'right' }}>
                      <div style={{ display: 'flex', gap: '0.375rem', justifyContent: 'flex-end', alignItems: 'center' }}>
                        {isCurrentlyIn ? (
                          <>
                            <button
                              onClick={() => handleTakeBreak(member)}
                              disabled={isLoading}
                              className="att-btn att-btn-warning"
                              style={{ padding: '0.4rem 0.7rem', fontSize: '0.75rem' }}
                            >
                              {isLoading && actionLoading?.action === 'break' ? (
                                <span className="att-spinner">⏳ Logging...</span>
                              ) : (
                                '☕ Take Break'
                              )}
                            </button>
                            <button
                              onClick={() => handleEndShift(member)}
                              disabled={isLoading}
                              className="att-btn att-btn-danger"
                              style={{ padding: '0.4rem 0.7rem', fontSize: '0.75rem' }}
                            >
                              {isLoading && actionLoading?.action === 'end_shift' ? (
                                <span className="att-spinner">⏳ Ending...</span>
                              ) : (
                                '🚪 End Shift'
                              )}
                            </button>
                          </>
                        ) : isShiftEnded || member.status === 'absent' ? (
                          <span style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--text-tertiary)', padding: '0.4rem 0.6rem' }}>
                            ✓ Shift Completed
                          </span>
                        ) : !isPreWindowOpen ? (
                          <span style={{ fontSize: '0.75rem', fontWeight: 600, color: '#3b82f6', padding: '0.4rem 0.6rem' }}>
                            Check-in opens {formatISTTime(preWindowTime.toISOString())}
                          </span>
                        ) : (
                          <>
                            <button
                              onClick={() => handleCheckIn(member)}
                              disabled={isLoading}
                              className="att-btn att-btn-emerald"
                              style={{ padding: '0.4rem 0.8rem', fontSize: '0.75rem' }}
                            >
                              {isLoading && actionLoading?.action === 'checkin' ? (
                                <span className="att-spinner">⏳ Punching...</span>
                              ) : (
                                member.first_in_time ? '⏱️ Return from Break' : '⏱️ Check In'
                              )}
                            </button>
                            {!member.first_in_time && (
                              <button
                                onClick={() => handleQuickMarkAbsent(member)}
                                disabled={isLoading}
                                className="att-btn att-btn-secondary"
                                style={{ padding: '0.4rem 0.6rem', fontSize: '0.75rem', color: '#ef4444', borderColor: 'rgba(239, 68, 68, 0.3)' }}
                              >
                                {isLoading && actionLoading?.action === 'absent' ? (
                                  <span className="att-spinner">⏳ Saving...</span>
                                ) : (
                                  '✗ Absent'
                                )}
                              </button>
                            )}
                          </>
                        )}

                        <button
                          onClick={() => {
                            setCorrectingMember(member);
                            setNewStatus(member.status || 'present');
                          }}
                          disabled={isLoading}
                          className="att-btn att-btn-secondary att-btn-sm"
                          style={{ padding: '0.4rem 0.5rem', fontSize: '0.75rem' }}
                        >
                          Edit
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}

              {roster.length === 0 && !loading && (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: '2.5rem', color: 'var(--text-tertiary)' }}>
                    No staff members assigned to this branch yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 2. MOBILE VIEW: Native Mobile Cards System (< 768px) */}
      <div className="att-mobile-cards">
        {roster.map((member) => {
          const pInfo = getPunctualityAndStatus(
            member.first_in_time || null,
            member.last_out_time || null,
            member.status,
            member.shift_start || '10:00',
            member.shift_end || '19:00',
            member.grace_period_minutes || 15,
            isPastDate
          );

          const isCurrentlyIn = !isPastDate && (member.badge === 'IN' || !!member.open_session_id);

          const [sH, sM] = (member.shift_start || '10:00').split(':').map(Number);
          const preWindowTime = new Date();
          preWindowTime.setHours(sH, sM - 30, 0, 0);

          const isPreWindowOpen = isPastDate || now >= preWindowTime;

          const [eH, eM] = (member.shift_end || '19:00').split(':').map(Number);
          const shiftEndTime = new Date();
          shiftEndTime.setHours(eH, eM, 0, 0);

          const isShiftEnded = isPastDate || (member.first_in_time != null && member.last_out_time != null) || (!isCurrentlyIn && now > shiftEndTime && member.first_in_time != null);

          const countdown = calculateShiftCountdown(
            member.first_in_time || null,
            member.last_out_time || null,
            isCurrentlyIn,
            member.shift_start || '10:00',
            member.shift_end || '19:00',
            isPastDate
          );

          const isLoading = actionLoading?.id === member.user_id;

          return (
            <div key={member.user_id} className="att-mobile-card">
              <div className="att-mobile-card-header">
                <div>
                  <div className="att-mobile-staff-name">{member.display_name}</div>
                  <div className="att-mobile-staff-role">{member.role}</div>
                </div>
                <LiveStatusBadge status={pInfo.effectiveStatus} badgeText={isCurrentlyIn ? 'IN FLOOR' : member.first_in_time && !isCurrentlyIn && !member.last_out_time ? 'ON BREAK' : undefined} />
              </div>

              <div className="att-mobile-card-body">
                <div className="att-mobile-info-row">
                  <span className="att-mobile-lbl">Shift Info:</span>
                  <span style={{ fontWeight: 600 }}>{member.shift_name || 'General Shift'} ({member.shift_start || '10:00'} - {member.shift_end || '19:00'})</span>
                </div>

                <div className="att-mobile-info-row">
                  <span className="att-mobile-lbl">Check-In (IST):</span>
                  <span style={{ fontFamily: 'monospace', fontWeight: 600 }}>{formatISTTime(member.first_in_time)}</span>
                </div>

                {member.last_out_time && (
                  <div className="att-mobile-info-row">
                    <span className="att-mobile-lbl">Check-Out (IST):</span>
                    <span style={{ fontFamily: 'monospace', fontWeight: 600 }}>{formatISTTime(member.last_out_time)}</span>
                  </div>
                )}

                {pInfo.isLate && (
                  <div className="att-mobile-late-badge">
                    {pInfo.lateText}
                  </div>
                )}

                <div className="att-mobile-info-row" style={{ marginTop: '0.25rem' }}>
                  <span className="att-mobile-lbl">Shift Timer:</span>
                  <span className="att-mobile-timer-pill" style={{ backgroundColor: `${countdown.color}15`, color: countdown.color, border: `1px solid ${countdown.color}30` }}>
                    {countdown.text}
                  </span>
                </div>
              </div>

              <div className="att-mobile-card-actions">
                {isCurrentlyIn ? (
                  <>
                    <button
                      onClick={() => handleTakeBreak(member)}
                      disabled={isLoading}
                      className="att-btn att-btn-warning"
                    >
                      {isLoading && actionLoading?.action === 'break' ? '⏳ Logging...' : '☕ Break'}
                    </button>
                    <button
                      onClick={() => handleEndShift(member)}
                      disabled={isLoading}
                      className="att-btn att-btn-danger"
                    >
                      {isLoading && actionLoading?.action === 'end_shift' ? '⏳ Ending...' : '🚪 End Shift'}
                    </button>
                  </>
                ) : isShiftEnded || member.status === 'absent' ? (
                  <div style={{ flex: 1, textAlign: 'center', fontSize: '0.8125rem', fontWeight: 700, color: 'var(--text-tertiary)', padding: '0.5rem' }}>
                    ✓ Shift Completed
                  </div>
                ) : !isPreWindowOpen ? (
                  <div style={{ flex: 1, textAlign: 'center', fontSize: '0.8125rem', fontWeight: 700, color: '#3b82f6', padding: '0.5rem' }}>
                    Check-in opens {formatISTTime(preWindowTime.toISOString())}
                  </div>
                ) : (
                  <>
                    <button
                      onClick={() => handleCheckIn(member)}
                      disabled={isLoading}
                      className="att-btn att-btn-emerald"
                    >
                      {isLoading && actionLoading?.action === 'checkin' ? '⏳ Punching...' : member.first_in_time ? '⏱️ Return' : '⏱️ Check In'}
                    </button>
                    {!member.first_in_time && (
                      <button
                        onClick={() => handleQuickMarkAbsent(member)}
                        disabled={isLoading}
                        className="att-btn att-btn-secondary"
                        style={{ color: '#ef4444' }}
                      >
                        {isLoading && actionLoading?.action === 'absent' ? '⏳ Saving...' : '✗ Absent'}
                      </button>
                    )}
                  </>
                )}

                <button
                  onClick={() => {
                    setCorrectingMember(member);
                    setNewStatus(member.status || 'present');
                  }}
                  disabled={isLoading}
                  className="att-btn att-btn-secondary"
                  style={{ flex: '0 0 auto', padding: '0.6rem 0.8rem' }}
                >
                  Edit
                </button>
              </div>
            </div>
          );
        })}

        {roster.length === 0 && !loading && (
          <div style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-tertiary)', background: 'var(--bg-primary)', borderRadius: '0.75rem', border: '1px solid var(--border-color)' }}>
            No staff members assigned to this branch yet.
          </div>
        )}
      </div>

      {/* Correction Modal */}
      {correctingMember && (
        <div className="att-modal-backdrop">
          <form onSubmit={handleCorrectionSubmit} className="att-modal-box">
            <h3 style={{ fontSize: '1.125rem', fontWeight: 700, marginBottom: '1rem' }}>
              Attendance Correction for {correctingMember.display_name} ({selectedDate})
            </h3>

            <div className="att-form-group">
              <label className="att-label">New Attendance Status</label>
              <select
                value={newStatus}
                onChange={(e) => setNewStatus(e.target.value)}
                className="att-select"
              >
                <option value="present">Present</option>
                <option value="absent">Absent</option>
                <option value="half_day">Half Day</option>
                <option value="on_leave">On Leave</option>
                <option value="week_off">Week Off</option>
                <option value="holiday">Holiday</option>
              </select>
            </div>

            <div className="att-form-group">
              <label className="att-label">Reason for Correction (Required for Audit Log)</label>
              <textarea
                value={correctionReason}
                onChange={(e) => setCorrectionReason(e.target.value)}
                required
                rows={3}
                placeholder="State why this record is being updated..."
                className="att-textarea"
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '1rem' }}>
              <button
                type="button"
                onClick={() => setCorrectingMember(null)}
                className="att-btn att-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submittingCorrection || !correctionReason.trim()}
                className="att-btn att-btn-primary"
              >
                {submittingCorrection ? 'Saving...' : 'Apply Correction'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
