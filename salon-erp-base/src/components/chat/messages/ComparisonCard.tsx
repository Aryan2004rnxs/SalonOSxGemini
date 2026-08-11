import clsx from 'clsx';
import type { ComparisonCard as ComparisonCardData } from '../types';

type ComparisonCardProps = Omit<ComparisonCardData, 'type' | 'kind'>;

/**
 * The analyst's period-comparison card (doc 09 §3 `comparison`): two
 * period values plus the delta the SAME compute call already produced —
 * this component formats, it never subtracts.
 *
 * `delta.percent_change === null` means the earlier period was zero (the
 * NULLIF guard in services/compute/aggregate.delta) — rendered as
 * "undefined", never coerced into a fabricated 0%, which would misreport
 * an increase from nothing as no change at all.
 */
export default function ComparisonCard({ metric_label, periods, delta, currency }: ComparisonCardProps) {
  const [a, b] = periods;
  const symbol = currency === 'INR' ? '₹' : '';
  const deltaValue = Number(delta.value);
  const isUp = Number.isFinite(deltaValue) && deltaValue > 0;
  const isDown = Number.isFinite(deltaValue) && deltaValue < 0;

  return (
    <div className="ai-card-part ai-comparison-card">
      <div className="ai-card-part-title">{metric_label} comparison</div>

      <div className="ai-comparison-periods">
        <div className="ai-comparison-period">
          <span className="ai-comparison-period-label">{a.label}</span>
          <span className="ai-comparison-period-value">
            {symbol}
            {a.value}
          </span>
        </div>
        <div className="ai-comparison-period">
          <span className="ai-comparison-period-label">{b.label}</span>
          <span className="ai-comparison-period-value">
            {symbol}
            {b.value}
          </span>
        </div>
      </div>

      <div className={clsx('ai-comparison-delta', isUp && 'is-up', isDown && 'is-down')}>
        <span className="ai-comparison-delta-value">
          {isUp ? '+' : ''}
          {symbol}
          {delta.value}
        </span>
        <span className="ai-comparison-delta-percent">
          {delta.percent_change === null
            ? '(undefined — base period was zero)'
            : `(${Number(delta.percent_change) > 0 ? '+' : ''}${delta.percent_change}%)`}
        </span>
      </div>
    </div>
  );
}
