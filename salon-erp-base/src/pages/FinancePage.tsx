import { useState, useEffect, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { Banknote, Smartphone, CreditCard, Wallet, Calendar, X, Filter, FilePen, AlertTriangle, RotateCcw, History } from 'lucide-react';
import InvoiceEditModal from '../components/InvoiceEditModal';
import InvoiceHistoryModal from '../components/InvoiceHistoryModal';
import { fetchInvoiceDetail } from '../services/invoiceEditService';
import './finance.css';

type PaymentMethod = 'CASH' | 'UPI' | 'CARD' | 'WALLET';
type InvoiceStatus = 'COMPLETED' | 'CANCELLED' | 'REFUNDED';

interface InvoicePayment {
  id: string;
  payment_method: PaymentMethod;
  amount: number;
}

interface InvoiceLineItem {
  id: string;
  catalog_item_id: string | null;
  item_name: string;
  staff_user_id: string;
  unit_price: number;
  quantity: number;
  line_discount_amount: number;
  commission_earned: number;
  users: { full_name: string } | null;
}

interface Invoice {
  id: string;
  org_id: string;
  branch_id: string;
  total_amount: number;
  subtotal_amount: number;
  discount_amount: number;
  tax_amount: number;
  status: InvoiceStatus;
  is_edited: boolean;
  last_edited_at: string | null;
  created_at: string;
  customers: { full_name: string; phone_number: string } | null;
  invoice_line_items: InvoiceLineItem[];
  invoice_payments: InvoicePayment[];
}

const PAYMENT_ICONS = {
  CASH: <Banknote size={12} />,
  UPI: <Smartphone size={12} />,
  CARD: <CreditCard size={12} />,
  WALLET: <Wallet size={12} />
};

export default function FinancePage() {
  const { workspace } = useAuth();
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [loading, setLoading] = useState(true);
  
  // Filters
  const [dateFilter, setDateFilter] = useState<'today' | 'yesterday' | 'week' | 'month' | 'custom'>('week');
  const [customDateRange, setCustomDateRange] = useState<{from: string, to: string}>({ from: '', to: '' });
  const [showCustomDateModal, setShowCustomDateModal] = useState(false);
  const [statusFilter, setStatusFilter] = useState<InvoiceStatus | 'ALL'>('ALL');
  const [showStatusDropdown, setShowStatusDropdown] = useState(false);
  const [displayedCount, setDisplayedCount] = useState(7);
  const [dateRangeError, setDateRangeError] = useState('');
  
  // Bottom Sheet
  const [selectedInvoice, setSelectedInvoice] = useState<Invoice | null>(null);

  // Edit / Status-change Modal
  const [editInvoice, setEditInvoice] = useState<Invoice | null>(null);
  const [editModalMode, setEditModalMode] = useState<'EDIT' | 'VOID' | 'REFUND'>('EDIT');

  // History Modal
  const [historyInvoice, setHistoryInvoice] = useState<Invoice | null>(null);

  useEffect(() => {
    setDisplayedCount(7);
    fetchInvoices();
  }, [workspace?.orgId, workspace?.branchId, dateFilter, statusFilter, customDateRange.from, customDateRange.to]);

  async function fetchInvoices() {
    if (!workspace?.orgId) return;
    setLoading(true);

    const now = new Date();
    let startDate = new Date();
    let endDate = new Date();

    if (dateFilter === 'today') {
      startDate.setHours(0, 0, 0, 0);
    } else if (dateFilter === 'yesterday') {
      startDate.setDate(now.getDate() - 1);
      startDate.setHours(0, 0, 0, 0);
      endDate.setDate(now.getDate() - 1);
      endDate.setHours(23, 59, 59, 999);
    } else if (dateFilter === 'week') {
      startDate.setDate(now.getDate() - now.getDay()); // Start of week (Sunday)
      startDate.setHours(0, 0, 0, 0);
    } else if (dateFilter === 'month') {
      startDate.setDate(1); // First day of current month
      startDate.setHours(0, 0, 0, 0);
    } else if (dateFilter === 'custom' && customDateRange.from && customDateRange.to) {
      startDate = new Date(customDateRange.from);
      startDate.setHours(0, 0, 0, 0);
      endDate = new Date(customDateRange.to);
      endDate.setHours(23, 59, 59, 999);
    }

    let query = supabase
      .from('invoices')
      .select(`
        id, org_id, branch_id, total_amount, subtotal_amount, discount_amount, tax_amount, status, is_edited, last_edited_at, created_at,
        customers ( full_name, phone_number ),
        invoice_line_items ( id, catalog_item_id, item_name, staff_user_id, unit_price, quantity, line_discount_amount, commission_earned, users ( full_name ) ),
        invoice_payments ( id, payment_method, amount )
      `)
      .gte('created_at', startDate.toISOString())
      .lte('created_at', endDate.toISOString())
      .order('created_at', { ascending: false });

    if (statusFilter !== 'ALL') {
      query = query.eq('status', statusFilter);
    }

    const { data, error } = await query;
    if (error) {
      console.error('Error fetching invoices:', error);
    } else {
      setInvoices(data as unknown as Invoice[]);
    }
    setLoading(false);
  }

  // Calculate Snapshot Totals
  const snapshot = useMemo(() => {
    let total = 0;
    let cash = 0;
    let upi = 0;
    let cardWallet = 0;

    invoices.forEach(inv => {
      if (inv.status === 'CANCELLED' || inv.status === 'REFUNDED') return;
      total += Number(inv.total_amount);
      inv.invoice_payments.forEach(pay => {
        const amt = Number(pay.amount);
        if (pay.payment_method === 'CASH') cash += amt;
        else if (pay.payment_method === 'UPI') upi += amt;
        else cardWallet += amt;
      });
    });

    const methods = [
      { id: 'cash', label: 'Cash', value: cash, color: '#d97706' },
      { id: 'upi', label: 'UPI', value: upi, color: '#16a34a' },
      { id: 'cardWallet', label: 'Card / Wallet', value: cardWallet, color: '#2563eb' }
    ].sort((a, b) => b.value - a.value);

    return { total, methods };
  }, [invoices]);

  const openModal = useCallback(async (invoice: Invoice, mode: 'EDIT' | 'VOID' | 'REFUND') => {
    try {
      const full = await fetchInvoiceDetail(invoice.id);
      setEditModalMode(mode);
      setEditInvoice(full as unknown as Invoice);
    } catch {
      setEditModalMode(mode);
      setEditInvoice(invoice);
    }
    setSelectedInvoice(null);
  }, []);

  return (
    <div className="finance-page animate-slide-up">
      {/* A. The "Galla" (Cash Register) Snapshot */}
      <div className="finance-snapshot">
        {loading ? (
          <>
            <div className="glass-panel snapshot-card total" style={{ pointerEvents: 'none' }}>
              <div className="skeleton-pulse skeleton-text short" style={{ height: '0.75rem', marginBottom: '0.5rem' }} />
              <div className="skeleton-pulse skeleton-text medium" style={{ height: '1.25rem' }} />
            </div>
            {[1, 2, 3].map((n) => (
              <div key={n} className="glass-panel snapshot-card" style={{ pointerEvents: 'none' }}>
                <div className="skeleton-pulse skeleton-text short" style={{ height: '0.75rem', marginBottom: '0.5rem' }} />
                <div className="skeleton-pulse skeleton-text medium" style={{ height: '1.25rem' }} />
              </div>
            ))}
          </>
        ) : (
          <>
            <div className="glass-panel snapshot-card total">
              <span className="snapshot-label">Total Collected</span>
              <span className="snapshot-value">₹{snapshot.total.toLocaleString('en-IN')}</span>
            </div>
            {snapshot.methods.map(m => (
              <div key={m.id} className="glass-panel snapshot-card">
                <span className="snapshot-label" style={{ color: m.color }}>{m.label}</span>
                <span className="snapshot-value">₹{m.value.toLocaleString('en-IN')}</span>
              </div>
            ))}
          </>
        )}
      </div>

      {/* B. The Smart Filter Bar */}
      <div className="finance-filters-container" style={{ position: 'sticky', top: 0, zIndex: 10, background: 'var(--bg-primary)', display: 'flex', gap: '0.5rem', alignItems: 'center', margin: '0 -1.25rem 0 -1.25rem', padding: '0 1.25rem', borderBottom: '1px solid var(--border-color)' }}>
        
        <div className="finance-filters" style={{ flex: 1, display: 'flex', gap: '0.5rem', overflowX: 'auto', padding: '0.75rem 0', scrollbarWidth: 'none', WebkitOverflowScrolling: 'touch', margin: 0, border: 'none', paddingLeft: 0, paddingRight: 0 }}>
          <button 
            className={`filter-chip ${dateFilter === 'today' ? 'active' : ''}`}
            onClick={() => setDateFilter('today')}
          >
            Today
          </button>
          <button 
            className={`filter-chip ${dateFilter === 'yesterday' ? 'active' : ''}`}
            onClick={() => setDateFilter('yesterday')}
          >
            Yesterday
          </button>
          <button 
            className={`filter-chip ${dateFilter === 'week' ? 'active' : ''}`}
            onClick={() => setDateFilter('week')}
          >
            This Week
          </button>
          <button 
            className={`filter-chip ${dateFilter === 'month' ? 'active' : ''}`}
            onClick={() => setDateFilter('month')}
          >
            This Month
          </button>
          
          <div style={{ position: 'relative', display: 'flex', flexShrink: 0 }}>
            <button 
              className={`filter-chip ${dateFilter === 'custom' ? 'active' : ''}`}
              onClick={() => setShowCustomDateModal(true)}
            >
              <Calendar size={14} /> 
              {dateFilter === 'custom' && customDateRange.from && customDateRange.to 
                ? `${new Date(customDateRange.from).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} - ${new Date(customDateRange.to).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`
                : 'Custom'
              }
            </button>
          </div>
        </div>
        
        <div style={{ position: 'relative', display: 'flex', alignItems: 'center', padding: '0.75rem 0' }}>
          <button 
            className={`filter-icon-btn ${statusFilter !== 'ALL' ? 'active' : ''}`}
            onClick={() => setShowStatusDropdown(!showStatusDropdown)}
            style={{ borderRadius: '2rem', padding: '0.5rem 1rem' }}
          >
            <Filter size={16} />
            {statusFilter !== 'ALL' ? <span>{statusFilter}</span> : <span>Filter</span>}
          </button>
          
          {showStatusDropdown && (
            <div className="status-dropdown glass-panel animate-fade-in" style={{ position: 'absolute', top: 'calc(100% + 0.5rem)', right: 0, borderRadius: '1rem', overflow: 'hidden', border: '1px solid var(--border-color)', background: 'var(--bg-primary)', zIndex: 999, minWidth: '160px', boxShadow: '0 10px 40px rgba(0,0,0,0.2)' }}>
              <div className={`status-option ${statusFilter === 'ALL' ? 'active' : ''}`} onClick={() => { setStatusFilter('ALL'); setShowStatusDropdown(false); }}>All Statuses</div>
              <div className={`status-option ${statusFilter === 'COMPLETED' ? 'active' : ''}`} onClick={() => { setStatusFilter('COMPLETED'); setShowStatusDropdown(false); }}>Completed</div>
              <div className={`status-option ${statusFilter === 'CANCELLED' ? 'active' : ''}`} onClick={() => { setStatusFilter('CANCELLED'); setShowStatusDropdown(false); }}>Cancelled</div>
              <div className={`status-option ${statusFilter === 'REFUNDED' ? 'active' : ''}`} onClick={() => { setStatusFilter('REFUNDED'); setShowStatusDropdown(false); }}>Refunded</div>
            </div>
          )}
        </div>
      </div>

      {/* C. The Ledger Feed */}
      <div className="ledger-feed-container">
        {loading ? (
          <>
            <div className="ledger-sheet-header">
              <span className="col-idx">#</span>
              <span className="col-customer">TRANSACTION</span>
              <span className="col-payment">METHOD</span>
              <span className="col-amount">TOTAL</span>
            </div>
            <div className="ledger-sheet-rows">
              {[1, 2, 3, 4, 5].map((n) => (
                <div
                  key={n}
                  className="ledger-item-futuristic"
                  style={{ pointerEvents: 'none' }}
                >
                  <div className="ledger-cell-idx" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <div className="skeleton-pulse" style={{ width: '8px', height: '8px', borderRadius: '50%' }} />
                    <div className="skeleton-pulse skeleton-text" style={{ width: '16px', height: '0.75rem' }} />
                  </div>
                  <div className="ledger-cell-customer" style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                    <div className="skeleton-pulse skeleton-text medium" style={{ height: '0.875rem' }} />
                    <div className="skeleton-pulse skeleton-text short" style={{ height: '0.625rem' }} />
                  </div>
                  <div className="ledger-cell-payment">
                    <div className="skeleton-pulse skeleton-button" style={{ width: '60px', height: '1.25rem', borderRadius: '4px' }} />
                  </div>
                  <div className="ledger-cell-amount">
                    <div className="skeleton-pulse skeleton-text short" style={{ height: '0.875rem' }} />
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : invoices.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '3rem 1rem', color: 'var(--text-tertiary)' }}>
            <Banknote size={48} style={{ opacity: 0.2, margin: '0 auto 1rem auto' }} />
            <p>No transactions found for this period.</p>
          </div>
        ) : (
          <>
            <div className="ledger-sheet-header">
              <span className="col-idx">#</span>
              <span className="col-customer">TRANSACTION</span>
              <span className="col-payment">METHOD</span>
              <span className="col-amount">TOTAL</span>
            </div>
            
            <div className="ledger-sheet-rows">
              {invoices.slice(0, displayedCount).map((invoice, index) => {
                const time = new Date(invoice.created_at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
                const customerName = invoice.customers?.full_name || 'Walk-in Customer';
                const isCancelled = invoice.status === 'CANCELLED';
                const isRefunded = invoice.status === 'REFUNDED';

                // Dynamic dot color based on state
                let dotColor = '#10b981'; // completed
                if (isCancelled) dotColor = '#ef4444';
                else if (isRefunded) dotColor = '#f59e0b';

                return (
                  <div
                    key={invoice.id}
                    className={`ledger-item-futuristic ${isCancelled ? 'cancelled' : ''} ${isRefunded ? 'refunded' : ''}`}
                    onClick={() => setSelectedInvoice(invoice)}
                  >
                    {/* Index cell with dynamic status dot */}
                    <div className="ledger-cell-idx">
                      <span className="status-dot" style={{ backgroundColor: dotColor }} />
                      <span className="row-num">{invoices.length - index}</span>
                    </div>

                    {/* Customer & Timestamp Info */}
                    <div className="ledger-cell-customer">
                      <span className="ledger-customer-name">{customerName}</span>
                      <span className="ledger-time-sub">
                        {time}
                        {invoice.is_edited && !isCancelled && !isRefunded && (
                          <span className="edited-indicator">Edited</span>
                        )}
                      </span>
                    </div>

                    {/* Payment methods */}
                    <div className="ledger-cell-payment">
                      {invoice.invoice_payments.map(pay => (
                        <span key={pay.id} className={`payment-tag-futuristic ${pay.payment_method.toLowerCase()}`}>
                          {PAYMENT_ICONS[pay.payment_method]} {pay.payment_method}
                        </span>
                      ))}
                    </div>

                    {/* Total Amount */}
                    <div className="ledger-cell-amount">
                      <span className="amount-val">₹{Number(invoice.total_amount).toLocaleString('en-IN')}</span>
                      {isCancelled && <span className="status-label void">Voided</span>}
                      {isRefunded && <span className="status-label refund">Refunded</span>}
                    </div>
                  </div>
                );
              })}
            </div>
            
            {invoices.length > displayedCount && (
              <button 
                onClick={() => setDisplayedCount(invoices.length)}
                style={{ width: 'calc(100% - 2.5rem)', padding: '1rem', background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: '0.75rem', color: 'var(--text-primary)', fontWeight: 600, margin: '1.25rem' }}
              >
                View More ({invoices.length - displayedCount} remaining)
              </button>
            )}
          </>
        )}
      </div>

      {/* D. Bottom Sheet Invoice Details */}
      {selectedInvoice && createPortal(
        <div className="bottom-sheet-overlay" style={{ zIndex: 9999, background: 'rgba(0,0,0,0.4)', backdropFilter: 'blur(8px)' }} onClick={() => setSelectedInvoice(null)}>
          <div className="bottom-sheet-content" style={{ borderTopLeftRadius: '1.5rem', borderTopRightRadius: '1.5rem', paddingBottom: 'max(2rem, env(safe-area-inset-bottom))', maxHeight: '85dvh', overscrollBehaviorY: 'contain' }} onClick={e => e.stopPropagation()}>
            
            <div className="sheet-handle" style={{ width: '48px', height: '5px' }} />
            
            <div className="sheet-header" style={{ marginBottom: '1.5rem', alignItems: 'flex-start' }}>
              <div style={{ flex: 1, paddingRight: '1rem' }}>
                <h3 className="sheet-customer-name" style={{ fontSize: '1.375rem', fontWeight: 800, letterSpacing: '-0.02em', lineHeight: 1.2 }}>{selectedInvoice.customers?.full_name || 'Walk-in Customer'}</h3>
                
                <div className="sheet-meta" style={{ display: 'flex', flexDirection: 'column', gap: '0.375rem', marginTop: '0.75rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', color: 'var(--text-secondary)', fontSize: '0.8125rem', fontWeight: 500 }}>
                    <Calendar size={14} style={{ opacity: 0.7 }} /> 
                    <span>{new Date(selectedInvoice.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })} at {new Date(selectedInvoice.created_at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}</span>
                  </div>
                  <div style={{ fontSize: '0.6875rem', color: 'var(--text-tertiary)', fontFamily: 'monospace', letterSpacing: '0.05em', fontWeight: 600 }}>
                    ID: {selectedInvoice.id.split('-')[0].toUpperCase()}
                  </div>
                  {selectedInvoice.is_edited && selectedInvoice.last_edited_at && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.75rem', color: '#8b5cf6', fontWeight: 600, fontFamily: 'inherit' }}>
                      <FilePen size={11} />
                      Last edited {new Date(selectedInvoice.last_edited_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} at {new Date(selectedInvoice.last_edited_at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}
                    </div>
                  )}
                  {selectedInvoice.is_edited && (
                    <button
                      onClick={e => { e.stopPropagation(); setHistoryInvoice(selectedInvoice); }}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.75rem', color: 'var(--text-tertiary)', fontWeight: 600, background: 'none', border: 'none', padding: '0.125rem 0', cursor: 'pointer', fontFamily: 'inherit', marginTop: '0.125rem' }}
                    >
                      <History size={12} /> See edit history
                    </button>
                  )}
                </div>
              </div>
              
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.75rem' }}>
                <button
                  onClick={() => setSelectedInvoice(null)}
                  style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: '50%', padding: '0.5rem', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: 'var(--text-secondary)' }}
                >
                  <X size={18} />
                </button>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.375rem' }}>
                  <span className={`sheet-status-badge ${selectedInvoice.status.toLowerCase()}`}>
                    {selectedInvoice.status}
                  </span>
                  {selectedInvoice.is_edited && (
                    <span className="sheet-status-badge sheet-badge-edited">
                      <FilePen size={10} style={{ marginRight: '0.25rem' }} />
                      Edited
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="sheet-section">
              <h4 className="sheet-section-title" style={{ fontSize: '0.8125rem', fontWeight: 700, letterSpacing: '0.05em' }}>Services Rendered</h4>
              {selectedInvoice.invoice_line_items.map(item => (
                <div key={item.id} className="sheet-line-item" style={{ background: 'var(--bg-secondary)', borderRadius: '0.75rem', padding: '0.875rem', marginBottom: '0.5rem', border: '1px solid var(--border-color)' }}>
                  <div>
                    <div className="sheet-item-name" style={{ fontSize: '0.9375rem', fontWeight: 700 }}>{item.item_name} {item.quantity > 1 ? `x${item.quantity}` : ''}</div>
                    <div className="sheet-item-staff" style={{ fontWeight: 500 }}>Done by: {item.users?.full_name || 'Unassigned'}</div>
                  </div>
                  <div className="sheet-item-price" style={{ fontSize: '1rem', fontWeight: 800 }}>₹{(Number(item.unit_price) * item.quantity).toLocaleString('en-IN')}</div>
                </div>
              ))}
            </div>

            <div className="sheet-section">
              <h4 className="sheet-section-title" style={{ fontSize: '0.8125rem', fontWeight: 700, letterSpacing: '0.05em' }}>Payment Summary</h4>
              <div className="sheet-summary-row">
                <span style={{ fontWeight: 500 }}>Subtotal</span>
                <span style={{ fontWeight: 600 }}>₹{Number(selectedInvoice.subtotal_amount).toLocaleString('en-IN')}</span>
              </div>
              {Number(selectedInvoice.discount_amount) > 0 && (
                <div className="sheet-summary-row" style={{ color: '#16a34a' }}>
                  <span style={{ fontWeight: 500 }}>Discount</span>
                  <span style={{ fontWeight: 600 }}>-₹{Number(selectedInvoice.discount_amount).toLocaleString('en-IN')}</span>
                </div>
              )}
              {Number(selectedInvoice.tax_amount) > 0 && (
                <div className="sheet-summary-row">
                  <span style={{ fontWeight: 500 }}>Tax</span>
                  <span style={{ fontWeight: 600 }}>₹{Number(selectedInvoice.tax_amount).toLocaleString('en-IN')}</span>
                </div>
              )}
              <div className="sheet-summary-row total" style={{ fontSize: '1.25rem', fontWeight: 800, marginTop: '0.75rem', paddingTop: '1rem' }}>
                <span>Total Amount</span>
                <span>₹{Number(selectedInvoice.total_amount).toLocaleString('en-IN')}</span>
              </div>

              <div className="sheet-payment-breakdown" style={{ borderRadius: '1rem', border: '1px solid var(--border-color)', background: 'var(--bg-secondary)' }}>
                {selectedInvoice.invoice_payments.map(pay => (
                  <div key={pay.id} className="sheet-payment-row">
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.375rem' }}>
                      <span className={`payment-tag ${pay.payment_method.toLowerCase()}`} style={{ margin: 0, padding: '0.25rem 0.5rem', borderRadius: '0.5rem' }}>
                        {PAYMENT_ICONS[pay.payment_method]} {pay.payment_method}
                      </span>
                    </span>
                    <span style={{ fontWeight: 700 }}>₹{Number(pay.amount).toLocaleString('en-IN')}</span>
                  </div>
                ))}
              </div>
            </div>

            {/* History button — always visible when there is edit history */}
            {selectedInvoice.is_edited && (
              <button
                className="btn btn-secondary sheet-action-btn"
                style={{ marginTop: '0.5rem', gap: '0.5rem', color: 'var(--text-secondary)' }}
                onClick={() => setHistoryInvoice(selectedInvoice)}
              >
                <History size={16} /> See Edit History
              </button>
            )}

            {/* Role-based action buttons — only on COMPLETED invoices */}
            {selectedInvoice.status === 'COMPLETED' && (() => {
              const role = workspace?.role ?? '';
              const isOwner = role === 'OWNER';
              const isManager = role === 'MANAGER';
              const isStaff = role === 'STAFF' || role === 'APPRENTICE';

              return (
                <div className="sheet-actions">
                  {/* Edit — full width, always first */}
                  <button
                    className="btn btn-secondary sheet-action-btn"
                    onClick={() => openModal(selectedInvoice, 'EDIT')}
                  >
                    <FilePen size={17} />
                    {(isOwner || isManager) ? 'Edit Invoice' : 'Request Edit'}
                  </button>

                  {/* Void + Refund — side by side on one row */}
                  <div className="sheet-action-row">
                    <button
                      className="btn sheet-action-btn sheet-action-void"
                      onClick={() => openModal(selectedInvoice, 'VOID')}
                    >
                      <AlertTriangle size={16} />
                      {isOwner ? 'Void' : 'Request Void'}
                    </button>
                    <button
                      className="btn sheet-action-btn sheet-action-refund"
                      onClick={() => openModal(selectedInvoice, 'REFUND')}
                    >
                      <RotateCcw size={16} />
                      {isOwner ? 'Refund' : 'Request Refund'}
                    </button>
                  </div>

                  {isStaff && (
                    <p className="sheet-action-hint">
                      All actions go to a Manager or Owner for approval.
                    </p>
                  )}
                </div>
              );
            })()}
          </div>
        </div>,
        document.body
      )}

      {/* E. Invoice Edit / Status Modal */}
      {editInvoice && (
        <InvoiceEditModal
          invoice={editInvoice}
          initialMode={editModalMode}
          onClose={() => setEditInvoice(null)}
          onSuccess={(autoApproved) => {
            setEditInvoice(null);
            if (autoApproved) {
              fetchInvoices();
            }
          }}
        />
      )}

      {/* G. Invoice History Modal */}
      {historyInvoice && (
        <InvoiceHistoryModal
          invoiceId={historyInvoice.id}
          invoiceCustomerName={historyInvoice.customers?.full_name || 'Walk-in Customer'}
          onClose={() => setHistoryInvoice(null)}
        />
      )}

      {/* F. Custom Date Range Bottom Sheet */}
      {showCustomDateModal && createPortal(
        <div className="bottom-sheet-overlay" style={{ zIndex: 9999, background: 'rgba(0,0,0,0.4)', backdropFilter: 'blur(8px)' }} onClick={() => { setShowCustomDateModal(false); setDateRangeError(''); }}>
          <div className="bottom-sheet-content" style={{ borderTopLeftRadius: '1.5rem', borderTopRightRadius: '1.5rem', paddingBottom: 'max(2rem, env(safe-area-inset-bottom))' }} onClick={e => e.stopPropagation()}>
            
            <div className="sheet-handle" style={{ width: '48px', height: '5px' }} />
            
            <div className="sheet-header" style={{ marginBottom: '1.5rem', alignItems: 'center' }}>
              <div style={{ flex: 1, paddingRight: '1rem' }}>
                <h3 className="sheet-customer-name" style={{ fontSize: '1.25rem', fontWeight: 800, letterSpacing: '-0.02em' }}>Custom Date Range</h3>
                <div className="sheet-meta" style={{ marginTop: '0.25rem' }}>Select a start and end date.</div>
              </div>
              <button
                onClick={() => { setShowCustomDateModal(false); setDateRangeError(''); }}
                style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: '50%', padding: '0.5rem', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: 'var(--text-secondary)' }}
              >
                <X size={18} />
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', marginBottom: '2rem' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.375rem' }}>
                <label style={{ fontSize: '0.8125rem', fontWeight: 600, color: 'var(--text-secondary)' }}>From Date</label>
                <input 
                  type="date" 
                  value={customDateRange.from}
                  onChange={e => { setCustomDateRange(prev => ({ ...prev, from: e.target.value })); setDateRangeError(''); }}
                  style={{ width: '100%', padding: '0.875rem 1rem', borderRadius: '0.75rem', border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', color: 'var(--text-primary)', fontSize: '1rem', outline: 'none', fontFamily: 'inherit' }}
                />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.375rem' }}>
                <label style={{ fontSize: '0.8125rem', fontWeight: 600, color: 'var(--text-secondary)' }}>To Date</label>
                <input 
                  type="date" 
                  value={customDateRange.to}
                  onChange={e => { setCustomDateRange(prev => ({ ...prev, to: e.target.value })); setDateRangeError(''); }}
                  style={{ width: '100%', padding: '0.875rem 1rem', borderRadius: '0.75rem', border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', color: 'var(--text-primary)', fontSize: '1rem', outline: 'none', fontFamily: 'inherit' }}
                />
              </div>
            </div>

            {dateRangeError && (
              <p style={{ fontSize: '0.8125rem', color: '#ef4444', fontWeight: 600, marginBottom: '0.75rem', textAlign: 'center' }}>
                {dateRangeError}
              </p>
            )}
            <button
              className="btn btn-primary"
              style={{ width: '100%', borderRadius: '0.75rem', padding: '1rem', fontWeight: 700, fontSize: '0.9375rem' }}
              onClick={() => {
                if (!customDateRange.from || !customDateRange.to) {
                  setDateRangeError('Please select both a start and end date.');
                  return;
                }
                if (new Date(customDateRange.from) > new Date(customDateRange.to)) {
                  setDateRangeError('Start date must be before end date.');
                  return;
                }
                setDateRangeError('');
                setDateFilter('custom');
                setShowCustomDateModal(false);
              }}
            >
              Apply Filter
            </button>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
