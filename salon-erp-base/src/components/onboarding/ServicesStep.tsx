import React, { useState } from 'react';
import { Plus, Clock, IndianRupee, Trash2, CheckCircle2, ArrowRight, Copy, Check } from 'lucide-react';

interface ServiceItem {
  id: string;
  name: string;
  price: number;
  duration: number;
  enabled: boolean;
}

interface ServicesStepProps {
  branchName: string;
  branchIndex: number;
  totalBranches: number;
  services: ServiceItem[];
  onToggleService: (id: string) => void;
  onPriceChange: (id: string, value: string) => void;
  onDurationChange: (id: string, value: string) => void;
  onRemoveService: (id: string) => void;

  newServiceName: string;
  setNewServiceName: (val: string) => void;
  newServicePrice: string;
  setNewServicePrice: (val: string) => void;
  newServiceDuration: string;
  setNewServiceDuration: (val: string) => void;
  onAddService: () => void;

  onApplyToAll: () => void;
  onNext: () => void;
  onBack: () => void;
  showApplyToAll: boolean;
  isLastStep: boolean;
}

export const ServicesStep: React.FC<ServicesStepProps> = ({
  branchName,
  branchIndex,
  totalBranches,
  services,
  onToggleService,
  onPriceChange,
  onDurationChange,
  onRemoveService,
  newServiceName,
  setNewServiceName,
  newServicePrice,
  setNewServicePrice,
  newServiceDuration,
  setNewServiceDuration,
  onAddService,
  onApplyToAll,
  onNext,
  onBack,
  showApplyToAll,
  isLastStep
}) => {
  const [copiedSuccess, setCopiedSuccess] = useState(false);

  const handleApplyClick = () => {
    onApplyToAll();
    setCopiedSuccess(true);
    setTimeout(() => setCopiedSuccess(false), 2000);
  };

  const isNextDisabled = services.filter(s => s.enabled).length === 0;

  return (
    <div className="auth-form animate-slide-up">
      {totalBranches > 1 && (
        <div className="onboard-branch-setup-indicator">
          <span className="onboard-branch-setup-badge">
            Shop {branchIndex + 1} of {totalBranches}
          </span>
          <span className="onboard-branch-setup-name">
            Services for: <strong>{branchName}</strong>
          </span>
        </div>
      )}

      {showApplyToAll && (
        <button
          type="button"
          className="btn btn-secondary onboard-apply-all-utility-btn"
          onClick={handleApplyClick}
          style={{ marginBottom: '0.25rem' }}
        >
          {copiedSuccess ? <Check size={14} style={{ color: '#00B894' }} /> : <Copy size={14} />}
          <span>{copiedSuccess ? 'Applied setting & services to all!' : 'Apply these settings & services to all shops'}</span>
        </button>
      )}

      <div className="onboard-services-list">
        {services.map(service => (
          <div key={service.id} className={`onboard-service-row ${!service.enabled ? 'disabled' : ''}`}>
            <div className="onboard-service-top-row">
              <button
                type="button"
                className={`onboard-service-toggle ${service.enabled ? 'active' : ''}`}
                onClick={() => onToggleService(service.id)}
                aria-label={service.enabled ? 'Disable service' : 'Enable service'}
              >
                {service.enabled ? <CheckCircle2 size={18} /> : <Plus size={18} />}
              </button>

              <span className="onboard-service-name">{service.name}</span>

              <button
                type="button"
                className="onboard-service-remove"
                onClick={() => onRemoveService(service.id)}
                aria-label="Remove service"
              >
                <Trash2 size={14} />
              </button>
            </div>

            <div className="onboard-service-bottom-row">
              <div className="onboard-service-field">
                <IndianRupee size={12} />
                <input
                  type="number"
                  value={service.price || ''}
                  onChange={e => onPriceChange(service.id, e.target.value)}
                  className="onboard-service-input"
                  disabled={!service.enabled}
                  min={0}
                />
              </div>
              <div className="onboard-service-field">
                <Clock size={12} />
                <input
                  type="number"
                  value={service.duration || ''}
                  onChange={e => onDurationChange(service.id, e.target.value)}
                  className="onboard-service-input"
                  disabled={!service.enabled}
                  min={0}
                  step={5}
                />
                <span className="onboard-service-unit">min</span>
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Add custom service */}
      <div className="onboard-add-service">
        <div className="onboard-add-service-header">
          <Plus size={16} />
          <span>Add a service</span>
        </div>
        <div className="onboard-add-service-fields">
          <input
            type="text"
            placeholder="Service name"
            value={newServiceName}
            onChange={e => setNewServiceName(e.target.value)}
            className="auth-input onboard-add-input"
          />
          <div className="onboard-add-row">
            <div className="onboard-service-field">
              <IndianRupee size={12} />
              <input
                type="number"
                placeholder="Price"
                value={newServicePrice}
                onChange={e => setNewServicePrice(e.target.value)}
                className="onboard-service-input"
                min={0}
              />
            </div>
            <div className="onboard-service-field">
              <Clock size={12} />
              <input
                type="number"
                placeholder="Min"
                value={newServiceDuration}
                onChange={e => setNewServiceDuration(e.target.value)}
                className="onboard-service-input"
                min={0}
                step={5}
              />
            </div>
            <button
              type="button"
              className="btn btn-secondary onboard-add-btn"
              onClick={onAddService}
              disabled={!newServiceName.trim()}
              title={!newServiceName.trim() ? 'Enter a service name first' : 'Add service'}
            >
              <Plus size={16} />
            </button>
          </div>
        </div>
      </div>

      <button
        type="button"
        className="btn btn-primary auth-btn"
        disabled={isNextDisabled}
        onClick={onNext}
      >
        {isLastStep ? <>Finish Setup <ArrowRight size={18} /></> : <>Continue to Next Shop <ArrowRight size={18} /></>}
      </button>

      <button type="button" className="auth-link-btn auth-back-link" onClick={onBack}>
        &larr; Back
      </button>
    </div>
  );
};
export default ServicesStep;
