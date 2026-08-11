import { Check, X, MessageCircle, Info } from 'lucide-react';
import { PLANS, withGst, formatPrice, GST_PERCENT } from '../../lib/plans';
import { useAuth } from '../../contexts/AuthContext';
import { DetailScreen, Notice } from '../settings/primitives';
import { SUPPORT_URL } from '../settings/support';

/**
 * What the Full plan adds.
 *
 * ── WHY THERE IS NO "UPGRADE NOW" BUTTON ─────────────────────────────────────────────────
 *
 * branches.plan_code is locked against client writes by a trigger (migration 027), and there is
 * no payment integration in this app. So a self-serve switch here would either fail with a
 * database error or, worse, look like it worked.
 *
 * The honest control is the one that actually starts the process: a message to us. When
 * Razorpay lands this screen is where checkout goes, and the copy below is already written for
 * that — "Talk to us" becomes "Upgrade", nothing else changes.
 */
export default function UpgradeScreen({ onBack }: { onBack: () => void }) {
  const { workspace } = useAuth();
  const current = workspace?.planCode ?? 'FULL';

  return (
    <DetailScreen
      title="Your plan"
      onBack={onBack}
      intro="You're on Counter — billing, finance, staff and the assistant. Here's what the Full plan adds."
    >
      {PLANS.map(plan => {
        const isCurrent = plan.code === current;
        return (
          <div key={plan.code} className={`plan-card ${isCurrent ? 'plan-card-current' : ''}`}>
            {plan.badge && !isCurrent && <span className="plan-badge">{plan.badge}</span>}
            {isCurrent && <span className="plan-badge plan-badge-current">Your plan</span>}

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
          </div>
        );
      })}

      <div className="sal-actions">
        <button
          type="button"
          className="sal-save"
          onClick={() => window.open(SUPPORT_URL, '_blank', 'noopener,noreferrer')}
        >
          <MessageCircle size={17} style={{ marginRight: '0.5rem' }} />
          Talk to us about upgrading
        </button>
      </div>

      <div style={{ marginTop: '1.25rem' }}>
        <Notice icon={<Info size={17} />} title="Nothing is lost either way">
          Your bills, services and staff stay exactly as they are. Upgrading only adds the
          customer, booking and WhatsApp features — it doesn't change how billing works.
        </Notice>
      </div>
    </DetailScreen>
  );
}
