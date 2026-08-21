import React from 'react';

interface LiveStatusBadgeProps {
  status: 'present' | 'absent' | 'half_day' | 'on_leave' | 'holiday' | 'week_off' | 'pending' | string;
  badgeText?: string;
  size?: 'sm' | 'md' | 'lg';
}

export const LiveStatusBadge: React.FC<LiveStatusBadgeProps> = ({
  status,
  badgeText,
  size = 'md',
}) => {
  let bgColor = 'bg-gray-100 text-gray-700 border-gray-300';
  let dotColor = 'bg-gray-400';
  let text = badgeText || status.toUpperCase().replace('_', ' ');

  switch (status.toLowerCase()) {
    case 'in':
    case 'present':
      bgColor = 'bg-emerald-50 text-emerald-700 border-emerald-200';
      dotColor = 'bg-emerald-500 animate-pulse';
      text = badgeText || 'IN FLOOR';
      break;
    case 'out':
    case 'half_day':
      bgColor = 'bg-amber-50 text-amber-700 border-amber-200';
      dotColor = 'bg-amber-500';
      text = badgeText || 'OUT / HALF DAY';
      break;
    case 'absent':
      bgColor = 'bg-rose-50 text-rose-700 border-rose-200';
      dotColor = 'bg-rose-500';
      text = badgeText || 'ABSENT';
      break;
    case 'on_leave':
      bgColor = 'bg-sky-50 text-sky-700 border-sky-200';
      dotColor = 'bg-sky-500';
      text = badgeText || 'ON LEAVE';
      break;
    case 'holiday':
    case 'week_off':
      bgColor = 'bg-purple-50 text-purple-700 border-purple-200';
      dotColor = 'bg-purple-500';
      text = badgeText || 'OFF DAY';
      break;
  }

  const sizeClasses =
    size === 'sm' ? 'px-2 py-0.5 text-xs' : size === 'lg' ? 'px-3.5 py-1.5 text-sm font-semibold' : 'px-2.5 py-1 text-xs font-medium';

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border ${bgColor} ${sizeClasses}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${dotColor}`} />
      {text}
    </span>
  );
};
