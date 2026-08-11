import { useState, useCallback, useEffect } from 'react';
import { Building2, Ticket, ArrowRight, LogOut, CheckCircle2, Sparkles, Loader2 } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { refreshSupabaseToken } from '../../lib/phoneAuth';
import { useAuth } from '../../contexts/AuthContext';
import type { PlanCode } from '../../lib/capabilities';
import './auth.css';

// Import Modular Components
import ShopCountStep from '../../components/onboarding/ShopCountStep';
import ConfigPlanStep from '../../components/onboarding/ConfigPlanStep';
import DetailsStep from '../../components/onboarding/DetailsStep';
import ConfigTypeStep from '../../components/onboarding/ConfigTypeStep';
import ConfigWorkflowStep from '../../components/onboarding/ConfigWorkflowStep';
import ConfigWalletsStep from '../../components/onboarding/ConfigWalletsStep';
import ServicesStep from '../../components/onboarding/ServicesStep';
import CreatingLoadingStep from '../../components/onboarding/CreatingLoadingStep';
import SuccessStep from '../../components/onboarding/SuccessStep';

type SalonType = 'mens' | 'womens' | 'unisex';
type WorkflowMode = 'BILLING_FIRST' | 'CUSTOMER_FIRST';

interface ServiceItem {
  id: string;
  name: string;
  price: number;
  duration: number;
  enabled: boolean;
}

interface BranchConfig {
  name: string;
  salonType: SalonType;
  workflowMode: WorkflowMode;
  enableWallets: boolean;
}

type OnboardStep =
  | 'choice'
  | 'invite_code'
  | 'invite_success'
  | 'salon_config_plan'
  | 'shop_count'
  | 'salon_details_single'
  | 'salon_details_multi'
  | 'salon_config_type'
  | 'salon_config_workflow'
  | 'salon_config_wallets'
  | 'services'
  | 'creating_loading'
  | 'success';

const MENS_SERVICES: Omit<ServiceItem, 'id'>[] = [
  { name: 'Haircut', price: 200, duration: 30, enabled: true },
  { name: 'Beard Trim', price: 100, duration: 15, enabled: true },
  { name: 'Clean Shave', price: 80, duration: 20, enabled: true },
  { name: 'Hair Color', price: 500, duration: 45, enabled: true },
  { name: 'D-Tan (Face)', price: 300, duration: 30, enabled: true },
  { name: 'Head Massage', price: 150, duration: 20, enabled: true },
  { name: 'Hair Wash', price: 50, duration: 10, enabled: true },
  { name: 'Facial', price: 400, duration: 40, enabled: true },
];

const WOMENS_SERVICES: Omit<ServiceItem, 'id'>[] = [
  { name: 'Haircut', price: 400, duration: 45, enabled: true },
  { name: 'Hair Styling', price: 500, duration: 40, enabled: true },
  { name: 'Facial', price: 600, duration: 50, enabled: true },
  { name: 'Eyebrow Threading', price: 50, duration: 10, enabled: true },
  { name: 'Upper Lip Threading', price: 30, duration: 5, enabled: true },
  { name: 'Hair Color', price: 1500, duration: 90, enabled: true },
  { name: 'Manicure', price: 400, duration: 30, enabled: true },
  { name: 'Pedicure', price: 500, duration: 40, enabled: true },
  { name: 'Hair Spa', price: 800, duration: 60, enabled: true },
  { name: 'Bridal Makeup', price: 5000, duration: 120, enabled: true },
];

const UNISEX_SERVICES: Omit<ServiceItem, 'id'>[] = [
  { name: 'Haircut (Men)', price: 200, duration: 30, enabled: true },
  { name: 'Haircut (Women)', price: 400, duration: 45, enabled: true },
  { name: 'Beard Trim', price: 100, duration: 15, enabled: true },
  { name: 'Clean Shave', price: 80, duration: 20, enabled: true },
  { name: 'Hair Color', price: 800, duration: 60, enabled: true },
  { name: 'Facial', price: 500, duration: 45, enabled: true },
  { name: 'Hair Styling', price: 500, duration: 40, enabled: true },
  { name: 'Eyebrow Threading', price: 50, duration: 10, enabled: true },
  { name: 'D-Tan (Face)', price: 300, duration: 30, enabled: true },
  { name: 'Manicure', price: 400, duration: 30, enabled: true },
  { name: 'Pedicure', price: 500, duration: 40, enabled: true },
  { name: 'Head Massage', price: 150, duration: 20, enabled: true },
];

function generateId(): string {
  return crypto.randomUUID();
}

function getDefaultServices(type: SalonType): ServiceItem[] {
  const source = type === 'mens' ? MENS_SERVICES : type === 'womens' ? WOMENS_SERVICES : UNISEX_SERVICES;
  return source.map(s => ({ ...s, id: generateId() }));
}

export default function OrgSetupPage() {
  const { refreshSession, signOut } = useAuth();
  const [step, setStep] = useState<OnboardStep>('choice');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Join flow state
  const [inviteCode, setInviteCode] = useState('');

  // General Setup state
  const [shopCountMode, setShopCountMode] = useState<'single' | 'multiple'>('single');
  const [salonName, setSalonName] = useState('');

  /**
   * Which plan they picked (migration 027). Top-level rather than per-branch on BranchConfig,
   * deliberately: Counter is single-shop by definition, and a chain signing up on Full wants
   * one plan across its branches, not a per-branch billing decision buried in a setup wizard.
   * If a mixed-plan org is ever needed, that is a service-role change after signup.
   *
   * FULL by default so the existing path is untouched for anyone who skips past the chooser.
   */
  const [planCode, setPlanCode] = useState<PlanCode>('FULL');
  const isCounter = planCode === 'BILLING_ONLY';

  // Unified configurations state (single has length 1, multiple has length 2-3)
  const [multiBranches, setMultiBranches] = useState<BranchConfig[]>([
    { name: 'Main Branch', salonType: 'unisex', workflowMode: 'BILLING_FIRST', enableWallets: false }
  ]);
  const [activeConfigBranchIdx, setActiveConfigBranchIdx] = useState<number>(0);

  // Services list grouped by branch index key
  const [branchServices, setBranchServices] = useState<Record<string, ServiceItem[]>>({});

  // Add Service Form Local Values
  const [newServiceName, setNewServiceName] = useState('');
  const [newServicePrice, setNewServicePrice] = useState('');
  const [newServiceDuration, setNewServiceDuration] = useState('');

  // Creating Loader state
  const [loadingStage, setLoadingStage] = useState(0);
  const [dbCallComplete, setDbCallComplete] = useState(false);

  const clearError = useCallback(() => setError(''), []);

  // ─── Creating artificial loading stages effect ────────────────
  useEffect(() => {
    if (step !== 'creating_loading') return;

    const interval = setInterval(() => {
      setLoadingStage(prev => {
        if (prev < 3) {
          return prev + 1;
        } else {
          clearInterval(interval);
          return prev;
        }
      });
    }, 850);

    return () => clearInterval(interval);
  }, [step]);

  // Handle final redirect after loading finishes & db call completes
  useEffect(() => {
    if (step === 'creating_loading' && loadingStage === 3 && dbCallComplete) {
      handleFinishOnboarding();
    }
  }, [step, loadingStage, dbCallComplete]);

  // ─── Join Flow ────────────────────────────────────────────────

  async function handleJoinWithCode(e: React.FormEvent) {
    e.preventDefault();
    const code = inviteCode.trim().toUpperCase();
    if (!code) { setError('Please enter your invite code'); return; }

    setLoading(true);
    setError('');

    const { data, error: rpcError } = await supabase.rpc('verify_and_accept_invite', {
      p_invite_code: code,
    });

    if (rpcError) {
      setError(rpcError.message);
      setLoading(false);
      return;
    }

    setStep('invite_success');
    setLoading(false);

    const orgId = (data as any)?.org_id;
    if (orgId) {
      await supabase.rpc('set_user_context', { target_org_id: orgId });
    }

    setTimeout(async () => {
      await refreshSupabaseToken();
      await refreshSession();
    }, 2000);
  }

  // ─── Create Flow Step Selection ───────────────────────────────

  function handleSelectShopCount(mode: 'single' | 'multiple') {
    setShopCountMode(mode);
    if (mode === 'single') {
      setMultiBranches([
        { name: 'Main Branch', salonType: 'unisex', workflowMode: 'BILLING_FIRST', enableWallets: false }
      ]);
      setStep('salon_details_single');
    } else {
      setMultiBranches([
        { name: 'Branch 1', salonType: 'unisex', workflowMode: 'BILLING_FIRST', enableWallets: false },
        { name: 'Branch 2', salonType: 'unisex', workflowMode: 'BILLING_FIRST', enableWallets: false }
      ]);
      setStep('salon_details_multi');
    }
    setActiveConfigBranchIdx(0);
    clearError();
  }

  function handleSingleDetailsNext(e: React.FormEvent) {
    e.preventDefault();
    const name = salonName.trim();
    if (!name) { setError('Salon name is required'); return; }
    if (name.length < 2 || name.length > 100) { setError('Name must be 2-100 characters'); return; }
    setStep('salon_config_type');
    clearError();
  }

  function handleMultiDetailsNext(e: React.FormEvent) {
    e.preventDefault();
    const name = salonName.trim();
    if (!name) { setError('Brand name is required'); return; }
    if (name.length < 2 || name.length > 100) { setError('Brand name must be 2-100 characters'); return; }

    const emptyBranch = multiBranches.some(b => !b.name.trim());
    if (emptyBranch) {
      setError('Please provide names for all branches');
      return;
    }

    setStep('salon_config_type');
    clearError();
  }

  // ─── Multiple Branches List Configuration ─────────────────────

  function handleUpdateBranchName(idx: number, name: string) {
    setMultiBranches(prev => prev.map((b, i) => i === idx ? { ...b, name } : b));
    clearError();
  }

  function handleAddBranchInput() {
    if (multiBranches.length >= 3) return;
    setMultiBranches(prev => [
      ...prev,
      { name: `Branch ${prev.length + 1}`, salonType: 'unisex', workflowMode: 'BILLING_FIRST', enableWallets: false }
    ]);
  }

  function handleRemoveBranchInput(idx: number) {
    if (multiBranches.length <= 2) return;
    setMultiBranches(prev => prev.filter((_, i) => i !== idx));
  }

  // ─── Bulk Configuration Copy Actions ──────────────────────────

  function handleApplyTypeToAll(type: SalonType) {
    setMultiBranches(prev => prev.map(b => ({ ...b, salonType: type })));
  }

  function handleApplyWorkflowToAll(mode: WorkflowMode) {
    setMultiBranches(prev => prev.map(b => ({ ...b, workflowMode: mode })));
  }

  function handleApplyWalletsToAll(enabled: boolean) {
    setMultiBranches(prev => prev.map(b => ({ ...b, enableWallets: enabled })));
  }

  // Copies ALL active branch settings (Type, Workflow, Wallets, Services) to all other branches
  function handleApplyAllSettingsToAll() {
    const activeBranch = multiBranches[activeConfigBranchIdx];
    const activeServices = branchServices[activeConfigBranchIdx.toString()] || [];

    // Copy configurations
    setMultiBranches(prev => prev.map(b => ({
      ...b,
      salonType: activeBranch.salonType,
      workflowMode: activeBranch.workflowMode,
      enableWallets: activeBranch.enableWallets
    })));

    // Copy services to all indexes
    const updatedServices: Record<string, ServiceItem[]> = {};
    multiBranches.forEach((_, idx) => {
      updatedServices[idx.toString()] = activeServices.map(s => ({ ...s, id: generateId() }));
    });
    setBranchServices(updatedServices);

    // Submit directly with fresh services map to prevent stale closure issues
    handleCreateSalonDirectly(updatedServices);
  }

  function handleUpdateBranchConfig(idx: number, updates: Partial<BranchConfig>) {
    setMultiBranches(prev => prev.map((b, i) => i === idx ? { ...b, ...updates } : b));
  }

  // ─── Service List Handlers ────────────────────────────────────

  function handleToggleService(id: string) {
    const key = activeConfigBranchIdx.toString();
    setBranchServices(prev => ({
      ...prev,
      [key]: prev[key].map(s => s.id === id ? { ...s, enabled: !s.enabled } : s)
    }));
  }

  function handleServicePriceChange(id: string, value: string) {
    const price = parseInt(value) || 0;
    const key = activeConfigBranchIdx.toString();
    setBranchServices(prev => ({
      ...prev,
      [key]: prev[key].map(s => s.id === id ? { ...s, price } : s)
    }));
  }

  function handleServiceDurationChange(id: string, value: string) {
    const duration = parseInt(value) || 0;
    const key = activeConfigBranchIdx.toString();
    setBranchServices(prev => ({
      ...prev,
      [key]: prev[key].map(s => s.id === id ? { ...s, duration } : s)
    }));
  }

  function handleRemoveService(id: string) {
    const key = activeConfigBranchIdx.toString();
    setBranchServices(prev => ({
      ...prev,
      [key]: prev[key].filter(s => s.id !== id)
    }));
  }

  function handleAddService() {
    const name = newServiceName.trim();
    if (!name) { setError('Please enter a service name'); return; }
    setError('');
    const price = parseInt(newServicePrice) || 0;
    const duration = parseInt(newServiceDuration) || 30;
    const newItem = { id: generateId(), name, price, duration, enabled: true };
    const key = activeConfigBranchIdx.toString();

    setBranchServices(prev => ({
      ...prev,
      [key]: [...(prev[key] || []), newItem]
    }));
    setNewServiceName('');
    setNewServicePrice('');
    setNewServiceDuration('');
  }

  // ─── Wizard Navigation Logic ──────────────────────────────────

  /**
   * Plan chosen. Counter skips the shop-count question entirely and goes straight to naming:
   * one shop, seeded exactly as handleSelectShopCount('single') would.
   *
   * workflowMode is left at its BILLING_FIRST default and stored as such. It has no effect
   * under this plan — plan_code overrides it — but keeping a sane value means an upgrade to
   * Full lands on the sensible mode rather than on whatever happened to be in the column.
   */
  function handlePlanNext() {
    if (planCode === 'BILLING_ONLY') {
      setMultiBranches([
        { name: 'Main Branch', salonType: 'unisex', workflowMode: 'BILLING_FIRST', enableWallets: false },
      ]);
      setShopCountMode('single');
      setActiveConfigBranchIdx(0);
      setStep('salon_details_single');
    } else {
      setStep('shop_count');
    }
    clearError();
  }

  // Counter has no workflow choice and no wallets, so type leads straight to services. This is
  // one of the two forks in the wizard; handleWizardBack mirrors both.
  function handleTypeNext() {
    if (isCounter) {
      seedServicesForActiveBranch();
      setStep('services');
      return;
    }
    setStep('salon_config_workflow');
  }

  /** Fill the service list from the salon-type presets if this branch has none yet. Extracted
   *  from handleWalletsNext so the Counter fork can seed them too — skipping the wallets step
   *  must not mean arriving at an empty service list. */
  function seedServicesForActiveBranch() {
    const key = activeConfigBranchIdx.toString();
    if (!branchServices[key] || branchServices[key].length === 0) {
      setBranchServices(prev => ({
        ...prev,
        [key]: getDefaultServices(multiBranches[activeConfigBranchIdx].salonType),
      }));
    }
  }

  function handleWorkflowNext() {
    setStep('salon_config_wallets');
  }

  function handleWalletsNext() {
    // Populate service recommendations dynamically if they don't exist yet for this branch
    seedServicesForActiveBranch();
    setStep('services');
  }

  function handleServicesNext() {
    if (activeConfigBranchIdx < multiBranches.length - 1) {
      // Setup the next branch starting with Salon Type
      setActiveConfigBranchIdx(prev => prev + 1);
      setStep('salon_config_type');
    } else {
      // Last branch complete! Submit setup.
      handleCreateSalon();
    }
  }

  // Mirrors BOTH forks in the forward path. A branched wizard whose back button doesn't branch
  // the same way walks the user into a screen the plan skipped — and on Counter that would be
  // the workflow-mode chooser, a question with no answer under this plan.
  function handleWizardBack() {
    if (step === 'salon_config_type') {
      if (activeConfigBranchIdx === 0) {
        setStep(shopCountMode === 'single' ? 'salon_details_single' : 'salon_details_multi');
      } else {
        // Go back to previous branch's services step
        setActiveConfigBranchIdx(prev => prev - 1);
        setStep('services');
      }
    } else if (step === 'salon_config_workflow') {
      setStep('salon_config_type');
    } else if (step === 'salon_config_wallets') {
      setStep('salon_config_workflow');
    } else if (step === 'services') {
      setStep(isCounter ? 'salon_config_type' : 'salon_config_wallets');
    }
  }

  // ─── Creation Action & API Submit ─────────────────────────────

  // Direct submit helper for apply-all settings or wizard finish
  async function handleCreateSalonDirectly(customServicesMap?: Record<string, ServiceItem[]>) {
    setStep('creating_loading');
    setLoadingStage(0);
    setDbCallComplete(false);

    const servicesToUse = customServicesMap || branchServices;

    // Format branches payload with embedded services for atomic DB insertion
    const branchesPayload = multiBranches.map((b, idx) => {
      const branchServicesList = servicesToUse[idx.toString()] || [];
      const enabledServices = branchServicesList
        .filter(s => s.enabled && s.name.trim())
        .map(s => ({
          name: s.name.trim(),
          price: s.price || 0,
          duration: s.duration || 30,
        }));

      return {
        name: b.name.trim(),
        salon_type: b.salonType.toUpperCase(),
        workflow_mode: b.workflowMode,
        // The only client-side write to plan_code that will ever succeed: create_new_salon_v2
        // INSERTs these rows, and migration 027's guard trigger fires on UPDATE only.
        plan_code: planCode,
        enable_wallets: b.enableWallets,
        services: enabledServices,
      };
    });

    const { error: rpcError } = await supabase.rpc('create_new_salon_v2', {
      p_salon_name: salonName.trim(),
      p_branches: branchesPayload,
    });

    if (rpcError) {
      setError(rpcError.message || 'Failed to create salon organization.');
      setStep('services');
      return;
    }

    await refreshSupabaseToken();
    setDbCallComplete(true);
  }

  async function handleCreateSalon() {
    await handleCreateSalonDirectly();
  }

  async function handleFinishOnboarding() {
    setStep('success');
    setTimeout(async () => {
      await refreshSupabaseToken();
      await refreshSession();
    }, 2500);
  }

  // ─── Render Step Progress Indicator ───────────────────────────

  function renderStepIndicator() {
    if (step === 'choice' || step === 'invite_code' || step === 'invite_success' || step === 'creating_loading' || step === 'success') return null;

    // Derived from the plan, so the dots count the screens this user will actually see. A fixed
    // six-dot rail on a four-screen path would stall at dot four and read as a broken wizard.
    const steps = isCounter
      ? ['plan', 'details', 'type', 'services']
      : ['plan', 'shop_count', 'details', 'type', 'workflow', 'wallets', 'services'];

    // Determine pseudo-current step
    let activeStepName = 'shop_count';
    if (step === 'salon_config_plan') activeStepName = 'plan';
    if (step === 'salon_details_single' || step === 'salon_details_multi') activeStepName = 'details';
    if (step === 'salon_config_type') activeStepName = 'type';
    if (step === 'salon_config_workflow') activeStepName = 'workflow';
    if (step === 'salon_config_wallets') activeStepName = 'wallets';
    if (step === 'services') activeStepName = 'services';

    const currentIdx = steps.indexOf(activeStepName);
    if (currentIdx === -1) return null;

    return (
      <div className="onboard-steps">
        {steps.map((_, i) => (
          <div key={i} className={`onboard-step-dot ${i <= currentIdx ? 'active' : ''}`} />
        ))}
      </div>
    );
  }

  return (
    <div className="auth-container">
      <div className="auth-bg-gradient" />

      <div className="auth-content animate-slide-up" style={{ maxWidth: (step === 'services' || step === 'creating_loading') ? '540px' : '420px' }}>
        {renderStepIndicator()}

        {step !== 'creating_loading' && (
          <div className="auth-logo">
            <div className={`auth-logo-icon ${step === 'success' || step === 'invite_success' ? 'auth-logo-icon-success' : 'auth-logo-icon-alt'}`}>
              {(step === 'success' || step === 'invite_success') ? <CheckCircle2 size={32} /> : <Sparkles size={32} />}
            </div>
            <h1 className="auth-title">
              {step === 'choice' && 'Welcome to Hivance'}
              {step === 'invite_code' && 'Join a Salon'}
              {step === 'invite_success' && "You're In!"}
              {step === 'salon_config_plan' && 'Pick your plan'}
              {step === 'shop_count' && 'How many shops do you run?'}
              {step === 'salon_details_single' && 'Name Your Salon'}
              {step === 'salon_details_multi' && 'Chain Setup'}
              {step === 'salon_config_type' && 'Salon Type'}
              {step === 'salon_config_workflow' && 'Workflow Mode'}
              {step === 'salon_config_wallets' && 'Prepaid Wallets'}
              {step === 'services' && 'Select Your Services'}
              {step === 'success' && 'All Set!'}
            </h1>
            <p className="auth-subtitle">
              {step === 'choice' && "Let's get you set up"}
              {step === 'invite_code' && 'Enter the code from your salon owner'}
              {step === 'invite_success' && 'Welcome to the team'}
              {step === 'salon_config_plan' && 'You can change this later'}
              {step === 'shop_count' && 'Choose layout designed for your scale'}
              {step === 'salon_details_single' && 'Give your workspace a clean name'}
              {step === 'salon_details_multi' && 'Define brand name and branches'}
              {step === 'salon_config_type' && `Define gender scope for: ${multiBranches[activeConfigBranchIdx]?.name}`}
              {step === 'salon_config_workflow' && `Select checkout flow for: ${multiBranches[activeConfigBranchIdx]?.name}`}
              {step === 'salon_config_wallets' && `Setup advance wallet credit for: ${multiBranches[activeConfigBranchIdx]?.name}`}
              {step === 'services' && `Select service catalogs provided at: ${multiBranches[activeConfigBranchIdx]?.name}`}
              {step === 'success' && 'Your salon is ready to go'}
            </p>
          </div>
        )}

        {error && (
          <div className="auth-error animate-slide-up">
            <span>{error}</span>
          </div>
        )}

        {/* ── CHOICE ── */}
        {step === 'choice' && (
          <div className="auth-form">
            <button
              type="button"
              className="auth-choice-card"
              onClick={() => { setStep('salon_config_plan'); clearError(); }}
            >
              <div className="auth-choice-icon">
                <Building2 size={24} />
              </div>
              <div className="auth-choice-text">
                <strong>Create a New Salon</strong>
                <span>Set up your own salon workspace</span>
              </div>
              <ArrowRight size={18} className="auth-choice-arrow" />
            </button>

            <button
              type="button"
              className="auth-choice-card"
              onClick={() => { setStep('invite_code'); clearError(); }}
            >
              <div className="auth-choice-icon auth-choice-icon-alt">
                <Ticket size={24} />
              </div>
              <div className="auth-choice-text">
                <strong>I Have an Invite Code</strong>
                <span>Join a salon you've been invited to</span>
              </div>
              <ArrowRight size={18} className="auth-choice-arrow" />
            </button>

            <button
              type="button"
              className="auth-link-btn auth-signout-link"
              onClick={signOut}
            >
              <LogOut size={14} />
              Sign out
            </button>
          </div>
        )}

        {/* ── INVITE CODE ── */}
        {step === 'invite_code' && (
          <form className="auth-form" onSubmit={handleJoinWithCode} noValidate>
            <div className="auth-field">
              <label htmlFor="inviteCode" className="auth-label">Invite Code</label>
              <div className="auth-input-icon-wrapper">
                <Ticket size={18} className="auth-input-icon" />
                <input
                  id="inviteCode"
                  type="text"
                  className="auth-input auth-input-with-icon"
                  placeholder="Enter your invite code"
                  value={inviteCode}
                  onChange={e => { setInviteCode(e.target.value); clearError(); }}
                  autoFocus
                  disabled={loading}
                  autoComplete="off"
                />
              </div>
              <span className="auth-hint">Ask your salon owner for the code</span>
            </div>

            <button type="submit" className="btn btn-primary auth-btn" disabled={loading || !inviteCode.trim()}>
              {loading ? <Loader2 size={20} className="auth-spinner" /> : <>Join Salon <ArrowRight size={18} /></>}
            </button>

            <button type="button" className="auth-link-btn auth-back-link" onClick={() => { setStep('choice'); clearError(); }} disabled={loading}>
              &larr; Back to options
            </button>
          </form>
        )}

        {/* ── INVITE SUCCESS ── */}
        {step === 'invite_success' && (
          <div className="auth-form onboard-success-content">
            <div className="onboard-success-check">
              <CheckCircle2 size={48} />
            </div>
            <p className="text-body" style={{ textAlign: 'center' }}>
              You've successfully joined the salon. Redirecting you to the dashboard...
            </p>
            <Loader2 size={20} className="auth-spinner" style={{ alignSelf: 'center', color: 'var(--accent-primary)' }} />
          </div>
        )}

        {/* ── PLAN ──
            First question of setup, because the answer decides which of the following screens
            exist at all. Only on the create-a-salon path: someone joining with an invite code
            inherits their branch's plan and must never be shown a price. */}
        {step === 'salon_config_plan' && (
          <ConfigPlanStep
            selectedPlan={planCode}
            onSelect={setPlanCode}
            onNext={handlePlanNext}
            onBack={() => { setStep('choice'); clearError(); }}
          />
        )}

        {/* ── SHOP COUNT SELECTION ── */}
        {step === 'shop_count' && (
          <ShopCountStep
            onSelect={handleSelectShopCount}
            onBack={() => { setStep('salon_config_plan'); clearError(); }}
          />
        )}

        {/* ── DETAILS (SINGLE OR MULTI) ── */}
        {(step === 'salon_details_single' || step === 'salon_details_multi') && (
          <DetailsStep
            shopCountMode={shopCountMode}
            salonName={salonName}
            setSalonName={setSalonName}
            branchNames={multiBranches.map(b => b.name)}
            onUpdateBranchName={handleUpdateBranchName}
            onAddBranch={handleAddBranchInput}
            onRemoveBranch={handleRemoveBranchInput}
            onNext={(e) => {
              if (shopCountMode === 'single') {
                handleSingleDetailsNext(e);
              } else {
                handleMultiDetailsNext(e);
              }
            }}
            // Counter never saw the shop-count question, so back from here is the plan chooser.
            onBack={() => { setStep(isCounter ? 'salon_config_plan' : 'shop_count'); clearError(); }}
          />
        )}

        {/* ── WIZARD STEP 1: SALON TYPE ── */}
        {step === 'salon_config_type' && (
          <ConfigTypeStep
            branchName={multiBranches[activeConfigBranchIdx]?.name}
            branchIndex={activeConfigBranchIdx}
            totalBranches={multiBranches.length}
            selectedType={multiBranches[activeConfigBranchIdx]?.salonType}
            onSelect={(type) => handleUpdateBranchConfig(activeConfigBranchIdx, { salonType: type })}
            onApplyToAll={() => handleApplyTypeToAll(multiBranches[activeConfigBranchIdx].salonType)}
            onNext={handleTypeNext}
            onBack={handleWizardBack}
            showApplyToAll={shopCountMode === 'multiple'}
          />
        )}

        {/* ── WIZARD STEP 2: WORKFLOW MODE ── */}
        {step === 'salon_config_workflow' && (
          <ConfigWorkflowStep
            branchName={multiBranches[activeConfigBranchIdx]?.name}
            branchIndex={activeConfigBranchIdx}
            totalBranches={multiBranches.length}
            selectedWorkflow={multiBranches[activeConfigBranchIdx]?.workflowMode}
            onSelect={(workflow) => handleUpdateBranchConfig(activeConfigBranchIdx, { workflowMode: workflow })}
            onApplyToAll={() => handleApplyWorkflowToAll(multiBranches[activeConfigBranchIdx].workflowMode)}
            onNext={handleWorkflowNext}
            onBack={handleWizardBack}
            showApplyToAll={shopCountMode === 'multiple'}
          />
        )}

        {/* ── WIZARD STEP 3: PREPAID WALLETS ── */}
        {step === 'salon_config_wallets' && (
          <ConfigWalletsStep
            branchName={multiBranches[activeConfigBranchIdx]?.name}
            branchIndex={activeConfigBranchIdx}
            totalBranches={multiBranches.length}
            enableWallets={multiBranches[activeConfigBranchIdx]?.enableWallets}
            onToggle={(enabled) => handleUpdateBranchConfig(activeConfigBranchIdx, { enableWallets: enabled })}
            onApplyToAll={() => handleApplyWalletsToAll(multiBranches[activeConfigBranchIdx].enableWallets)}
            onNext={handleWalletsNext}
            onBack={handleWizardBack}
            showApplyToAll={shopCountMode === 'multiple'}
          />
        )}

        {/* ── SERVICES STEP ── */}
        {step === 'services' && (
          <ServicesStep
            branchName={multiBranches[activeConfigBranchIdx]?.name}
            branchIndex={activeConfigBranchIdx}
            totalBranches={multiBranches.length}
            services={branchServices[activeConfigBranchIdx.toString()] || []}
            onToggleService={handleToggleService}
            onPriceChange={handleServicePriceChange}
            onDurationChange={handleServiceDurationChange}
            onRemoveService={handleRemoveService}
            newServiceName={newServiceName}
            setNewServiceName={setNewServiceName}
            newServicePrice={newServicePrice}
            setNewServicePrice={setNewServicePrice}
            newServiceDuration={newServiceDuration}
            setNewServiceDuration={setNewServiceDuration}
            onAddService={handleAddService}
            onApplyToAll={handleApplyAllSettingsToAll}
            onNext={handleServicesNext}
            onBack={handleWizardBack}
            showApplyToAll={shopCountMode === 'multiple' && activeConfigBranchIdx === 0}
            isLastStep={activeConfigBranchIdx === multiBranches.length - 1}
          />
        )}

        {/* ── ARTIFICIAL CREATING LOADING SCREEN ── */}
        {step === 'creating_loading' && (
          <CreatingLoadingStep loadingStage={loadingStage} />
        )}

        {/* ── SUCCESS ── */}
        {step === 'success' && (
          <SuccessStep salonName={salonName} />
        )}
      </div>
    </div>
  );
}
