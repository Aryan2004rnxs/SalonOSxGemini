import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  LogOut, Building2, MapPin, Plus, Ticket, ChevronRight, Loader2,
  X, RefreshCw, PlusCircle, Sun, Moon, ArrowRight, CheckCircle2,
  Sliders, Edit, User, Lock, Store
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { useTheme } from '../contexts/ThemeContext';
import { getWhatsAppSettings, updateWhatsAppSettings, getWhatsAppPermissions, requestPrivateNumber, type WhatsAppSettings, type WhatsAppPermissions } from '../services/whatsappService';
import './auth/auth.css';

interface Branch {
  id: string;
  name: string;
  is_active: boolean;
}

interface CatalogItem {
  id: string;
  name: string;
  default_price: number;
  is_active: boolean;
}

interface SettingsPageProps {
  setActiveTab?: (tab: string) => void;
}

export default function SettingsPage({ setActiveTab }: SettingsPageProps = {}) {
  const { workspace, user, signOut, selectWorkspace, refreshSession } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [branches, setBranches] = useState<Branch[]>([]);

  // Setup panel states
  const [workflowModeState, setWorkflowModeState] = useState<'BILLING_FIRST' | 'CUSTOMER_FIRST'>('BILLING_FIRST');
  const [enableWalletsState, setEnableWalletsState] = useState(false);

  // Manage Service list states
  const [showServiceListModal, setShowServiceListModal] = useState(false);
  const [branchServices, setBranchServices] = useState<CatalogItem[]>([]);
  const [loadingServices, setLoadingServices] = useState(false);

  // Add / Edit Service states
  const [showAddEditServiceModal, setShowAddEditServiceModal] = useState(false);
  const [editingService, setEditingService] = useState<CatalogItem | null>(null);
  const [serviceNameInput, setServiceNameInput] = useState('');
  const [servicePriceInput, setServicePriceInput] = useState('');
  const [serviceError, setServiceError] = useState('');
  const [serviceLoading, setServiceLoading] = useState(false);

  // Add branch modal
  const [showAddBranch, setShowAddBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [addBranchLoading, setAddBranchLoading] = useState(false);
  const [addBranchError, setAddBranchError] = useState('');

  // Create org modal
  const [showCreateOrg, setShowCreateOrg] = useState(false);
  const [newOrgName, setNewOrgName] = useState('');
  const [newOrgBranch, setNewOrgBranch] = useState('Main Branch');
  const [createOrgLoading, setCreateOrgLoading] = useState(false);
  const [createOrgError, setCreateOrgError] = useState('');

  // View invites modal
  const [showMyCode, setShowMyCode] = useState(false);
  const [myInvites, setMyInvites] = useState<{ code: string; full_name: string; role: string; expires_at: string }[]>([]);
  const [loadingInvites, setLoadingInvites] = useState(false);



  // Join invite modal
  const [showJoinInvite, setShowJoinInvite] = useState(false);
  const [joinCode, setJoinCode] = useState('');
  const [joinLoading, setJoinLoading] = useState(false);
  const [joinError, setJoinError] = useState('');
  const [joinSuccess, setJoinSuccess] = useState(false);

  // Workspace switcher
  const [showSwitcher, setShowSwitcher] = useState(false);
  const [allMemberships, setAllMemberships] = useState<{ org_id: string; org_name: string; role: string }[]>([]);
  const [switchLoading, setSwitchLoading] = useState<string | null>(null);

  const [showSalonSetup, setShowSalonSetup] = useState(false);

  // Profile modal
  const [showProfile, setShowProfile] = useState(false);
  const [profileName, setProfileName] = useState('');
  const [profileEmail, setProfileEmail] = useState('');
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileError, setProfileError] = useState('');
  const [profileSuccess, setProfileSuccess] = useState('');

  // Salon details modal (Owner only)
  const [showSalonDetails, setShowSalonDetails] = useState(false);
  const [salonName, setSalonName] = useState('');
  const [salonDetailsLoading, setSalonDetailsLoading] = useState(false);
  const [salonDetailsError, setSalonDetailsError] = useState('');
  const [salonDetailsSuccess, setSalonDetailsSuccess] = useState('');

  // WhatsApp Settings state
  const [showWASetup, setShowWASetup] = useState(false);
  const [waSettings, setWaSettings] = useState<WhatsAppSettings | null>(null);
  const [waPerms, setWaPerms] = useState<WhatsAppPermissions | null>(null);
  const [waLoading, setWaLoading] = useState(false);
  const [waPrivateNumberInput, setWaPrivateNumberInput] = useState('');
  
  const isOwnerOrManager = workspace?.role === 'OWNER' || workspace?.role === 'MANAGER';

  useEffect(() => {
    if (workspace) {
      setWorkflowModeState(workspace.workflowMode);
      setEnableWalletsState(workspace.enableWallets);
    }
  }, [workspace]);

  // Fetch WhatsApp Settings when opening the section
  useEffect(() => {
    async function loadWASetup() {
      if (showWASetup && workspace?.branchId) {
        setWaLoading(true);
        const perms = await getWhatsAppPermissions(workspace.branchId);
        const settings = await getWhatsAppSettings(workspace.branchId);
        setWaPerms(perms);
        setWaSettings(settings);
        setWaLoading(false);
      }
    }
    loadWASetup();
  }, [showWASetup, workspace?.branchId]);

  async function handleToggleWASetting(field: keyof WhatsAppSettings, value: boolean) {
    if (!workspace?.branchId || !waSettings) return;
    const newSettings = { ...waSettings, [field]: value };
    setWaSettings(newSettings); // Optimistic UI
    try {
      await updateWhatsAppSettings(workspace.branchId, { [field]: value });
    } catch (e) {
      alert('Failed to update setting');
      setWaSettings(waSettings); // Revert
    }
  }

  async function handleRequestPrivateWaNumber() {
    if (!workspace?.branchId || !waPrivateNumberInput.trim()) return;
    setWaLoading(true);
    try {
      await requestPrivateNumber(workspace.branchId, waPrivateNumberInput.trim());
      const perms = await getWhatsAppPermissions(workspace.branchId);
      setWaPerms(perms);
    } catch (e) {
      alert('Failed to request private number.');
    } finally {
      setWaLoading(false);
    }
  }

  async function handleUpdateWorkflow(mode: 'BILLING_FIRST' | 'CUSTOMER_FIRST') {
    if (!workspace?.branchId || !workspace?.orgId) return;
    setWorkflowModeState(mode);
    try {
      const { error: updateError } = await supabase
        .from('branches')
        .update({ workflow_mode: mode })
        .eq('id', workspace.branchId);

      if (updateError) throw updateError;

      const { error: rpcErr } = await supabase.rpc('set_user_context', {
        target_org_id: workspace.orgId,
        target_branch_id: workspace.branchId
      });
      if (rpcErr) throw rpcErr;
      await refreshSession();
    } catch (err) {
      console.error('Failed to update workflow mode:', err);
    }
  }

  async function handleToggleWallets(checked: boolean) {
    if (!workspace?.branchId || !workspace?.orgId) return;
    setEnableWalletsState(checked);
    try {
      const { error: updateError } = await supabase
        .from('branches')
        .update({ enable_wallets: checked })
        .eq('id', workspace.branchId);

      if (updateError) throw updateError;

      const { error: rpcErr } = await supabase.rpc('set_user_context', {
        target_org_id: workspace.orgId,
        target_branch_id: workspace.branchId
      });
      if (rpcErr) throw rpcErr;
      await refreshSession();
    } catch (err) {
      console.error('Failed to toggle wallets:', err);
    }
  }

  async function fetchBranchServices() {
    if (!workspace?.orgId) return;
    setLoadingServices(true);
    try {
      let query = supabase
        .from('catalog_items')
        .select('id, name, default_price, is_active')
        .eq('org_id', workspace.orgId)
        .eq('type', 'SERVICE')
        .order('name');

      if (workspace.branchId) {
        query = query.or(`branch_id.eq.${workspace.branchId},branch_id.is.null`);
      }

      const { data, error } = await query;
      if (error) throw error;
      setBranchServices((data as any[]) ?? []);
    } catch (err) {
      console.error('Failed to fetch services:', err);
    } finally {
      setLoadingServices(false);
    }
  }

  async function handleToggleServiceActive(serviceId: string, currentActiveStatus: boolean) {
    try {
      const { error } = await supabase
        .from('catalog_items')
        .update({ is_active: !currentActiveStatus })
        .eq('id', serviceId);
      if (error) throw error;
      setBranchServices(prev => prev.map(s => s.id === serviceId ? { ...s, is_active: !currentActiveStatus } : s));
    } catch (err) {
      console.error('Failed to toggle service active state:', err);
    }
  }

  async function handleSaveService(e: React.FormEvent) {
    e.preventDefault();
    const name = serviceNameInput.trim();
    const price = parseFloat(servicePriceInput);

    if (!name) { setServiceError('Service name is required'); return; }
    if (isNaN(price) || price < 0) { setServiceError('Please enter a valid price'); return; }

    setServiceLoading(true);
    setServiceError('');

    try {
      if (editingService) {
        const { error } = await supabase
          .from('catalog_items')
          .update({ name, default_price: price })
          .eq('id', editingService.id);
        if (error) throw error;
      } else {
        const { error } = await supabase
          .from('catalog_items')
          .insert({
            org_id: workspace!.orgId,
            branch_id: workspace!.branchId || null,
            name,
            default_price: price,
            duration_minutes: 30,
            type: 'SERVICE',
            is_active: true
          });
        if (error) throw error;
      }
      setShowAddEditServiceModal(false);
      setEditingService(null);
      setServiceNameInput('');
      setServicePriceInput('');
      fetchBranchServices();
    } catch (err: any) {
      setServiceError(err.message || 'An error occurred while saving the service.');
    } finally {
      setServiceLoading(false);
    }
  }

  function handleOpenAddService() {
    setEditingService(null);
    setServiceNameInput('');
    setServicePriceInput('');
    setServiceError('');
    setShowAddEditServiceModal(true);
  }

  function handleOpenEditService(service: CatalogItem) {
    setEditingService(service);
    setServiceNameInput(service.name);
    setServicePriceInput(service.default_price.toString());
    setServiceError('');
    setShowAddEditServiceModal(true);
  }

  // ─── MANAGE SERVICE LIST MODAL ────────────────────────────────
  const renderServiceListModal = () => {
    if (!showServiceListModal) return null;

    return createPortal(
      <div className="modal-overlay animate-fade-in" onClick={e => { if (e.target === e.currentTarget) setShowServiceListModal(false); }} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 900 }}>
        <div className="modal-content animate-slide-up glass-panel" style={{ width: '95%', maxWidth: '520px', padding: '1.5rem', maxHeight: '85dvh', overflowY: 'auto', border: '1px solid var(--border-color)', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.75rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--accent-secondary)' }}>
              <Sliders size={20} />
              <h3 className="h3" style={{ margin: 0, fontWeight: 700 }}>Manage Services</h3>
            </div>
            <button className="modal-close" onClick={() => setShowServiceListModal(false)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--text-tertiary)' }}><X size={20} /></button>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>
              Active services will appear on the Walk-in menu.
            </span>
            <button
              onClick={handleOpenAddService}
              className="btn btn-secondary btn-sm"
              style={{ padding: '0.375rem 0.75rem', borderRadius: 'var(--radius-full)', display: 'flex', alignItems: 'center', gap: '4px', background: 'var(--accent-secondary-light)', color: 'var(--accent-secondary)', border: '1px solid rgba(155, 133, 102, 0.2)' }}
            >
              <Plus size={14} /> Add Service
            </button>
          </div>

          <div style={{ flex: 1, overflowY: 'auto', maxHeight: '50dvh', display: 'flex', flexDirection: 'column', gap: '0.5rem', paddingRight: '0.25rem' }}>
            {loadingServices ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                <div className="skeleton-pulse skeleton-text" style={{ height: '48px' }} />
                <div className="skeleton-pulse skeleton-text" style={{ height: '48px' }} />
              </div>
            ) : branchServices.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '2rem 0', color: 'var(--text-tertiary)', fontStyle: 'italic', fontSize: '0.875rem' }}>
                No services added for this branch yet.
              </div>
            ) : (
              branchServices.map(service => (
                <div
                  key={service.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '0.75rem 1rem',
                    borderRadius: 'var(--radius-md)',
                    background: 'var(--bg-tertiary)',
                    border: '1px solid var(--border-color)',
                    transition: 'all 0.2s',
                    opacity: service.is_active ? 1 : 0.6
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                    <span style={{ fontSize: '0.9375rem', fontWeight: 600, color: 'var(--text-primary)' }}>{service.name}</span>
                    <span style={{ fontSize: '0.875rem', fontWeight: 700, color: 'var(--accent-primary)' }}>₹{service.default_price}</span>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                    {/* Active Inactive toggle slider */}
                    <label className="switch" style={{ position: 'relative', display: 'inline-block', width: '34px', height: '20px' }}>
                      <input
                        type="checkbox"
                        checked={service.is_active}
                        onChange={() => handleToggleServiceActive(service.id, service.is_active)}
                        style={{ opacity: 0, width: 0, height: 0 }}
                      />
                      <span className="slider" style={{
                        position: 'absolute', cursor: 'pointer', top: 0, left: 0, right: 0, bottom: 0,
                        backgroundColor: service.is_active ? 'var(--accent-secondary)' : 'var(--bg-primary)',
                        border: '1px solid var(--border-color)',
                        borderRadius: '20px', transition: '0.3s'
                      }}>
                        <span style={{
                          position: 'absolute', content: '""', height: '14px', width: '14px', left: '2px', bottom: '2px',
                          backgroundColor: 'white', borderRadius: '50%', transition: '0.3s',
                          transform: service.is_active ? 'translateX(14px)' : 'none'
                        }} />
                      </span>
                    </label>

                    {/* Edit button */}
                    <button
                      onClick={() => handleOpenEditService(service)}
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: 'var(--text-secondary)',
                        cursor: 'pointer',
                        padding: '0.25rem',
                        display: 'flex',
                        alignItems: 'center'
                      }}
                    >
                      <Edit size={16} />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setShowServiceListModal(false)}
            style={{ width: '100%', padding: '0.75rem', borderRadius: 'var(--radius-md)', justifyContent: 'center' }}
          >
            Close
          </button>
        </div>
      </div>,
      document.body
    );
  };

  // ─── ADD/EDIT SERVICE FORM MODAL ──────────────────────────────
  const renderAddEditServiceModal = () => {
    if (!showAddEditServiceModal) return null;

    return createPortal(
      <div className="modal-overlay animate-fade-in" onClick={e => { if (e.target === e.currentTarget) setShowAddEditServiceModal(false); }} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
        <div className="modal-content animate-slide-up glass-panel" style={{ width: '90%', maxWidth: '400px', padding: '1.5rem', border: '1px solid var(--border-color)', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.75rem' }}>
            <h3 className="h3" style={{ margin: 0, fontWeight: 700 }}>
              {editingService ? 'Edit Service' : 'Add New Service'}
            </h3>
            <button className="modal-close" onClick={() => setShowAddEditServiceModal(false)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--text-tertiary)' }}><X size={20} /></button>
          </div>

          <form onSubmit={handleSaveService} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }} noValidate>
            {serviceError && <div className="auth-error"><span>{serviceError}</span></div>}

            <div className="auth-field" style={{ margin: 0 }}>
              <label className="auth-label">Service Name</label>
              <input
                type="text"
                placeholder="e.g. Haircut & Blowdry"
                className="auth-input"
                value={serviceNameInput}
                onChange={e => { setServiceNameInput(e.target.value); setServiceError(''); }}
                autoFocus
                disabled={serviceLoading}
                maxLength={100}
              />
            </div>

            <div className="auth-field" style={{ margin: 0 }}>
              <label className="auth-label">Default Price (₹)</label>
              <input
                type="number"
                placeholder="e.g. 500"
                className="auth-input"
                value={servicePriceInput}
                onChange={e => { setServicePriceInput(e.target.value); setServiceError(''); }}
                disabled={serviceLoading}
                min="0"
                step="0.01"
              />
            </div>

            <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.5rem' }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowAddEditServiceModal(false)}
                disabled={serviceLoading}
                style={{ flex: 1, padding: '0.75rem', borderRadius: 'var(--radius-md)', justifyContent: 'center' }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={serviceLoading || !serviceNameInput.trim()}
                style={{ flex: 1, padding: '0.75rem', borderRadius: 'var(--radius-md)', justifyContent: 'center' }}
              >
                {serviceLoading ? <Loader2 size={16} className="auth-spinner" /> : 'Save Service'}
              </button>
            </div>
          </form>

        </div>
      </div>,
      document.body
    );
  };

  useEffect(() => {
    if (workspace?.orgId) {
      fetchBranches();
    }
  }, [workspace?.orgId]);

  async function fetchBranches() {
    if (!workspace?.orgId || !user?.id) return;

    if (workspace.role === 'OWNER') {
      // Owners can see and switch to all active branches
      const { data } = await supabase
        .from('branches')
        .select('id, name, is_active')
        .eq('org_id', workspace.orgId)
        .eq('is_active', true)
        .order('created_at');
      setBranches(data ?? []);
    } else {
      // Managers, Staff, and Apprentices can only see branches they are assigned to
      const { data: assignments } = await supabase
        .from('staff_branch_assignments')
        .select('branch_id')
        .eq('user_id', user.id);

      const assignedBranchIds = (assignments ?? []).map(a => a.branch_id);

      if (assignedBranchIds.length === 0) {
        setBranches([]);
        return;
      }

      const { data } = await supabase
        .from('branches')
        .select('id, name, is_active')
        .eq('org_id', workspace.orgId)
        .eq('is_active', true)
        .in('id', assignedBranchIds)
        .order('created_at');
      setBranches(data ?? []);
    }
  }

  async function handleAddBranch(e: React.FormEvent) {
    e.preventDefault();
    const name = newBranchName.trim();
    if (!name) { setAddBranchError('Branch name is required'); return; }
    if (name.length < 2 || name.length > 100) { setAddBranchError('Name must be 2-100 characters'); return; }

    setAddBranchLoading(true);
    setAddBranchError('');

    const { error } = await supabase
      .from('branches')
      .insert({ org_id: workspace!.orgId, name, is_active: true });

    setAddBranchLoading(false);
    if (error) { setAddBranchError(error.message); return; }

    setShowAddBranch(false);
    setNewBranchName('');
    fetchBranches();
  }

  async function handleCreateOrg(e: React.FormEvent) {
    e.preventDefault();
    const name = newOrgName.trim();
    if (!name) { setCreateOrgError('Salon name is required'); return; }
    if (name.length < 2 || name.length > 100) { setCreateOrgError('Name must be 2-100 characters'); return; }

    setCreateOrgLoading(true);
    setCreateOrgError('');

    const { error } = await supabase.rpc('create_new_salon', {
      salon_name: name,
      branch_name: newOrgBranch.trim() || 'Main Branch',
      p_salon_type: 'UNISEX',
    });

    if (error) {
      setCreateOrgError(error.message);
      setCreateOrgLoading(false);
      return;
    }

    // Refresh to pick up the new JWT claims (create_new_salon stamps them)
    await refreshSession();
    setCreateOrgLoading(false);
    setShowCreateOrg(false);
    setNewOrgName('');
    setNewOrgBranch('Main Branch');
  }

  async function handleSwitchBranch(branchId: string) {
    if (!workspace?.orgId) return;
    setSwitchLoading(branchId);
    await selectWorkspace(workspace.orgId, branchId);
    setSwitchLoading(null);
  }

  async function handleJoinInvite(e: React.FormEvent) {
    e.preventDefault();
    const code = joinCode.trim().toUpperCase();
    if (!code) { setJoinError('Please enter an invite code'); return; }

    setJoinLoading(true);
    setJoinError('');

    const { data, error } = await supabase.rpc('verify_and_accept_invite', {
      p_invite_code: code,
    });

    if (error) {
      setJoinError(error.message);
      setJoinLoading(false);
      return;
    }

    setJoinSuccess(true);
    setJoinLoading(false);

    // Switch to the newly joined workspace
    const orgId = (data as any)?.org_id;
    if (orgId) {
      await selectWorkspace(orgId);
    } else {
      await refreshSession();
    }
  }

  function resetJoinInvite() {
    setShowJoinInvite(false);
    setJoinCode('');
    setJoinError('');
    setJoinSuccess(false);
  }

  async function handleLoadMyInvites() {
    setShowMyCode(true);
    setLoadingInvites(true);
    const { data } = await supabase
      .from('pending_staff_invites')
      .select('full_name, role, expires_at')
      .eq('org_id', workspace!.orgId)
      .eq('is_used', false)
      .gt('expires_at', new Date().toISOString())
      .order('expires_at', { ascending: false })
      .limit(10);
    setMyInvites(data?.map(d => ({ code: '', full_name: d.full_name, role: d.role, expires_at: d.expires_at })) ?? []);
    setLoadingInvites(false);
  }



  async function handleLoadWorkspaces() {
    setShowSwitcher(true);
    const { data } = await supabase
      .from('memberships')
      .select('org_id, role, organizations(name)')
      .eq('user_id', user!.id)
      .eq('is_active', true);

    setAllMemberships((data ?? []).map((m: any) => ({
      org_id: m.org_id,
      org_name: m.organizations?.name ?? 'Unknown',
      role: m.role,
    })));
  }

  async function handleSwitchOrg(orgId: string) {
    setSwitchLoading(orgId);
    await selectWorkspace(orgId);
    setSwitchLoading(null);
    setShowSwitcher(false);
  }

  async function handleOpenProfile() {
    setShowProfile(true);
    setProfileError('');
    setProfileSuccess('');
    setProfileLoading(true);
    const { data } = await supabase
      .from('users')
      .select('full_name, email, phone_number')
      .eq('id', user!.id)
      .single();
    if (data) {
      setProfileName(data.full_name || '');
      setProfileEmail(data.email || '');
    }
    setProfileLoading(false);
  }

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    const name = profileName.trim();
    if (!name || name.length < 2) { setProfileError('Name must be at least 2 characters'); return; }

    setProfileLoading(true);
    setProfileError('');
    setProfileSuccess('');

    const updates: Record<string, string> = { full_name: name };
    const emailVal = profileEmail.trim();
    if (emailVal && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailVal)) {
      setProfileError('Please enter a valid email address');
      setProfileLoading(false);
      return;
    }
    if (emailVal) updates.email = emailVal;

    const { error } = await supabase
      .from('users')
      .update(updates)
      .eq('id', user!.id);

    setProfileLoading(false);
    if (error) { setProfileError(error.message); return; }
    setProfileSuccess('Profile updated');
    setTimeout(() => {
      setShowProfile(false);
      setProfileSuccess('');
    }, 1000);
  }

  async function handleOpenSalonDetails() {
    setShowSalonDetails(true);
    setSalonDetailsError('');
    setSalonDetailsSuccess('');
    setSalonName(workspace?.orgName || '');
  }

  async function handleSaveSalonDetails(e: React.FormEvent) {
    e.preventDefault();
    const name = salonName.trim();
    if (!name || name.length < 2) { setSalonDetailsError('Salon name must be at least 2 characters'); return; }

    setSalonDetailsLoading(true);
    setSalonDetailsError('');
    setSalonDetailsSuccess('');

    const { error } = await supabase
      .from('organizations')
      .update({ name })
      .eq('id', workspace!.orgId);

    setSalonDetailsLoading(false);
    if (error) { setSalonDetailsError(error.message); return; }
    setSalonDetailsSuccess('Salon details updated');
    await refreshSession();
    setTimeout(() => setSalonDetailsSuccess(''), 2000);
  }

  return (
    <div className="animate-slide-up">
      <h2 className="h2">Settings</h2>
      <p className="text-body" style={{ marginTop: '0.25rem', marginBottom: '1.5rem' }}>
        Manage your salon workspace
      </p>

      {/* Profile */}
      <div className="settings-section">
        <h3 className="settings-section-title">Profile</h3>
        <button
          className="settings-action-btn"
          onClick={handleOpenProfile}
          style={{ width: '100%' }}
        >
          <User size={18} />
          <span>My Profile</span>
          <ChevronRight size={16} className="text-tertiary" />
        </button>
      </div>

      {/* Workspace Info */}
      <div className="settings-section">
        <h3 className="settings-section-title">Current Workspace</h3>
        <div className="glass-panel settings-info-card">
          <div className="settings-info-row">
            <Building2 size={16} className="text-secondary" />
            <div className="settings-org-name">
              <span>{workspace?.orgName ?? '—'}</span>
              {workspace?.branchName && (
                <span style={{ marginLeft: '8px', color: 'var(--text-secondary)' }}>[{workspace.branchName}]</span>
              )}
            </div>
          </div>
          <div className="settings-info-row">
            <span className="settings-role-badge">{workspace?.role}</span>
          </div>
        </div>
        {workspace?.role === 'OWNER' && (
          <button
            className="settings-action-btn"
            onClick={handleOpenSalonDetails}
            style={{ width: '100%', marginTop: '0.75rem' }}
          >
            <Store size={18} />
            <span>Salon Details</span>
            <ChevronRight size={16} className="text-tertiary" />
          </button>
        )}
      </div>

      {/* Appearance */}
      <div className="settings-section">
        <h3 className="settings-section-title">Theme</h3>
        <div className="settings-actions">
          <button 
            className="settings-action-btn" 
            onClick={toggleTheme}
            style={{ 
              background: theme === 'light' ? 'var(--bg-tertiary)' : 'rgba(255, 255, 255, 0.05)', 
              border: '1px solid var(--border-color)', 
              fontWeight: 600,
              padding: '1rem',
              borderRadius: 'var(--radius-md)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              {theme === 'light' ? <Moon size={20} color="var(--accent-secondary)" /> : <Sun size={20} color="var(--accent-primary)" />}
              <span>{theme === 'light' ? 'Switch to Dark Mode' : 'Switch to Light Mode'}</span>
            </div>
            <div style={{ 
              width: '40px', height: '24px', borderRadius: '12px', background: theme === 'light' ? 'var(--border-color)' : 'var(--accent-secondary)',
              position: 'relative', transition: 'all 0.3s'
            }}>
              <div style={{
                position: 'absolute', top: '2px', left: theme === 'light' ? '2px' : '18px', width: '20px', height: '20px',
                background: 'white', borderRadius: '50%', transition: 'all 0.3s'
              }} />
            </div>
          </button>
        </div>
      </div>

      {/* Salon & Branch Setup (Owner) */}
      {workspace?.role === 'OWNER' && (
        <div className="settings-section animate-slide-up">
          <button 
            className="settings-section-title" 
            onClick={() => setShowSalonSetup(!showSalonSetup)}
            style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'transparent', border: 'none', cursor: 'pointer', padding: '0', textAlign: 'left', color: 'var(--text-secondary)', fontSize: '0.8125rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em' }}
          >
            <span>Salon & Branch Setup (Owner Only)</span>
            <ChevronRight size={16} style={{ transform: showSalonSetup ? 'rotate(90deg)' : 'none', transition: 'transform 0.2s' }} />
          </button>
          
          {showSalonSetup && (
            <div className="glass-panel animate-slide-up" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1.25rem', border: '1px solid var(--border-color)', marginBottom: '1.5rem', marginTop: '1rem' }}>
            
            {/* Workflow Mode Selector */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              <label style={{ fontSize: '0.8125rem', fontWeight: 700, color: 'var(--text-secondary)' }}>Branch Billing Workflow</label>
              <div className="selector-tab-group" style={{ margin: 0, display: 'flex', gap: '2px', background: 'var(--bg-tertiary)', padding: '2px', borderRadius: 'var(--radius-sm)' }}>
                <button
                  type="button"
                  className={`selector-tab ${workflowModeState === 'BILLING_FIRST' ? 'active' : ''}`}
                  onClick={() => handleUpdateWorkflow('BILLING_FIRST')}
                  style={{ flex: 1, padding: '0.5rem', fontSize: '0.8125rem', display: 'flex', justifyContent: 'center' }}
                >
                  Billing First
                </button>
                <button
                  type="button"
                  className={`selector-tab ${workflowModeState === 'CUSTOMER_FIRST' ? 'active' : ''}`}
                  onClick={() => handleUpdateWorkflow('CUSTOMER_FIRST')}
                  style={{ flex: 1, padding: '0.5rem', fontSize: '0.8125rem', display: 'flex', justifyContent: 'center' }}
                >
                  Customer First
                </button>
              </div>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>
                {workflowModeState === 'BILLING_FIRST' 
                  ? 'Billing First: Check out walk-ins on a single quick billing screen.' 
                  : 'Customer First: 3-step checkout wizard with check-in, services, and payments.'}
              </span>
            </div>

            <hr style={{ border: 'none', borderTop: '1px solid var(--border-color)', margin: '0.25rem 0' }} />

            {/* Wallets Toggle (Coming Soon) */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', opacity: 0.65 }}>
              <div>
                <div style={{ fontSize: '0.875rem', fontWeight: 650, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  Customer Wallet Module <span style={{ fontSize: '0.625rem', fontWeight: 700, padding: '1px 5px', borderRadius: '3px', color: 'var(--accent-secondary)', background: 'var(--accent-secondary-light)' }}>COMING SOON</span>
                </div>
                <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>Enable payment collection via customer digital wallets.</div>
              </div>
              <label className="switch" style={{ position: 'relative', display: 'inline-block', width: '38px', height: '22px', flexShrink: 0, cursor: 'not-allowed' }}>
                <input
                  type="checkbox"
                  disabled
                  checked={enableWalletsState}
                  onChange={(e) => handleToggleWallets(e.target.checked)}
                  style={{ opacity: 0, width: 0, height: 0 }}
                />
                <span className="slider" style={{
                  position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
                  backgroundColor: 'var(--bg-tertiary)',
                  border: '1px solid var(--border-color)',
                  borderRadius: '22px'
                }}>
                  <span style={{
                    position: 'absolute', content: '""', height: '16px', width: '16px', left: '2px', bottom: '2px',
                    backgroundColor: 'white', borderRadius: '50%'
                  }} />
                </span>
              </label>
            </div>

            <hr style={{ border: 'none', borderTop: '1px solid var(--border-color)', margin: '0.25rem 0' }} />

            {/* WhatsApp Premium Feature Toggle */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', opacity: 1 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div>
                  <div style={{ fontSize: '0.875rem', fontWeight: 650, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    WhatsApp Setup <span style={{ fontSize: '0.625rem', fontWeight: 700, padding: '1px 5px', borderRadius: '3px', color: 'var(--accent-primary)', background: 'var(--accent-primary-light)' }}>PREMIUM</span>
                  </div>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>Send automated reminders, recalls, and digital receipts on WhatsApp.</div>
                </div>
                <button 
                  className="btn btn-outline" 
                  style={{ padding: '0.4rem 0.8rem', fontSize: '0.75rem', borderRadius: 'var(--radius-md)' }}
                  onClick={() => setShowWASetup(!showWASetup)}
                >
                  {showWASetup ? 'Close' : 'Configure'}
                </button>
              </div>

              {showWASetup && (
                <div style={{ background: 'var(--bg-tertiary)', padding: '1rem', borderRadius: 'var(--radius-md)', marginTop: '0.5rem' }}>
                  {waLoading ? (
                    <div style={{ display: 'flex', justifyContent: 'center', padding: '1rem' }}><Loader2 className="animate-spin text-tertiary" size={20} /></div>
                  ) : !waPerms?.is_premium_enabled ? (
                    <div style={{ textAlign: 'center', padding: '1rem 0' }}>
                      <Lock size={32} color="var(--text-tertiary)" style={{ margin: '0 auto 0.5rem auto' }} />
                      <div style={{ fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-primary)' }}>Premium Feature</div>
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginTop: '0.25rem' }}>Upgrade your plan to unlock WhatsApp automation.</div>
                      <button className="btn btn-primary" style={{ marginTop: '1rem' }} onClick={() => alert('Contact Support to upgrade!')}>Upgrade Plan</button>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                      
                      {/* Universal vs Private Selection (Visual only, changes based on status) */}
                      <div style={{ background: 'var(--bg-primary)', padding: '0.75rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-color)' }}>
                        <div style={{ fontSize: '0.8125rem', fontWeight: 600, marginBottom: '0.5rem' }}>Sender Identity</div>
                        
                        {waPerms.setup_type === 'UNIVERSAL' && waPerms.private_status === 'NONE' && (
                          <div>
                            <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginBottom: '0.5rem' }}>
                              Currently using our <b>Universal Hivance Number</b>. To use your own number, request a Private Setup.
                            </div>
                            <div style={{ display: 'flex', gap: '0.5rem' }}>
                              <input 
                                type="text" 
                                className="input-field" 
                                placeholder="Enter your 10-digit number"
                                style={{ flex: 1, padding: '0.4rem', fontSize: '0.8125rem' }}
                                value={waPrivateNumberInput}
                                onChange={(e) => setWaPrivateNumberInput(e.target.value)}
                              />
                              <button className="btn btn-secondary" style={{ padding: '0.4rem 0.8rem', fontSize: '0.75rem' }} onClick={handleRequestPrivateWaNumber}>
                                Request
                              </button>
                            </div>
                          </div>
                        )}

                        {waPerms.private_status === 'PENDING' && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--accent-secondary)', fontSize: '0.75rem', fontWeight: 600 }}>
                            <Loader2 className="animate-spin" size={16} /> 
                            Setting up your private number: {waPerms.private_number}. Please wait.
                          </div>
                        )}

                        {waPerms.private_status === 'APPROVED' && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--success-color)', fontSize: '0.75rem', fontWeight: 600 }}>
                            <CheckCircle2 size={16} /> 
                            Private Number Active: {waPerms.private_number}
                          </div>
                        )}
                        
                        {waPerms.private_status === 'REJECTED' && (
                          <div style={{ color: 'var(--danger-color)', fontSize: '0.75rem' }}>
                            Private number request was rejected. Please contact support.
                          </div>
                        )}
                      </div>

                      {/* Granular Toggles (Only show if not pending) */}
                      {waSettings && waPerms.private_status !== 'PENDING' && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                          <div style={{ fontSize: '0.8125rem', fontWeight: 600 }}>Message Preferences</div>
                          
                          {[
                            { key: 'is_enabled', label: 'Enable All WhatsApp Features' },
                            { key: 'enable_billing_messages', label: 'Send Digital Receipts' },
                            { key: 'enable_booking_messages', label: 'Send Booking Confirmations' },
                            { key: 'enable_campaign_messages', label: 'Allow Bulk Campaigns' },
                          ].map((setting) => (
                            <div key={setting.key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                              <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>{setting.label}</span>
                              <label className="switch" style={{ position: 'relative', display: 'inline-block', width: '38px', height: '22px', flexShrink: 0 }}>
                                <input
                                  type="checkbox"
                                  checked={Boolean((waSettings as any)[setting.key])}
                                  onChange={(e) => handleToggleWASetting(setting.key as keyof WhatsAppSettings, e.target.checked)}
                                  style={{ opacity: 0, width: 0, height: 0 }}
                                />
                                <span className="slider" style={{
                                  position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
                                  backgroundColor: (waSettings as any)[setting.key] ? 'var(--accent-primary)' : 'var(--bg-tertiary)',
                                  border: '1px solid var(--border-color)',
                                  borderRadius: '22px', transition: '0.4s'
                                }}>
                                  <span style={{
                                    position: 'absolute', content: '""', height: '16px', width: '16px', left: (waSettings as any)[setting.key] ? '20px' : '2px', bottom: '2px',
                                    backgroundColor: 'white', borderRadius: '50%', transition: '0.4s'
                                  }} />
                                </span>
                              </label>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            <hr style={{ border: 'none', borderTop: '1px solid var(--border-color)', margin: '0.25rem 0' }} />

            {/* Edit Service List Button */}
            <button
              type="button"
              onClick={() => {
                fetchBranchServices();
                setShowServiceListModal(true);
              }}
              className="btn btn-secondary"
              style={{ padding: '0.75rem', display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '0.5rem', width: '100%', borderRadius: 'var(--radius-md)', fontWeight: 600 }}
            >
              <span>Manage Service List</span>
              <ChevronRight size={16} />
            </button>

          </div>
          )}
        </div>
      )}

      {/* Actions */}
      <div className="settings-section">
        <h3 className="settings-section-title">Actions</h3>
        <div className="settings-actions">

          {/* Switch Workspace — everyone */}
          <button className="settings-action-btn" onClick={handleLoadWorkspaces} style={{ display: 'none' }}>
            <RefreshCw size={18} />
            <span>Switch Workspace</span>
            <ChevronRight size={16} className="text-tertiary" />
          </button>

          {/* Create New Organization — everyone (they become owner of the new org) */}
          <button className="settings-action-btn" onClick={() => setShowCreateOrg(true)} style={{ display: 'none' }}>
            <PlusCircle size={18} />
            <span>Create New Organization</span>
            <ChevronRight size={16} className="text-tertiary" />
          </button>

          {/* Join with Invite Code — everyone can join another salon */}
          <button className="settings-action-btn" onClick={() => setShowJoinInvite(true)}>
            <Ticket size={18} />
            <span>Join with Invite Code</span>
            <ChevronRight size={16} className="text-tertiary" />
          </button>

          {/* Add Branch — Owner only */}
          {workspace?.role === 'OWNER' && (
            <button className="settings-action-btn" onClick={() => setShowAddBranch(true)}>
              <Plus size={18} />
              <span>Add New Branch</span>
              <ChevronRight size={16} className="text-tertiary" />
            </button>
          )}



          {/* Manage Staff — Owner/Manager only */}
          {isOwnerOrManager && setActiveTab && (
            <button className="settings-action-btn" onClick={() => setActiveTab('staff')}>
              <User size={18} />
              <span>Manage Staff</span>
              <ChevronRight size={16} className="text-tertiary" />
            </button>
          )}

          {/* View Active Invites — Owner/Manager only */}
          {isOwnerOrManager && (
            <button className="settings-action-btn" onClick={handleLoadMyInvites}>
              <Ticket size={18} />
              <span>View Active Invites</span>
              <ChevronRight size={16} className="text-tertiary" />
            </button>
          )}

          {/* Sign out */}
          <button className="settings-action-btn settings-action-danger" onClick={signOut}>
            <LogOut size={18} />
            <span>Sign Out</span>
            <ChevronRight size={16} className="text-tertiary" />
          </button>
        </div>
      </div>

      {/* Branches list */}
      {branches.length > 0 && (
        <div className="settings-section">
          <h3 className="settings-section-title">Branches</h3>
          <div className="settings-branch-list">
            {branches.map(b => (
              <button
                key={b.id}
                className={`settings-branch-item ${b.id === workspace?.branchId ? 'active' : ''}`}
                onClick={() => handleSwitchBranch(b.id)}
                disabled={switchLoading !== null}
              >
                <MapPin size={14} />
                <span>{b.name}</span>
                {switchLoading === b.id && <Loader2 size={14} className="auth-spinner" />}
                {b.id === workspace?.branchId && <span className="settings-branch-active">Active</span>}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Create Organization Modal */}
      {showCreateOrg && createPortal(
        <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) setShowCreateOrg(false); }}>
          <div className="modal-content animate-slide-up">
            <div className="modal-header">
              <h3 className="h3">Create New Organization</h3>
              <button className="modal-close" onClick={() => setShowCreateOrg(false)}><X size={20} /></button>
            </div>
            <form className="modal-form" onSubmit={handleCreateOrg} noValidate>
              {createOrgError && <div className="auth-error"><span>{createOrgError}</span></div>}
              <div className="auth-field">
                <label className="auth-label">Salon Name</label>
                <input
                  type="text"
                  className="auth-input"
                  placeholder="Royal Cuts & Style"
                  value={newOrgName}
                  onChange={e => { setNewOrgName(e.target.value); setCreateOrgError(''); }}
                  autoFocus
                  disabled={createOrgLoading}
                  maxLength={100}
                />
              </div>
              <div className="auth-field">
                <label className="auth-label">First Branch Name</label>
                <input
                  type="text"
                  className="auth-input"
                  placeholder="Main Branch"
                  value={newOrgBranch}
                  onChange={e => setNewOrgBranch(e.target.value)}
                  disabled={createOrgLoading}
                  maxLength={100}
                />
                <span className="auth-hint">You can add more branches later</span>
              </div>
              <button type="submit" className="btn btn-primary auth-btn" disabled={createOrgLoading || !newOrgName.trim()}>
                {createOrgLoading ? <Loader2 size={20} className="auth-spinner" /> : 'Create Organization'}
              </button>
            </form>
          </div>
        </div>,
        document.body
      )}

      {/* Add Branch Modal */}
      {showAddBranch && createPortal(
        <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) setShowAddBranch(false); }}>
          <div className="modal-content animate-slide-up">
            <div className="modal-header">
              <h3 className="h3">Add New Branch</h3>
              <button className="modal-close" onClick={() => setShowAddBranch(false)}><X size={20} /></button>
            </div>
            <div className="modal-context">
              Adding to: <strong>{workspace?.orgName}</strong>
            </div>
            <form className="modal-form" onSubmit={handleAddBranch} noValidate>
              {addBranchError && <div className="auth-error"><span>{addBranchError}</span></div>}
              <div className="auth-field">
                <label className="auth-label">Branch Name</label>
                <input
                  type="text"
                  className="auth-input"
                  placeholder="South City Branch"
                  value={newBranchName}
                  onChange={e => { setNewBranchName(e.target.value); setAddBranchError(''); }}
                  autoFocus
                  disabled={addBranchLoading}
                  maxLength={100}
                />
              </div>
              <button type="submit" className="btn btn-primary auth-btn" disabled={addBranchLoading || !newBranchName.trim()}>
                {addBranchLoading ? <Loader2 size={20} className="auth-spinner" /> : 'Create Branch'}
              </button>
            </form>
          </div>
        </div>,
        document.body
      )}

      {/* View Invites Modal */}
      {showMyCode && createPortal(
        <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) setShowMyCode(false); }}>
          <div className="modal-content animate-slide-up">
            <div className="modal-header">
              <h3 className="h3">Pending Invites</h3>
              <button className="modal-close" onClick={() => setShowMyCode(false)}><X size={20} /></button>
            </div>
            {loadingInvites ? (
              <div className="page-loader"><Loader2 size={24} className="auth-spinner" /></div>
            ) : myInvites.length === 0 ? (
              <p className="text-body" style={{ textAlign: 'center', padding: '1.5rem 0' }}>No pending invites</p>
            ) : (
              <div className="invite-list">
                {myInvites.map((inv, i) => (
                  <div key={i} className="invite-list-item">
                    <div>
                      <strong style={{ color: 'var(--text-primary)' }}>{inv.full_name}</strong>
                      <span className="text-small"> — {inv.role}</span>
                    </div>
                    <span className="text-small">
                      Expires {new Date(inv.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>,
        document.body
      )}



      {/* Workspace Switcher Modal */}
      {showSwitcher && createPortal(
        <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) setShowSwitcher(false); }}>
          <div className="modal-content animate-slide-up">
            <div className="modal-header">
              <h3 className="h3">Switch Workspace</h3>
              <button className="modal-close" onClick={() => setShowSwitcher(false)}><X size={20} /></button>
            </div>
            {allMemberships.length === 0 ? (
              <p className="text-body" style={{ textAlign: 'center', padding: '1.5rem 0' }}>You only belong to one organization.</p>
            ) : (
              <div className="settings-branch-list">
                {allMemberships.map(m => (
                  <button
                    key={m.org_id}
                    className={`settings-branch-item ${m.org_id === workspace?.orgId ? 'active' : ''}`}
                    onClick={() => handleSwitchOrg(m.org_id)}
                    disabled={switchLoading !== null}
                  >
                    <Building2 size={14} />
                    <span>{m.org_name}</span>
                    <span className="text-small">{m.role}</span>
                    {switchLoading === m.org_id && <Loader2 size={14} className="auth-spinner" />}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>,
        document.body
      )}

      {/* Join with Invite Code Modal */}
      {showJoinInvite && createPortal(
        <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) resetJoinInvite(); }}>
          <div className="modal-content animate-slide-up">
            <div className="modal-header">
              <h3 className="h3">{joinSuccess ? 'Joined Successfully' : 'Join a Salon'}</h3>
              <button className="modal-close" onClick={resetJoinInvite}><X size={20} /></button>
            </div>

            {joinSuccess ? (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1rem', padding: '1rem 0' }}>
                <div style={{
                  width: '64px', height: '64px', borderRadius: 'var(--radius-full)',
                  background: 'var(--accent-secondary-light)', display: 'flex',
                  alignItems: 'center', justifyContent: 'center', color: 'var(--accent-secondary)'
                }}>
                  <CheckCircle2 size={32} />
                </div>
                <p className="text-body" style={{ textAlign: 'center' }}>
                  You've joined the salon and your workspace has been switched.
                </p>
                <button className="btn btn-primary auth-btn" onClick={resetJoinInvite}>
                  Done
                </button>
              </div>
            ) : (
              <form className="modal-form" onSubmit={handleJoinInvite} noValidate>
                <p className="text-small" style={{ margin: 0 }}>
                  Enter the invite code shared by the salon owner or manager to join their team.
                </p>

                {joinError && <div className="auth-error"><span>{joinError}</span></div>}

                <div className="auth-field">
                  <label className="auth-label">Invite Code</label>
                  <input
                    type="text"
                    className="auth-input"
                    placeholder="e.g. A3K9X2"
                    value={joinCode}
                    onChange={e => { setJoinCode(e.target.value.toUpperCase()); setJoinError(''); }}
                    autoFocus
                    disabled={joinLoading}
                    autoComplete="off"
                    autoCapitalize="characters"
                    maxLength={10}
                    style={{ letterSpacing: '0.15em', fontWeight: 600 }}
                  />
                  <span className="auth-hint">Codes are 6 characters and valid for 1 hour</span>
                </div>

                <button type="submit" className="btn btn-primary auth-btn" disabled={joinLoading || !joinCode.trim()}>
                  {joinLoading ? <Loader2 size={20} className="auth-spinner" /> : <>Join Salon <ArrowRight size={18} /></>}
                </button>
              </form>
            )}
          </div>
        </div>,
        document.body
      )}
      {renderServiceListModal()}
      {renderAddEditServiceModal()}

      {/* Profile Modal */}
      {showProfile && createPortal(
        <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) setShowProfile(false); }}>
          <div className="modal-content animate-slide-up">
            <div className="modal-header">
              <h3 className="h3">My Profile</h3>
              <button className="modal-close" onClick={() => setShowProfile(false)}><X size={20} /></button>
            </div>

            {profileLoading && !profileName ? (
              <div className="page-loader"><Loader2 size={24} className="auth-spinner" /></div>
            ) : (
              <form className="modal-form" onSubmit={handleSaveProfile} noValidate>
                {profileError && <div className="auth-error"><span>{profileError}</span></div>}
                {profileSuccess && <div style={{ padding: '0.5rem 0.75rem', borderRadius: 'var(--radius-sm)', background: 'var(--accent-secondary-light)', color: 'var(--accent-secondary)', fontSize: '0.8125rem', fontWeight: 600 }}>{profileSuccess}</div>}

                <div className="auth-field">
                  <label className="auth-label">Full Name</label>
                  <div style={{ position: 'relative' }}>
                    <input
                      type="text"
                      className="auth-input"
                      placeholder="Your full name"
                      value={profileName}
                      onChange={e => { setProfileName(e.target.value); setProfileError(''); }}
                      disabled={profileLoading}
                      maxLength={100}
                    />
                  </div>
                </div>

                <div className="auth-field">
                  <label className="auth-label">Email (optional)</label>
                  <div style={{ position: 'relative' }}>
                    <input
                      type="email"
                      className="auth-input"
                      placeholder="you@example.com"
                      value={profileEmail}
                      onChange={e => { setProfileEmail(e.target.value); setProfileError(''); }}
                      disabled={profileLoading}
                      maxLength={200}
                    />
                  </div>
                </div>

                <div className="auth-field">
                  <label className="auth-label">Phone Number</label>
                  <div style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <input
                      type="tel"
                      className="auth-input"
                      value={user?.user_metadata?.phone_number || user?.phone || ''}
                      disabled
                      style={{ opacity: 0.6, cursor: 'not-allowed' }}
                    />
                    <Lock size={14} style={{ position: 'absolute', right: '12px', color: 'var(--text-tertiary)' }} />
                  </div>
                  <span className="auth-hint">Phone number cannot be changed</span>
                </div>

                <button type="submit" className="btn btn-primary auth-btn" disabled={profileLoading || !profileName.trim()}>
                  {profileLoading ? <Loader2 size={20} className="auth-spinner" /> : 'Save Changes'}
                </button>
              </form>
            )}
          </div>
        </div>,
        document.body
      )}

      {/* Salon Details Modal (Owner) */}
      {showSalonDetails && createPortal(
        <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) setShowSalonDetails(false); }}>
          <div className="modal-content animate-slide-up">
            <div className="modal-header">
              <h3 className="h3">Salon Details</h3>
              <button className="modal-close" onClick={() => setShowSalonDetails(false)}><X size={20} /></button>
            </div>

            <form className="modal-form" onSubmit={handleSaveSalonDetails} noValidate>
              {salonDetailsError && <div className="auth-error"><span>{salonDetailsError}</span></div>}
              {salonDetailsSuccess && <div style={{ padding: '0.5rem 0.75rem', borderRadius: 'var(--radius-sm)', background: 'var(--accent-secondary-light)', color: 'var(--accent-secondary)', fontSize: '0.8125rem', fontWeight: 600 }}>{salonDetailsSuccess}</div>}

              <div className="auth-field">
                <label className="auth-label">Salon Name</label>
                <input
                  type="text"
                  className="auth-input"
                  placeholder="Your salon name"
                  value={salonName}
                  onChange={e => { setSalonName(e.target.value); setSalonDetailsError(''); }}
                  disabled={salonDetailsLoading}
                  autoFocus
                  maxLength={100}
                />
              </div>

              <div className="auth-field" style={{ opacity: 0.5 }}>
                <label className="auth-label">Salon Type</label>
                <input
                  type="text"
                  className="auth-input"
                  value={workspace?.salonType || 'UNISEX'}
                  disabled
                  style={{ cursor: 'not-allowed' }}
                />
                <span className="auth-hint">Contact support to change salon type</span>
              </div>

              <div className="auth-field" style={{ opacity: 0.5 }}>
                <label className="auth-label">Subscription</label>
                <input
                  type="text"
                  className="auth-input"
                  value="Free Trial"
                  disabled
                  style={{ cursor: 'not-allowed' }}
                />
                <span className="auth-hint">Billing & plan management coming soon</span>
              </div>

              <button type="submit" className="btn btn-primary auth-btn" disabled={salonDetailsLoading || !salonName.trim()}>
                {salonDetailsLoading ? <Loader2 size={20} className="auth-spinner" /> : 'Save Changes'}
              </button>
            </form>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
