import type { DerivationCard as DerivationCardData } from '../types';

type DerivationCardProps = Omit<DerivationCardData, 'type' | 'kind'>;

/**
 * The analyst's core answer card (doc 09 §3 `derivation`): a headline
 * figure plus the step-by-step arithmetic that produced it — never
 * re-typed by the model, always the same numbers `services/compute/*`
 * returned server-side (invariant I1).
 *
 * `groups[].excluded` is rendered deliberately, not tucked away: doc 09 §3
 * calls it out as "where owner disagreement usually surfaces" — an owner
 * who disagrees about which services count as "facial" needs to see the
 * exclusion to correct it, not hunt for it.
 */
export default function DerivationCard({ answer, steps, assumptions, groups, disclaimer }: DerivationCardProps) {
  return (
    <div className="ai-card-part ai-derivation-card">
      <div className="ai-card-part-title">Derivation</div>

      <div className="ai-derivation-answer">
        <span className="ai-derivation-answer-label">{answer.label}</span>
        <span className="ai-derivation-answer-value">
          {answer.currency === 'INR' ? '₹' : ''}
          {answer.value}
        </span>
      </div>

      <div className="ai-card-part-rows ai-derivation-steps">
        {steps.map((step, i) => (
          <div key={i} className="ai-card-part-row ai-derivation-step">
            <span className="ai-card-part-label">
              {step.label}
              <span className="ai-derivation-step-formula"> · {step.formula}</span>
            </span>
            <span className="ai-card-part-value">{step.value}</span>
          </div>
        ))}
      </div>

      {groups.length > 0 && (
        <div className="ai-derivation-groups">
          {groups.map((group, i) => (
            <div key={i} className="ai-derivation-group">
              <span className="ai-derivation-group-label">"{group.label}" counted:</span>{' '}
              <span className="ai-derivation-group-included">{group.included.join(', ') || '—'}</span>
              {group.excluded.length > 0 && (
                <>
                  {' '}
                  <span className="ai-derivation-group-excluded-label">excluded:</span>{' '}
                  <span className="ai-derivation-group-excluded">{group.excluded.join(', ')}</span>
                </>
              )}
            </div>
          ))}
        </div>
      )}

      {assumptions.length > 0 && (
        <ul className="ai-derivation-assumptions">
          {assumptions.map((a, i) => (
            <li key={i}>{a}</li>
          ))}
        </ul>
      )}

      {disclaimer && <p className="ai-derivation-disclaimer text-small">{disclaimer}</p>}
    </div>
  );
}
