import React from 'react';
import { ArrowRight, Check, X } from 'lucide-react';
import { PLANS, withGst, formatPrice, GST_PERCENT } from '../../lib/plans';
import type { PlanCode } from '../../lib/capabilities';
import '../../pages/pure-billing/pure-billing.css';

interface ConfigPlanStepProps {
  selectedPlan: PlanCode;
  onSelect: (plan: PlanCode) => void;
  onNext: () => void;
  onBack: () => void;
}

/**
 * Which plan — the first question of setup, because the answer changes the rest of it.
 *
 * Pick Counter and the wizard drops the shop-count, workflow-mode and wallet screens: none of
 * them mean anything on a plan with one shop, no customer flow to choose between, and no
 * wallets. Six screens becomes four.
 *
 * ── THIS IS THE ONE PLACE A CUSTOMER CAN SET THEIR PLAN ───────────────────────────────────
 *
 * create_new_salon_v2 INSERTs the branch rows, and migration 027's guard trigger fires on
 * UPDATE only — so the choice made here is the only client-side write to plan_code that will
 * ever succeed. Every change afterwards is service-role (scripts/set_plan.mjs). That asymmetry
 * is deliberate; see the migration header.
 *
 * ── AND IT DOES NOT TAKE MONEY ────────────────────────────────────────────────────────────
 *
 * There is no payment integration yet, so this quotes a price and provisions immediately —
 * ₹199 is collected out of band. Hence "Start on Counter", never "Pay ₹199": a button that
 * looks like checkout and isn't would be a worse lie than a plain price. Both prices are shown
 * with GST spelled out, matching hivance.app/pricing, so nobody is surprised by an invoice.
 */
export const ConfigPlanStep: React.FC<ConfigPlanStepProps> = ({
  selectedPlan,
  onSelect,
  onNext,
  onBack,
}) => {
  const chosen = PLANS.find(p => p.code === selectedPlan);

  return (
    <div className="auth-form animate-slide-up">
      {PLANS.map(plan => {
        const isSelected = plan.code === selectedPlan;
        return (
          <button
            key={plan.code}
            type="button"
            className={`plan-card plan-card-selectable ${isSelected ? 'plan-card-selected' : ''}`}
            onClick={() => onSelect(plan.code)}
            aria-pressed={isSelected}
          >
            {plan.badge && <span className="plan-badge">{plan.badge}</span>}

            <div className="plan-head">
              <div className="plan-name">{plan.name}</div>
              <div className="plan-tagline">{plan.tagline}</div>
            </div>

            <div className="plan-price">
              <span className="plan-price-amount">{formatPrice(plan.priceMonthly)}</span>
              <span className="plan-price-period">/ month</span>
            </div>
            <div className="plan-price-gst">
              + {GST_PERCENT}% GST — {formatPrice(withGst(plan.priceMonthly))} in total
            </div>

            <ul className="plan-list">
              {plan.includes.map(item => (
                <li key={item}><Check size={15} className="plan-tick" /><span>{item}</span></li>
              ))}
              {plan.excludes?.map(item => (
                <li key={item} className="plan-list-off">
                  <X size={15} className="plan-cross" /><span>{item}</span>
                </li>
              ))}
            </ul>
          </button>
        );
      })}

      <button type="button" className="btn btn-primary auth-btn" onClick={onNext}>
        Start on {chosen?.name ?? 'Full'} <ArrowRight size={18} />
      </button>

      <p className="auth-hint" style={{ textAlign: 'center' }}>
        Nothing to pay right now — we'll set you up and sort out billing after. You can change
        plan later.
      </p>

      <button type="button" className="auth-link-btn auth-back-link" onClick={onBack}>
        &larr; Back
      </button>
    </div>
  );
};

export default ConfigPlanStep;
