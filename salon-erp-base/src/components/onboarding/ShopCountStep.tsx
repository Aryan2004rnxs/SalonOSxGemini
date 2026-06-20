import React from 'react';
import { Scissors, Building2, ArrowRight } from 'lucide-react';

interface ShopCountStepProps {
  onSelect: (mode: 'single' | 'multiple') => void;
  onBack: () => void;
}

export const ShopCountStep: React.FC<ShopCountStepProps> = ({ onSelect, onBack }) => {
  return (
    <div className="auth-form animate-slide-up">
      <div className="onboard-type-grid">
        <button
          type="button"
          className="onboard-type-card premium-selection-card"
          onClick={() => onSelect('single')}
        >
          <div className="onboard-type-icon onboard-type-mens">
            <Scissors size={28} />
          </div>
          <div className="auth-choice-text">
            <strong>1 Shop / Single Outlet</strong>
            <span>Perfect for stand-alone local parlors or single salons</span>
          </div>
          <ArrowRight size={18} className="auth-choice-arrow" />
        </button>

        <button
          type="button"
          className="onboard-type-card premium-selection-card"
          onClick={() => onSelect('multiple')}
        >
          <div className="onboard-type-icon onboard-type-womens">
            <Building2 size={28} />
          </div>
          <div className="auth-choice-text">
            <strong>Multiple Shops / Chain</strong>
            <span>For salon owners operating 2 to 3 branches initially</span>
          </div>
          <ArrowRight size={18} className="auth-choice-arrow" />
        </button>
      </div>

      <button type="button" className="auth-link-btn auth-back-link" onClick={onBack}>
        &larr; Back to options
      </button>
    </div>
  );
};
export default ShopCountStep;
