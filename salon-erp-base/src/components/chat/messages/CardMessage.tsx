import clsx from 'clsx';
import type { CardAction, CardRow } from '../types';

interface CardMessageProps {
  title: string;
  rows: CardRow[];
  /** Provenance / caveat line under the rows. */
  footer?: string;
  actions?: CardAction[];
  onAction?: (prompt: string) => void;
}

/**
 * Structured summary/action readout (e.g. today's revenue, stylist metrics, staff pay).
 *
 * `row.detail` and `footer` are rendered because for a PAY card they are the answer's
 * justification, not decoration: the figure without "₹5,000 base + ₹10 × 1 haircut"
 * and without "set by the owner on 2026-08-01" is a number the owner has to trust
 * blind. Both fields were already on the wire and silently discarded.
 */
export default function CardMessage({ title, rows, footer, actions, onAction }: CardMessageProps) {
  return (
    <div className="ai-card-part">
      <div className="ai-card-part-title">{title}</div>

      <div className="ai-card-part-rows">
        {rows.map((row, i) => (
          <div key={i} className={clsx('ai-card-part-row', row.emphasis && 'is-emphasis')}>
            <span className="ai-card-part-label">
              {row.label}
              {row.detail && <span className="ai-card-part-detail">{row.detail}</span>}
            </span>
            <span className="ai-card-part-value">{row.value}</span>
          </div>
        ))}
      </div>

      {footer && <p className="ai-card-part-footer text-small">{footer}</p>}

      {actions && actions.length > 0 && (
        <div className="ai-card-part-actions">
          {actions.map((action, i) => (
            <button
              key={i}
              type="button"
              className="btn btn-secondary ai-card-part-action"
              // A prompt-less action is a write action (CardAction.kind/payload) that this
              // bundle has no handler for — disabled rather than silently doing nothing,
              // because a dead button on a card about somebody's pay reads as "saved".
              disabled={!action.prompt}
              onClick={() => action.prompt && onAction?.(action.prompt)}
            >
              {action.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
