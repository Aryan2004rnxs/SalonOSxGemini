import React, { useState } from 'react';
import { Scissors, BookOpen, Copy, Check, ArrowRight } from 'lucide-react';

type WorkflowMode = 'BILLING_FIRST' | 'CUSTOMER_FIRST';

interface ConfigWorkflowStepProps {
  branchName: string;
  branchIndex: number;
  totalBranches: number;
  selectedWorkflow: WorkflowMode;
  onSelect: (workflow: WorkflowMode) => void;
  onApplyToAll: () => void;
  onNext: () => void;
  onBack: () => void;
  showApplyToAll: boolean;
}

export const ConfigWorkflowStep: React.FC<ConfigWorkflowStepProps> = ({
  branchName,
  branchIndex,
  totalBranches,
  selectedWorkflow,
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
          <span>{copiedSuccess ? 'Applied workflow to all shops!' : 'Apply this workflow to all shops'}</span>
        </button>
      )}

      <div className="auth-field">
        <label className="auth-label">Choose Checkout Workflow</label>
        <div className="onboard-workflow-cards" style={{ marginTop: '0.25rem' }}>
          <button
            type="button"
            className={`onboard-workflow-card ${selectedWorkflow === 'BILLING_FIRST' ? 'active' : ''}`}
            onClick={() => onSelect('BILLING_FIRST')}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.25rem' }}>
              <Scissors size={16} style={{ color: 'var(--accent-secondary)' }} />
              <strong>Billing First Mode</strong>
            </div>
            <span>Enter services directly. Customer contact/profile registration is optional. Fastest for high-volume walk-ins.</span>
          </button>
          <button
            type="button"
            className={`onboard-workflow-card ${selectedWorkflow === 'CUSTOMER_FIRST' ? 'active' : ''}`}
            onClick={() => onSelect('CUSTOMER_FIRST')}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.25rem' }}>
              <BookOpen size={16} style={{ color: 'var(--accent-secondary)' }} />
              <strong>Customer First Mode</strong>
            </div>
            <span>Search or register the customer before starting billing. Recommended for tracking visits and client history.</span>
          </button>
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
export default ConfigWorkflowStep;
