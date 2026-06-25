import React from 'react';
import { CheckCircle2, Lightbulb, Loader2 } from 'lucide-react';

interface SuccessStepProps {
  salonName: string;
}

export const SuccessStep: React.FC<SuccessStepProps> = ({ salonName }) => {
  return (
    <div className="auth-form onboard-success-content animate-slide-up" style={{ padding: '2rem 1.5rem' }}>
      <div className="onboard-success-check">
        <CheckCircle2 size={56} />
      </div>
      <p className="text-body" style={{ textAlign: 'center', fontSize: '0.9375rem' }}>
        Your salon <strong style={{ color: 'var(--text-primary)' }}>{salonName}</strong> is live. Taking you to your dashboard...
      </p>

      <div className="onboard-creating-tip-card" style={{ width: '100%', borderStyle: 'solid' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.375rem', color: 'var(--accent-secondary)' }}>
          <Lightbulb size={16} />
          <span style={{ fontSize: '0.75rem', fontWeight: 700 }}>STAFF TIP</span>
        </div>
        <p style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', lineHeight: 1.4 }}>
          You can add and manage your stylists or staff members from the <strong style={{ color: 'var(--text-primary)' }}>Staff</strong> page or <strong style={{ color: 'var(--text-primary)' }}>Settings</strong> later.
        </p>
      </div>

      <Loader2 size={20} className="auth-spinner" style={{ alignSelf: 'center', color: 'var(--accent-primary)', marginTop: '0.5rem' }} />
    </div>
  );
};
export default SuccessStep;
