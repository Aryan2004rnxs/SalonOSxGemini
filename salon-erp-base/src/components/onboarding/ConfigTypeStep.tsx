import React, { useState } from 'react';
import { Scissors, Crown, Users, CheckCircle2, Copy, Check, ArrowRight } from 'lucide-react';

type SalonType = 'mens' | 'womens' | 'unisex';

interface ConfigTypeStepProps {
  branchName: string;
  branchIndex: number;
  totalBranches: number;
  selectedType: SalonType;
  onSelect: (type: SalonType) => void;
  onApplyToAll: () => void;
  onNext: () => void;
  onBack: () => void;
  showApplyToAll: boolean;
}

export const ConfigTypeStep: React.FC<ConfigTypeStepProps> = ({
  branchName,
  branchIndex,
  totalBranches,
  selectedType,
  onSelect,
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
          <span>{copiedSuccess ? 'Applied type to all shops!' : 'Apply this type to all shops'}</span>
        </button>
      )}

      <div className="auth-field">
        <label className="auth-label">Select Salon Gender Scope</label>
        <div className="onboard-config-type-vertical-stack">
          {(['mens', 'womens', 'unisex'] as SalonType[]).map(t => (
            <button
              key={t}
              type="button"
              className={`onboard-type-option-card ${selectedType === t ? 'active' : ''}`}
              onClick={() => onSelect(t)}
            >
              <div className={`onboard-type-option-icon onboard-type-icon-${t}`}>
                {t === 'mens' && <Scissors size={20} />}
                {t === 'womens' && <Crown size={20} />}
                {t === 'unisex' && <Users size={20} />}
              </div>
              <div className="onboard-type-option-text">
                <strong>{t === 'mens' ? "Men's" : t === 'womens' ? "Women's" : "Unisex"}</strong>
                <span>{t === 'mens' ? 'Barber Shop & Grooming' : t === 'womens' ? 'Beauty Parlor & Styling' : 'Services for all Genders'}</span>
              </div>
              {selectedType === t && <CheckCircle2 size={18} className="onboard-type-option-check" />}
            </button>
          ))}
        </div>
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
export default ConfigTypeStep;
