import clsx from 'clsx';
import type { CardAction, CardRow } from '../types';

interface CardMessageProps {
  title: string;
  rows: CardRow[];
  actions?: CardAction[];
  onAction?: (prompt: string) => void;
}

/** Structured summary/action readout (e.g. today's revenue, stylist metrics). */
export default function CardMessage({ title, rows, actions, onAction }: CardMessageProps) {
  return (
    <div className="ai-card-part">
      <div className="ai-card-part-title">{title}</div>

      <div className="ai-card-part-rows">
        {rows.map((row, i) => (
          <div key={i} className={clsx('ai-card-part-row', row.emphasis && 'is-emphasis')}>
            <span className="ai-card-part-label">{row.label}</span>
            <span className="ai-card-part-value">{row.value}</span>
          </div>
        ))}
      </div>

      {actions && actions.length > 0 && (
        <div className="ai-card-part-actions">
          {actions.map((action, i) => (
            <button
              key={i}
              type="button"
              className="btn btn-secondary ai-card-part-action"
              onClick={() => onAction?.(action.prompt)}
            >
              {action.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
