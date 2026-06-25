import React, { useMemo } from 'react';
import { Loader2, Lightbulb } from 'lucide-react';

const TIPS = [
  "You can add and manage your staff members from the Settings page.",
  "Save this app to your home screen for instant, native-like access.",
  "Billing First mode lets you check out walk-ins without registering them first.",
  "Use invite codes to onboard your staff — they get their own login instantly.",
];

interface CreatingLoadingStepProps {
  loadingStage: number;
}

export const CreatingLoadingStep: React.FC<CreatingLoadingStepProps> = ({ loadingStage }) => {
  const tip = useMemo(() => TIPS[Math.floor(Math.random() * TIPS.length)], []);

  return (
    <div className="auth-form onboard-success-content animate-slide-up" style={{ padding: '2rem 1rem', minHeight: '300px', justifyContent: 'center' }}>
      <Loader2 size={40} className="auth-spinner" style={{ color: 'var(--accent-primary)', marginBottom: '1rem' }} />

      <div style={{ textAlign: 'center', minHeight: '70px', display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
        <h2 style={{ fontSize: '1.25rem', fontWeight: 700, color: 'var(--text-primary)' }}>
          {loadingStage === 0 && 'Creating your workspace...'}
          {loadingStage === 1 && 'Setting up your branches...'}
          {loadingStage === 2 && 'Configuring catalog services...'}
          {loadingStage === 3 && 'Finalizing credentials...'}
        </h2>
        <p style={{ fontSize: '0.8125rem', color: 'var(--text-secondary)' }}>
          Please wait. Do not close or refresh this page.
        </p>
      </div>

      <div className="onboard-creating-tip-card" style={{ marginTop: '1.5rem', width: '100%' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.375rem', color: 'var(--accent-secondary)' }}>
          <Lightbulb size={16} />
          <span style={{ fontSize: '0.75rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em' }}>PRO TIP</span>
        </div>
        <p style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', lineHeight: 1.4 }}>
          {tip}
        </p>
      </div>
    </div>
  );
};
export default CreatingLoadingStep;
