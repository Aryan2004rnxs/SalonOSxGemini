import React from 'react';

interface LiveStatusBadgeProps {
  status: 'present' | 'absent' | 'half_day' | 'on_leave' | 'holiday' | 'week_off' | 'pending' | string;
  badgeText?: string;
  size?: 'sm' | 'md' | 'lg';
}

export const LiveStatusBadge: React.FC<LiveStatusBadgeProps> = ({ status, badgeText, size = 'md' }) => {
  const normStatus = (status || '').toLowerCase();

  let badgeClass = 'att-badge-out';
  let defaultLabel = 'OUT';

  if (normStatus === 'present' || normStatus === 'in') {
    badgeClass = 'att-badge-in';
    defaultLabel = 'IN FLOOR';
  } else if (normStatus === 'absent') {
    badgeClass = 'att-badge-absent';
    defaultLabel = 'ABSENT';
  } else if (normStatus === 'half_day') {
    badgeClass = 'att-badge-out';
    defaultLabel = 'HALF DAY';
  } else if (normStatus === 'on_leave' || normStatus === 'leave') {
    badgeClass = 'att-badge-leave';
    defaultLabel = 'ON LEAVE';
  } else if (normStatus === 'holiday' || normStatus === 'week_off') {
    badgeClass = 'att-badge-off';
    defaultLabel = normStatus === 'holiday' ? 'HOLIDAY' : 'WEEK OFF';
  }

  const fontStyle = size === 'lg' ? { fontSize: '0.875rem', padding: '0.5rem 1rem' } : size === 'sm' ? { fontSize: '0.6875rem', padding: '0.2rem 0.5rem' } : {};

  return (
    <span className={`att-badge ${badgeClass}`} style={fontStyle}>
      <span className="att-badge-dot" />
      <span>{badgeText || defaultLabel}</span>
    </span>
  );
};
