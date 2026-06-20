import { useEffect, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  X, Phone, Mail, IndianRupee, Users, Scissors,
  TrendingUp, Copy, Check, Loader2, Hash, Calendar,
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import './staff-profile.css';

interface StaffMember {
  id: string;
  user_id: string;
  role: string;
  full_name: string;
  phone_number: string | null;
  email: string | null;
}

interface PeriodData {
  revenue: number;
  customers: number;
  services: number;
  avgPerCustomer: number;
  bars: { label: string; revenue: number; isNow: boolean }[];
}

interface ServedService {
  item_name: string;
  unit_price: number;
  quantity: number;
  created_at: string;
}

type Filter = 'today' | 'week' | 'month' | 'custom';

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const DAYS   = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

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
  orgId: string;
  onClose: () => void;
}

export default function StaffProfilePanel({ member, onClose }: Props) {
  const now = new Date();

  const [filter, setFilter]           = useState<Filter>('week');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd]     = useState('');
  const [showCustom, setShowCustom]   = useState(false);

  const [periodData, setPeriodData]   = useState<PeriodData | null>(null);
  const [servedServices, setServedServices] = useState<ServedService[]>([]);
  const [displayLimit, setDisplayLimit] = useState(5);
  const [loading, setLoading]         = useState(true);
  const [copied, setCopied]           = useState(false);

  // ── Build bar labels for each filter ──────────────────────────────
  function buildBars(
    filter: Filter,
    lineItems: { created_at: string; unit_price: number; quantity: number }[],
    rangeStart: Date,
  ) {
    if (filter === 'today') {
      // 24 hourly buckets
      const buckets: number[] = new Array(24).fill(0);
      lineItems.forEach(l => {
        const h = new Date(l.created_at).getHours();
        buckets[h] += Number(l.unit_price) * Number(l.quantity);
      });
      const nowH = now.getHours();
      return buckets.map((rev, h) => ({
        label: h % 4 === 0 ? `${h}h` : '',
        revenue: rev,
        isNow: h === nowH,
      }));
    }

    if (filter === 'week') {
      // 7 day buckets Mon–Sun
      const buckets: number[] = new Array(7).fill(0);
      lineItems.forEach(l => {
        const d = new Date(l.created_at);
        const diff = Math.floor((d.getTime() - rangeStart.getTime()) / 86400000);
        if (diff >= 0 && diff < 7) buckets[diff] += Number(l.unit_price) * Number(l.quantity);
      });
      const todayDiff = Math.floor((now.getTime() - rangeStart.getTime()) / 86400000);
      return buckets.map((rev, i) => ({
        label: DAYS[(rangeStart.getDay() + i) % 7],
        revenue: rev,
        isNow: i === todayDiff,
      }));
    }

    if (filter === 'month') {
      const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      const buckets: number[] = new Array(daysInMonth).fill(0);
      lineItems.forEach(l => {
        const d = new Date(l.created_at).getDate() - 1;
        if (d >= 0 && d < daysInMonth) buckets[d] += Number(l.unit_price) * Number(l.quantity);
      });
      const todayD = now.getDate() - 1;
      return buckets.map((rev, i) => ({
        label: (i + 1) % 5 === 0 || i === 0 ? `${i + 1}` : '',
        revenue: rev,
        isNow: i === todayD,
      }));
    }

    // custom — daily buckets
    const s = customStart ? new Date(`${customStart}T00:00:00`) : rangeStart;
    const e = customEnd   ? new Date(`${customEnd}T23:59:59`)   : now;
    const totalDays = Math.max(1, Math.ceil((e.getTime() - s.getTime()) / 86400000));
    const buckets: number[] = new Array(Math.min(totalDays, 62)).fill(0);
    lineItems.forEach(l => {
      const diff = Math.floor((new Date(l.created_at).getTime() - s.getTime()) / 86400000);
      if (diff >= 0 && diff < buckets.length) buckets[diff] += Number(l.unit_price) * Number(l.quantity);
    });
    return buckets.map((rev, i) => ({
      label: (i + 1) % 7 === 0 || i === 0 ? `${i + 1}` : '',
      revenue: rev,
      isNow: false,
    }));
  }

  const fetchServices = useCallback(async () => {
    const { data: lineItems } = await supabase
      .from('invoice_line_items')
      .select('item_name, unit_price, quantity, created_at')
      .eq('staff_user_id', member.user_id)
      .order('created_at', { ascending: false });
    if (!lineItems) return;
    setServedServices(lineItems);
  }, [member.user_id]);

  const fetchData = useCallback(async () => {
    setLoading(true);
    setPeriodData(null);

    const [startISO, endISO] = getDateRange(filter, customStart, customEnd);
    const rangeStart = new Date(startISO);

    // Line items for this staff in range
    const { data: lineItems } = await supabase
      .from('invoice_line_items')
      .select('item_name, unit_price, quantity, invoice_id, created_at')
      .eq('staff_user_id', member.user_id)
      .gte('created_at', startISO)
      .lte('created_at', endISO)
      .order('created_at', { ascending: false });

    if (!lineItems || lineItems.length === 0) {
      const bars = buildBars(filter, [], rangeStart);
      setPeriodData({ revenue: 0, customers: 0, services: 0, avgPerCustomer: 0, bars });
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
    const bars = buildBars(filter, lineItems, rangeStart);

    setPeriodData({ revenue, customers: uniqueCustomers, services: svcCount, avgPerCustomer, bars });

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

  const shortId = member.user_id.slice(0, 8).toUpperCase();
  function copyId() {
    navigator.clipboard.writeText(member.user_id);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  const maxBar = Math.max(...(periodData?.bars.map(b => b.revenue) ?? [1]), 1);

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
              <div className="sp-hero-name">{member.full_name}</div>
              <span className="sp-hero-role">{member.role}</span>
              <div className="sp-hero-contact">
                {member.phone_number && <span><Phone size={11} /> +91 {member.phone_number}</span>}
                {member.email        && <span><Mail size={11} /> {member.email}</span>}
              </div>
              <button className="sp-info-pill" onClick={copyId} title="Copy full ID">
                <Hash size={9} />{shortId}{copied ? <Check size={9} /> : <Copy size={9} />}
              </button>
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
                    max={new Date().toISOString().split('T')[0]}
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

              {/* ── Bar chart ── */}
              {(periodData?.bars?.length ?? 0) > 0 && (
                <div className="sp-chart-section" style={{ marginTop: '1.25rem' }}>
                  <p className="sp-section-label">
                    {filter === 'today'  && 'Hourly Revenue'}
                    {filter === 'week'   && 'Daily Revenue (Mon – Sun)'}
                    {filter === 'month'  && `Daily Revenue — ${MONTHS[now.getMonth()]}`}
                    {filter === 'custom' && 'Daily Revenue'}
                  </p>
                  <div className="sp-chart-container">
                    <div className="sp-chart-bars">
                      {periodData!.bars.map((bar, i) => {
                        const heightPct = bar.revenue > 0 ? Math.max((bar.revenue / maxBar) * 64, 4) : 3;
                        return (
                          <div key={i} className="sp-chart-bar-col">
                            <div
                              className={`sp-bar${bar.isNow ? ' today' : ''}`}
                              style={{ height: `${heightPct}px` }}
                              title={`${bar.label || i + 1}: ₹${bar.revenue.toFixed(0)}`}
                            />
                            <span className={`sp-bar-day${bar.isNow ? ' today' : ''}`}>
                              {bar.label}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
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
