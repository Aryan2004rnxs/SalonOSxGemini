import { useState } from 'react';
import { Loader2, Check, Info } from 'lucide-react';
import {
  updateOperatingHour, weekdayLabel,
  type OperatingHourRow,
} from '../../services/bookingSetupService';

/**
 * Weekly operating hours. Every branch is seeded with exactly one row per day of the
 * week by migration 001's seed_default_operating_hours() trigger (10:00–20:00, Monday
 * off by default), so this tab always has 7 rows to edit — never an empty state, never
 * an insert. Split shifts (two rows for one day) exist in the schema but aren't
 * exposed here; the DB supports it, this UI just doesn't offer it yet.
 */

type Props = {
  branchId: string;
  hours: OperatingHourRow[];
  onChange: (h: OperatingHourRow[]) => void;
};

export default function HoursTab({ hours, onChange }: Props) {
  const [savingId, setSavingId] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [errorId, setErrorId] = useState<string | null>(null);

  const sorted = [...hours].sort((a, b) => a.day_of_week - b.day_of_week);

  async function save(row: OperatingHourRow, patch: Partial<Pick<OperatingHourRow, 'open_time' | 'close_time' | 'is_closed'>>) {
    setSavingId(row.id);
    setErrorId(null);
    const next = { ...row, ...patch };

    // Guard the one constraint the DB enforces (boh_time_order): close must be after
    // open unless the day is marked closed. Catching it here avoids a round trip for
    // the most common mistake (dragging open time past close time).
    if (!next.is_closed && next.close_time <= next.open_time) {
      setErrorId(row.id);
      setSavingId(null);
      return;
    }

    try {
      await updateOperatingHour(row.id, patch);
      onChange(hours.map((h) => (h.id === row.id ? next : h)));
      setSavedId(row.id);
      setTimeout(() => setSavedId((cur) => (cur === row.id ? null : cur)), 1400);
    } catch {
      setErrorId(row.id);
    } finally {
      setSavingId(null);
    }
  }

  return (
    <div className="bset-section">
      <p className="bset-section-title">Weekly hours</p>
      <div className="bset-card">
        <div className="bset-capacity-note" style={{ marginTop: 0, marginBottom: '0.75rem' }}>
          <Info size={14} />
          <p>Customers can only book within these hours. Mark a day closed for your weekly day off.</p>
        </div>

        <div className="bset-hours-list">
          {sorted.map((row) => (
            <div className="bset-hours-row" key={row.id}>
              <div className="bset-hours-header">
                <span className="bset-hours-day">{weekdayLabel(row.day_of_week)}</span>
                <div className="bset-hours-action">
                  {savingId === row.id && <Loader2 size={14} className="auth-spinner" />}
                  {savedId === row.id && <Check size={14} color="#22c55e" />}
                  <button
                    className={`bset-switch ${!row.is_closed ? 'on' : ''}`}
                    onClick={() => save(row, { is_closed: !row.is_closed })}
                    disabled={savingId === row.id}
                    role="switch"
                    aria-checked={!row.is_closed}
                    aria-label={`${weekdayLabel(row.day_of_week)} open`}
                    title={row.is_closed ? 'Mark open' : 'Mark closed'}
                  />
                </div>
              </div>

              <div className="bset-hours-body">
                {row.is_closed ? (
                  <span className="bset-hours-closed">Closed</span>
                ) : (
                  <div className="bset-hours-times">
                    <input
                      type="time"
                      value={row.open_time.slice(0, 5)}
                      onChange={(e) => save(row, { open_time: `${e.target.value}:00` })}
                      disabled={savingId === row.id}
                    />
                    <span>to</span>
                    <input
                      type="time"
                      value={row.close_time.slice(0, 5)}
                      onChange={(e) => save(row, { close_time: `${e.target.value}:00` })}
                      disabled={savingId === row.id}
                    />
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>

        {errorId && (
          <p className="bset-error-text">Closing time must be after opening time.</p>
        )}
      </div>
    </div>
  );
}
