/**
 * What a team member DID. Performance only.
 *
 * The administrative controls that used to live here — deactivate/activate, and the copyable
 * user ID — moved to StaffAccessPage (`/staff/:membershipId/access`). "Deactivate" in
 * particular sat in the hero of a panel you open to glance at a stylist's revenue, guarded by
 * two `window.confirm()` boxes, which on a shared salon tablet are the prompts people learn to
 * dismiss unread. Locking a working employee out of the till mid-shift should not be one
 * mis-tap from a chart. See that file's header for the rest of the reasoning.
 */
import { useEffect, useState, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { createPortal } from 'react-dom';
import {
  X, Phone, Mail, IndianRupee, Users, Scissors,
  TrendingUp, Loader2, Calendar, ShieldCheck,
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { todayString } from '../lib/dates';
import './staff-profile.css';

interface StaffMember {
  id: string;
  user_id: string;
  role: string;
  full_name: string;
  phone_number: string | null;
  email: string | null;
  is_active: boolean;
}

interface PeriodData {
  revenue: number;
  customers: number;
  services: number;
  avgPerCustomer: number;
}

interface ServedService {
  item_name: string;
  unit_price: number;
  quantity: number;
  created_at: string;
}

type Filter = 'today' | 'week' | 'month' | 'custom';

function getInitials(name: string) {
  return name.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase();
}

function fmt(n: number) {
  if (n >= 100000) return `${(n / 100000).toFixed(1)}L`;
  if (n >= 1000)   return `${(n / 1000).toFixed(1)}K`;
  return n.toFixed(0);
}

/** Returns [start ISO, end ISO] for a given filter */
function getDateRange(filter: Filter, customStart: string, customEnd: string): [string, string] {
  const now = new Date();
  const toISO = (d: Date) => d.toISOString();

  if (filter === 'today') {
    const s = new Date(now); s.setHours(0, 0, 0, 0);
    const e = new Date(now); e.setHours(23, 59, 59, 999);
    return [toISO(s), toISO(e)];
  }

  if (filter === 'week') {
    // Mon–Sun week
    const day = now.getDay(); // 0 = Sun
    const diff = day === 0 ? -6 : 1 - day; // how many days back to Monday
    const s = new Date(now); s.setDate(now.getDate() + diff); s.setHours(0, 0, 0, 0);
    const e = new Date(s); e.setDate(s.getDate() + 6); e.setHours(23, 59, 59, 999);
    return [toISO(s), toISO(e)];
  }

  if (filter === 'month') {
    const s = new Date(now.getFullYear(), now.getMonth(), 1);
    const e = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
    return [toISO(s), toISO(e)];
  }

  // custom
  const s = customStart ? new Date(`${customStart}T00:00:00`) : new Date(now.getFullYear(), now.getMonth(), 1);
  const e = customEnd   ? new Date(`${customEnd}T23:59:59`)   : now;
  return [toISO(s), toISO(e)];
}

interface Props {
  member: StaffMember;
  onClose: () => void;
}

export default function StaffProfilePanel({ member, onClose }: Props) {
  const { workspace } = useAuth();
  const navigate = useNavigate();
  // Only an OWNER can reach the access screen: `set_membership_access` is gated on
  // `is_current_org_owner()`, so offering it to a manager would be a dead end.
  const isOwner = workspace?.role === 'OWNER';

  const [filter, setFilter]           = useState<Filter>('week');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd]     = useState('');
  const [showCustom, setShowCustom]   = useState(false);

  const [periodData, setPeriodData]   = useState<PeriodData | null>(null);
  const [servedServices, setServedServices] = useState<ServedService[]>([]);
  const [displayLimit, setDisplayLimit] = useState(5);
  const [loading, setLoading]         = useState(true);

  const serviceSummary = useMemo(() => {
    const counts: Record<string, number> = {};
    servedServices.forEach(svc => {
      counts[svc.item_name] = (counts[svc.item_name] || 0) + Number(svc.quantity);
    });
    return Object.entries(counts).sort((a, b) => b[1] - a[1]);
  }, [servedServices]);

  const fetchServices = useCallback(async () => {
    const { data: lineItems } = await supabase
      .from('invoice_line_items')
      .select('item_name, unit_price, quantity, created_at, invoices!inner(status)')
      .eq('staff_user_id', member.user_id)
      .not('invoices.status', 'in', '(CANCELLED,REFUNDED)')
      .order('created_at', { ascending: false });
    if (!lineItems) return;
    setServedServices(lineItems);
  }, [member.user_id]);

  const fetchData = useCallback(async () => {
    setLoading(true);
    setPeriodData(null);

    const [startISO, endISO] = getDateRange(filter, customStart, customEnd);

    // Line items for this staff in range (exclude voided/refunded invoices)
    const { data: lineItems } = await supabase
      .from('invoice_line_items')
      .select('item_name, unit_price, quantity, invoice_id, created_at, invoices!inner(status)')
      .eq('staff_user_id', member.user_id)
      .not('invoices.status', 'in', '(CANCELLED,REFUNDED)')
      .gte('created_at', startISO)
      .lte('created_at', endISO)
      .order('created_at', { ascending: false });

    if (!lineItems || lineItems.length === 0) {
      setPeriodData({ revenue: 0, customers: 0, services: 0, avgPerCustomer: 0 });
      // Still fetch all-time services
      await fetchServices();
      setLoading(false);
      return;
    }

    const invoiceIds = [...new Set(lineItems.map(l => l.invoice_id))];
    const { data: invoices } = await supabase
      .from('invoices')
      .select('id, customer_id')
      .in('id', invoiceIds);

    const revenue       = lineItems.reduce((s, l) => s + Number(l.unit_price) * Number(l.quantity), 0);
    const svcCount      = lineItems.reduce((s, l) => s + Number(l.quantity), 0);
    const uniqueCustomers = new Set((invoices ?? []).map(inv => inv.customer_id ?? inv.id)).size;
    const avgPerCustomer  = uniqueCustomers > 0 ? revenue / uniqueCustomers : 0;

    setPeriodData({ revenue, customers: uniqueCustomers, services: svcCount, avgPerCustomer });

    // Services scoped to same period: no grouping, just sort by date
    const sortedItems = [...lineItems].sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );
    setServedServices(sortedItems);

    setLoading(false);
  }, [member.user_id, filter, customStart, customEnd, fetchServices]);

  useEffect(() => { fetchData(); }, [fetchData]);

  // When filter changes away from custom, hide picker
  useEffect(() => {
    if (filter !== 'custom') setShowCustom(false);
  }, [filter]);

  // Reset display limit when filter or staff member changes
  useEffect(() => {
    setDisplayLimit(5);
  }, [filter, member.user_id]);

  function handleCustomApply() {
    if (customStart && customEnd) fetchData();
  }

  const FILTER_LABELS: Record<Filter, string> = {
    today: 'Today',
    week:  'This Week',
    month: 'This Month',
    custom: 'Custom',
  };

  function filterLabel() {
    if (filter === 'custom' && customStart && customEnd)
      return `${customStart} → ${customEnd}`;
    return FILTER_LABELS[filter];
  }

  return createPortal(
    <div className="sp-overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="sp-panel">
        <div className="sp-drag-handle" />

        <div className="sp-body">

          {/* ── Hero ── */}
          <div className="sp-hero">
            <div className="sp-avatar">{getInitials(member.full_name)}</div>
            <div className="sp-hero-info">
              <div className="sp-hero-name" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                {member.full_name}
                {!member.is_active && (
                  <span style={{ fontSize: '0.625rem', padding: '0.125rem 0.375rem', background: 'var(--bg-tertiary)', color: 'var(--text-secondary)', borderRadius: '4px', border: '1px solid var(--border-color)', fontWeight: 600 }}>INACTIVE</span>
                )}
              </div>
              <span className="sp-hero-role">{member.role}</span>
              <div className="sp-hero-contact">
                {member.phone_number && <span><Phone size={11} /> +91 {member.phone_number}</span>}
                {member.email        && <span><Mail size={11} /> {member.email}</span>}
              </div>
              {/* A link, not a control. Nothing on this panel changes permissions any more —
                  the destructive and privilege-granting actions are one deliberate navigation
                  away, on a screen with room to say what each of them does. */}
              {isOwner && (
                <button
                  className="sp-info-pill sp-info-pill-action"
                  onClick={() => navigate(`/staff/${member.id}/access`)}
                  title="Deactivate, and set what a front desk can see"
                >
                  <ShieldCheck size={10} />Access &amp; administration
                </button>
              )}
            </div>
            <button className="sp-close-btn" onClick={onClose}><X size={16} /></button>
          </div>

          {/* ── Filter tabs ── */}
          <div className="sp-filter-row">
            {(['today', 'week', 'month', 'custom'] as Filter[]).map(f => (
              <button
                key={f}
                className={`sp-filter-btn${filter === f ? ' active' : ''}`}
                onClick={() => {
                  setFilter(f);
                  if (f === 'custom') setShowCustom(true);
                }}
              >
                {f === 'custom' ? <Calendar size={11} /> : null}
                {FILTER_LABELS[f]}
              </button>
            ))}
          </div>

          {/* Custom date range picker */}
          {filter === 'custom' && showCustom && (
            <div className="sp-custom-range">
              <div className="sp-custom-fields">
                <div className="sp-custom-field">
                  <label className="sp-custom-label">From</label>
                  <input
                    type="date" className="sp-custom-input"
                    value={customStart}
                    max={customEnd || undefined}
                    onChange={e => setCustomStart(e.target.value)}
                  />
                </div>
                <div className="sp-custom-field">
                  <label className="sp-custom-label">To</label>
                  <input
                    type="date" className="sp-custom-input"
                    value={customEnd}
                    min={customStart || undefined}
                    max={todayString()}
                    onChange={e => setCustomEnd(e.target.value)}
                  />
                </div>
              </div>
              <button
                className="btn btn-primary btn-sm"
                style={{ width: '100%', marginTop: '0.5rem' }}
                disabled={!customStart || !customEnd}
                onClick={handleCustomApply}
              >
                Apply
              </button>
            </div>
          )}

          {/* ── Section label showing active period ── */}
          <p className="sp-section-label" style={{ marginTop: '1rem' }}>
            Performance — {filterLabel()}
          </p>

          {loading ? (
            <div className="sp-loading">
              <Loader2 size={24} className="auth-spinner" />
              <span style={{ fontSize: '0.8125rem' }}>Loading…</span>
            </div>
          ) : (
            <>
              {/* ── KPI Grid ── */}
              <div className="sp-kpi-grid">
                <div className="sp-kpi-card">
                  <div className="sp-kpi-icon sp-kpi-icon-green"><IndianRupee size={14} /></div>
                  <div className="sp-kpi-value">₹{fmt(periodData?.revenue ?? 0)}</div>
                  <div className="sp-kpi-label">Revenue</div>
                </div>
                <div className="sp-kpi-card">
                  <div className="sp-kpi-icon sp-kpi-icon-blue"><Users size={14} /></div>
                  <div className="sp-kpi-value">{periodData?.customers ?? 0}</div>
                  <div className="sp-kpi-label">Customers</div>
                </div>
                <div className="sp-kpi-card">
                  <div className="sp-kpi-icon sp-kpi-icon-purple"><Scissors size={14} /></div>
                  <div className="sp-kpi-value">{periodData?.services ?? 0}</div>
                  <div className="sp-kpi-label">Services Done</div>
                </div>
                <div className="sp-kpi-card">
                  <div className="sp-kpi-icon sp-kpi-icon-amber"><TrendingUp size={14} /></div>
                  <div className="sp-kpi-value">₹{fmt(periodData?.avgPerCustomer ?? 0)}</div>
                  <div className="sp-kpi-label">Avg / Customer</div>
                </div>
              </div>

              {/* ── Service Summary ── */}
              <div className="sp-divider" />
              <div className="sp-section-label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>Service Summary — {filterLabel()}</span>
              </div>
              
              {serviceSummary.length === 0 ? (
                <div className="sp-empty">No services in this period</div>
              ) : (
                <div className="sp-service-summary-grid">
                  {serviceSummary.map(([name, qty]) => (
                    <div key={name} className="sp-service-summary-card">
                      <div className="sp-ss-icon"><Scissors size={14} /></div>
                      <div className="sp-ss-info">
                        <div className="sp-ss-name">{name}</div>
                        <div className="sp-ss-qty">x{qty}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="sp-divider" />

              {/* ── Services Provided ── */}
              <p className="sp-section-label">Services Provided — {filterLabel()}</p>
              {servedServices.length === 0 ? (
                <div className="sp-empty">No services in this period</div>
              ) : (
                <div className="sp-history-list">
                  {servedServices.slice(0, displayLimit).map((svc, idx) => (
                    <div key={idx} className="sp-history-item">
                      <div className="sp-history-item-left">
                        <div className="sp-history-item-title">{svc.item_name}</div>
                        <div className="sp-history-item-date">
                          {new Date(svc.created_at).toLocaleDateString('en-GB', { 
                            day: 'numeric', 
                            month: 'short', 
                            year: 'numeric' 
                          })}
                        </div>
                      </div>
                      <div className="sp-history-item-right">
                        ₹{(Number(svc.unit_price) * Number(svc.quantity)).toLocaleString('en-IN')}
                        {Number(svc.quantity) > 1 && (
                          <span className="sp-history-item-qty"> ×{svc.quantity}</span>
                        )}
                      </div>
                    </div>
                  ))}
                  
                  {servedServices.length > displayLimit && (
                    <div className="sp-history-more-wrapper">
                      <button 
                        className="sp-view-more-btn"
                        onClick={() => setDisplayLimit(prev => Math.min(servedServices.length, prev + 5))}
                      >
                        Show More Services (+{servedServices.length - displayLimit} left)
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
