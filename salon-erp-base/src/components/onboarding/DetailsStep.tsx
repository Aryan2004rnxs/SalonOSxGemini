import React from 'react';
import { Building2, MapPin, Trash2, ArrowRight } from 'lucide-react';

interface DetailsStepProps {
  shopCountMode: 'single' | 'multiple';
  salonName: string;
  setSalonName: (val: string) => void;
  branchNames: string[];
  onUpdateBranchName: (idx: number, name: string) => void;
  onAddBranch: () => void;
  onRemoveBranch: (idx: number) => void;
  onNext: (e: React.FormEvent) => void;
  onBack: () => void;
}

export const DetailsStep: React.FC<DetailsStepProps> = ({
  shopCountMode,
  salonName,
  setSalonName,
  branchNames,
  onUpdateBranchName,
  onAddBranch,
  onRemoveBranch,
  onNext,
  onBack
}) => {
  const isSubmitDisabled = !salonName.trim() || (shopCountMode === 'multiple' && branchNames.some(name => !name.trim()));

  return (
    <form className="auth-form animate-slide-up" onSubmit={onNext} noValidate>
      {shopCountMode === 'single' ? (
        <div className="auth-field animate-slide-up">
          <label htmlFor="salonName" className="auth-label">Salon Name</label>
          <div className="auth-input-icon-wrapper">
            <Building2 size={18} className="auth-input-icon" />
            <input
              id="salonName"
              type="text"
              className="auth-input auth-input-with-icon"
              placeholder="e.g. Royal Cuts & Style"
              value={salonName}
              onChange={e => setSalonName(e.target.value)}
              autoFocus
              maxLength={100}
            />
          </div>
          <span className="auth-hint">Enter the customer-facing name of your salon</span>
        </div>
      ) : (
        <div className="animate-slide-up" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div className="auth-field">
            <label htmlFor="salonBrandName" className="auth-label">Brand / Organization Name</label>
            <div className="auth-input-icon-wrapper">
              <Building2 size={18} className="auth-input-icon" />
              <input
                id="salonBrandName"
                type="text"
                className="auth-input auth-input-with-icon"
                placeholder="e.g. Royal Unisex Chains"
                value={salonName}
                onChange={e => setSalonName(e.target.value)}
                autoFocus
                maxLength={100}
              />
            </div>
          </div>

          <div className="auth-field animate-slide-up">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
              <label className="auth-label">Outlet Locations / Branches</label>
              {branchNames.length < 3 && (
                <button
                  type="button"
                  className="auth-link-btn"
                  onClick={onAddBranch}
                  style={{ fontSize: '0.78rem', color: 'var(--accent-secondary)' }}
                >
                  + Add Branch
                </button>
              )}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              {branchNames.map((name, idx) => (
                <div key={idx} className="onboard-branch-input-wrapper">
                  <MapPin size={16} className="onboard-branch-input-icon" />
                  <input
                    type="text"
                    className="auth-input onboard-branch-input"
                    placeholder={`e.g. Branch ${idx + 1} (e.g. Noida Sector 62)`}
                    value={name}
                    onChange={e => onUpdateBranchName(idx, e.target.value)}
                    maxLength={100}
                  />
                  {branchNames.length > 2 && (
                    <button
                      type="button"
                      className="onboard-branch-remove-btn"
                      onClick={() => onRemoveBranch(idx)}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      <button type="submit" className="btn btn-primary auth-btn" disabled={isSubmitDisabled}>
        Continue <ArrowRight size={18} />
      </button>

      <button type="button" className="auth-link-btn auth-back-link" onClick={onBack}>
        &larr; Back
      </button>
    </form>
  );
};
export default DetailsStep;
