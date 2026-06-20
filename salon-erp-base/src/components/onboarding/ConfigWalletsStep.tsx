import React, { useState } from 'react';
import { Wallet, Copy, Check, ArrowRight } from 'lucide-react';

interface ConfigWalletsStepProps {
  branchName: string;
  branchIndex: number;
  totalBranches: number;
  enableWallets: boolean;
  onToggle: (enabled: boolean) => void;
  onApplyToAll: () => void;
  onNext: () => void;
  onBack: () => void;
  showApplyToAll: boolean;
}

export const ConfigWalletsStep: React.FC<ConfigWalletsStepProps> = ({
  branchName,
  branchIndex,
  totalBranches,
  enableWallets,
  onToggle,
  onApplyToAll,
  onNext,
  onBack,
  showApplyToAll
}) => {
  const [copiedSuccess, setCopiedSuccess] = useState(false);

  const handleApplyClick = () => {
    onApplyToAll();
    setCopiedSuccess(true);
    setTimeout(() => setCopiedSuccess(false), 2000);
  };

  return (
    <div className="auth-form animate-slide-up">
      {totalBranches > 1 && (
        <div className="onboard-branch-setup-indicator">
          <span className="onboard-branch-setup-badge">
            Shop {branchIndex + 1} of {totalBranches}
          </span>
          <span className="onboard-branch-setup-name">
            Configuring: <strong>{branchName}</strong>
          </span>
        </div>
      )}

      {showApplyToAll && (
        <button
          type="button"
          className="btn btn-secondary onboard-apply-all-utility-btn"
          onClick={handleApplyClick}
        >
          {copiedSuccess ? <Check size={14} style={{ color: '#00B894' }} /> : <Copy size={14} />}
          <span>{copiedSuccess ? 'Applied wallet setting to all!' : 'Apply wallet setting to all shops'}</span>
        </button>
      )}

      <div className="auth-field">
        <label className="auth-label">Prepaid Wallets System</label>
        <button
          type="button"
          className={`onboard-toggle-card ${enableWallets ? 'active' : ''}`}
          onClick={() => onToggle(!enableWallets)}
          style={{ marginTop: '0.25rem' }}
        >
          <div className="onboard-toggle-info">
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.25rem' }}>
              <Wallet size={16} style={{ color: 'var(--accent-secondary)' }} />
              <strong>Enable Customer Wallets</strong>
            </div>
            <span>Allow customers to maintain advance balances, prepaid packages, and credits at your salon.</span>
          </div>
          <div className="onboard-toggle-switch" />
        </button>
      </div>

      <button type="button" className="btn btn-primary auth-btn" onClick={onNext}>
        Continue <ArrowRight size={18} />
      </button>

      <button type="button" className="auth-link-btn auth-back-link" onClick={onBack}>
        &larr; Back
      </button>
    </div>
  );
};
export default ConfigWalletsStep;
