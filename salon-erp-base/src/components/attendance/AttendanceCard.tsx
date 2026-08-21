import React from 'react';

interface AttendanceCardRow {
  label: string;
  value: string;
  emphasis?: boolean;
}

interface AttendanceCardProps {
  title?: string;
  rows: AttendanceCardRow[];
}

export const AttendanceCard: React.FC<AttendanceCardProps> = ({
  title = 'Live Attendance Status',
  rows,
}) => {
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm my-2">
      <div className="flex items-center justify-between border-b border-gray-100 pb-2.5 mb-3">
        <h4 className="font-semibold text-gray-900 text-sm flex items-center gap-2">
          <span className="h-2 w-2 rounded-full bg-emerald-500 animate-ping" />
          {title}
        </h4>
        <span className="text-xs text-gray-500 font-medium">{rows.length} Staff Listed</span>
      </div>

      <div className="space-y-2">
        {rows.map((row, idx) => (
          <div
            key={idx}
            className={`flex items-center justify-between text-xs py-1.5 px-2.5 rounded-lg ${
              row.emphasis ? 'bg-emerald-50 text-emerald-900 font-medium' : 'bg-gray-50 text-gray-700'
            }`}
          >
            <span>{row.label}</span>
            <span className={row.emphasis ? 'font-semibold text-emerald-700' : 'text-gray-500'}>
              {row.value}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};
