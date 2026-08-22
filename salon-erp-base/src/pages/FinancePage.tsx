import { useState, useEffect, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { Banknote, Smartphone, CreditCard, Wallet, Calendar, X, Filter, FilePen, AlertTriangle, RotateCcw, History, Users2 } from 'lucide-react';
import InvoiceEditModal from '../components/InvoiceEditModal';
import InvoiceHistoryModal from '../components/InvoiceHistoryModal';
import { fetchInvoiceDetail } from '../services/invoiceEditService';
import { capabilitiesFor } from '../lib/capabilities';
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
  /** Staff view only: this line is the viewer's own work. Absent on the owner/manager path. */
  is_mine?: boolean;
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
  /**
   * Staff view only (migration 036). `i_raised_it` false means the viewer performed a service
   * on someone else's ticket: they see the bill and their own lines, and nothing else on it.
   * `my_share` is the value of their own lines, computed in Postgres.
   */
  i_raised_it?: boolean;
  my_share?: number;
}

/** One row of get_my_bill_feed (migration 036). */
interface BillFeedRow {
  id: string;
  org_id: string;
  branch_id: string;
  created_at: string;
  status: InvoiceStatus;
  total_amount: number;
  subtotal_amount: number;
  discount_amount: number;
  tax_amount: number;
  is_edited: boolean;
  last_edited_at: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  i_raised_it: boolean;
  my_share: number;
  line_items: (Omit<InvoiceLineItem, 'users'> & { staff_name: string | null })[];
  payments: InvoicePayment[];
}

/**
 * get_my_bill_feed's flat row into the shape the rest of this page already renders.
 *
 * The RPC returns the staff name inline (`staff_name`) because a definer function can't lean on
 * PostgREST's `users ( full_name )` embed, so it is rewrapped here rather than forking every
 * consumer of InvoiceLineItem.
 */
function mapFeedRow(row: BillFeedRow): Invoice {
  return {
    id: row.id,
    org_id: row.org_id,
    branch_id: row.branch_id,
    total_amount: Number(row.total_amount),
    subtotal_amount: Number(row.subtotal_amount),
    discount_amount: Number(row.discount_amount),
    tax_amount: Number(row.tax_amount),
    status: row.status,
    is_edited: row.is_edited,
    last_edited_at: row.last_edited_at,
    created_at: row.created_at,
    customers: row.customer_name
      ? { full_name: row.customer_name, phone_number: row.customer_phone ?? '' }
      : null,
    invoice_line_items: (row.line_items ?? []).map(({ staff_name, ...line }) => ({
      ...line,
      users: staff_name ? { full_name: staff_name } : null,
    })),
    invoice_payments: row.payments ?? [],
    i_raised_it: row.i_raised_it,
    my_share: Number(row.my_share ?? 0),
  };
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

  /**
   * STAFF and APPRENTICE read this page through get_my_bill_feed (migration 036) instead of a
   * nested `invoices` select.
   *
   * Not a cosmetic branch. The nested query takes its entire meaning from Invoices_Select,
   * which scopes those two roles to bills they CREATED — so a stylist who did the haircut on a
   * ticket a colleague rang up saw no trace of it. The RPC returns bills they raised OR
   * performed a line on, with only their own lines on the ones they didn't raise.
   *
   * OWNER and MANAGER keep the original query untouched: their policies already give them the
   * whole branch, and the nested embed carries the customer join and the payment split that
   * the ledger's owner-facing columns need.
   */
  const isStaffView = workspace?.role === 'STAFF' || workspace?.role === 'APPRENTICE';

  /**
   * The front desk is a THIRD view, and it had to be, because it falls through both of the
   * branches above into the owner one.
   *
   * `isStaffView` names two roles literally, so a RECEPTIONIST matched neither and got the
   * owner/manager path: "Total Collected", the whole ledger, and a date-range picker back to
   * the beginning of the salon. And it is not the query that made that dangerous, it is
   * Invoices_Select — non-owners are scoped to `created_by_user_id = auth.uid()`, which is
   * the privacy control for a stylist and the opposite for a desk, because the desk raises
   * EVERY bill in the shop.
   *
   * Migration 043's horizon policies mean the rows genuinely stop at today for a DRAWER seat,
   * so this branch is not what withholds them. What it does is stop the screen offering
   * controls the server will answer with nothing, and swap the headline from a day's takings
   * to the only figure a counter actually needs: what should be in the drawer.
   */
  const caps = capabilitiesFor(workspace?.planCode, workspace?.role, {
    financeScope: workspace?.financeScope,
    customerScope: workspace?.customerScope,
  });
  const isDeskView = workspace?.role === 'RECEPTIONIST' && !caps.canSeeBranchLedger;

  // Filters. A desk seat starts on — and stays on — today: every other range is empty by
  // policy, and a picker that returns nothing reads as a broken screen rather than a rule.
  const [dateFilter, setDateFilter] = useState<'today' | 'yesterday' | 'week' | 'month' | 'custom'>(
    workspace?.role === 'RECEPTIONIST' ? 'today' : 'week'
  );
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

  /**
   * Shift reconciliation, straight from get_desk_drawer_summary() (migration 043).
   *
   * Deliberately NOT computed client-side from `invoices`. Summing rows here would produce a
   * day's takings — the number finance_scope exists to withhold — whereas the RPC answers the
   * narrower question the counter actually has: how much CASH should physically be in the
   * drawer at handover. Card and UPI settle into the owner's account and need no counting
   * here, so they are shown separately and never rolled into a headline.
   */
  const [drawer, setDrawer] = useState<{
    bill_count: number;
    cash_to_hand_over: number;
    by_method: Record<string, number>;
  } | null>(null);

  useEffect(() => {
    setDisplayedCount(7);
    fetchInvoices();
  }, [workspace?.orgId, workspace?.branchId, isStaffView, dateFilter, statusFilter, customDateRange.from, customDateRange.to]);

  useEffect(() => {
    // No synchronous setState on the non-desk path: `drawer` is only ever READ behind
    // isDeskView (see the snapshot memo), so leaving a stale value here is unobservable and
    // clearing it eagerly would just be a cascading render.
    if (!isDeskView || !workspace?.branchId) return;
    let cancelled = false;
    (async () => {
      const { data, error } = await supabase.rpc('get_desk_drawer_summary');
      if (cancelled) return;
      // An error here is almost always PGRST202 — the function does not exist yet, i.e. 043
      // is not applied. Same deploy-order tolerance the rest of this app uses: fall back to a
      // zeroed card rather than blanking Finance for a seat that can still read its own bills.
      setDrawer(error ? null : (data as typeof drawer));
    })();
    return () => { cancelled = true; };
  }, [isDeskView, workspace?.branchId, invoices]);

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

    if (isStaffView) {
      // Migration 036. The status filter goes to Postgres as a plain text arg rather than a
      // PostgREST predicate, so "All" is a NULL and not an absent clause.
      const { data, error } = await supabase.rpc('get_my_bill_feed', {
        p_from: startDate.toISOString(),
        p_to: endDate.toISOString(),
        p_status: statusFilter === 'ALL' ? null : statusFilter,
      });

      if (error) {
        console.error('Error fetching my bill feed:', error);
        setInvoices([]);
      } else {
        setInvoices(((data ?? []) as BillFeedRow[]).map(mapFeedRow));
      }
      setLoading(false);
      return;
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

  /**
   * Calculate Snapshot Totals.
   *
   * ── WHY THE STAFF TOTAL IS A DIFFERENT NUMBER, NOT THE SAME NUMBER OVER MORE ROWS ────────
   *
   * Migration 036 makes a bill a stylist merely CONTRIBUTED to visible to them. Summing
   * `total_amount` over those rows — which is what this did — would credit them with the whole
   * ticket: one ₹200 haircut on a ₹5,000 bill would read as ₹5,000 "Total Collected". That is a
   * wrong money figure with no error attached, which is worse than the omission it replaced.
   *
   * So in the staff view the headline is `my_share` (the value of their own lines, summed in
   * Postgres) and the payment split covers ONLY bills they rang up themselves — because those
   * are the ones whose cash they are actually accountable for, and the RPC returns no payment
   * rows for the others on purpose.
   */
  const snapshot = useMemo(() => {
    // The desk headline comes from Postgres, not from summing these rows — see the `drawer`
    // state above for why. Until the RPC answers, show zero rather than a client-side total
    // that would momentarily be the shop's takings.
    if (isDeskView) {
      const by = drawer?.by_method ?? {};
      return {
        total: Number(drawer?.cash_to_hand_over ?? 0),
        methods: [
          { id: 'upi', label: 'UPI', value: Number(by.UPI ?? 0), color: '#16a34a' },
          { id: 'card', label: 'Card', value: Number(by.CARD ?? 0), color: '#2563eb' },
          { id: 'wallet', label: 'Wallet', value: Number(by.WALLET ?? 0), color: '#7c3aed' },
        ].sort((a, b) => b.value - a.value),
      };
    }

    let total = 0;
    let cash = 0;
    let upi = 0;
    let cardWallet = 0;

    invoices.forEach(inv => {
      if (inv.status === 'CANCELLED' || inv.status === 'REFUNDED') return;
      total += isStaffView ? Number(inv.my_share ?? 0) : Number(inv.total_amount);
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
  }, [invoices, isStaffView, isDeskView, drawer]);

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
              {/* Two different claims, so two different words. "Total Collected" is the drawer;
                  "My services" is what this person did, on anyone's ticket. */}
              <span className="snapshot-label">
                {isDeskView ? 'Cash to hand over' : isStaffView ? 'My services' : 'Total Collected'}
              </span>
              <span className="snapshot-value">₹{snapshot.total.toLocaleString('en-IN')}</span>
              {isDeskView && (
                <span className="snapshot-label" style={{ fontWeight: 400, opacity: 0.75 }}>
                  {drawer?.bill_count ?? 0} {drawer?.bill_count === 1 ? 'bill' : 'bills'} · your shift today
                </span>
              )}
            </div>
            {snapshot.methods.map(m => (
              <div key={m.id} className="glass-panel snapshot-card">
                <span className="snapshot-label" style={{ color: m.color }}>
                  {m.label}{isStaffView ? ' · billed by me' : ''}{isDeskView ? ' · already settled' : ''}
                </span>
                <span className="snapshot-value">₹{m.value.toLocaleString('en-IN')}</span>
              </div>
            ))}
          </>
        )}
      </div>

      {/* B. The Smart Filter Bar */}
      <div className="finance-filters-container" style={{ position: 'sticky', top: 0, zIndex: 10, background: 'var(--bg-primary)', display: 'flex', gap: '0.5rem', alignItems: 'center', margin: '0 -1.25rem 0 -1.25rem', padding: '0 1.25rem', borderBottom: '1px solid var(--border-color)' }}>
        
        <div className="finance-filters" style={{ flex: 1, display: 'flex', gap: '0.5rem', overflowX: 'auto', padding: '0.75rem 0', scrollbarWidth: 'none', WebkitOverflowScrolling: 'touch', margin: 0, border: 'none', paddingLeft: 0, paddingRight: 0 }}>
          {/* A desk seat gets a label instead of a range picker. Every other range returns
              nothing by policy (migration 043's horizon), and an enabled control that
              silently yields an empty list reads as a bug rather than as a rule — so say
              what the rule is. */}
          {isDeskView ? (
            <span className="filter-chip active" style={{ pointerEvents: 'none' }}>
              Today · your shift
            </span>
          ) : (
          <>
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
          </>
          )}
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
              <span className="col-amount">{isStaffView ? 'MY PART' : 'TOTAL'}</span>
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
              <span className="col-amount">{isStaffView ? 'MY PART' : 'TOTAL'}</span>
            </div>
            
            <div className="ledger-sheet-rows">
              {invoices.slice(0, displayedCount).map((invoice, index) => {
                const time = new Date(invoice.created_at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
                const customerName = invoice.customers?.full_name || 'Walk-in Customer';
                const isCancelled = invoice.status === 'CANCELLED';
                const isRefunded = invoice.status === 'REFUNDED';
                // A ticket this person worked on but did not ring up (migration 036).
                const sharedBill = isStaffView && invoice.i_raised_it === false;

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

                    {/* Payment methods. A shared bill has none to show — get_my_bill_feed
                        withholds payment rows for a bill you didn't ring up — so the cell says
                        why it's empty instead of just being empty. */}
                    <div className="ledger-cell-payment">
                      {sharedBill ? (
                        <span className="payment-tag-futuristic shared-bill">
                          <Users2 size={12} /> SHARED
                        </span>
                      ) : (
                        invoice.invoice_payments.map(pay => (
                          <span key={pay.id} className={`payment-tag-futuristic ${pay.payment_method.toLowerCase()}`}>
                            {PAYMENT_ICONS[pay.payment_method]} {pay.payment_method}
                          </span>
                        ))
                      )}
                    </div>

                    {/* Amount. In the staff view this is THEIR part, with the ticket total
                        underneath when the two differ — so the column can never be read as a
                        claim about money they didn't earn. */}
                    <div className="ledger-cell-amount">
                      <span className="amount-val">
                        ₹{(isStaffView ? Number(invoice.my_share ?? 0) : Number(invoice.total_amount)).toLocaleString('en-IN')}
                      </span>
                      {isStaffView && Number(invoice.my_share ?? 0) !== Number(invoice.total_amount) && (
                        <span className="amount-of-total">of ₹{Number(invoice.total_amount).toLocaleString('en-IN')}</span>
                      )}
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
              {/* On a shared ticket the list below is one person's lines, not the bill's — so it
                  must not be titled as though it were the bill's, or the Payment Summary further
                  down (which IS the whole ticket) reads as arithmetic that doesn't add up. */}
              <h4 className="sheet-section-title" style={{ fontSize: '0.8125rem', fontWeight: 700, letterSpacing: '0.05em' }}>
                {isStaffView && selectedInvoice.i_raised_it === false ? 'Your Part Of This Bill' : 'Services Rendered'}
              </h4>
              {isStaffView && selectedInvoice.i_raised_it === false && (
                <p className="sheet-action-hint" style={{ marginTop: 0, marginBottom: '0.75rem' }}>
                  A colleague rang this up. You can see your own services; the summary below is the
                  whole ticket.
                </p>
              )}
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

              /*
               * A stylist may raise an edit/void/refund REQUEST only on a bill they rang up.
               *
               * This gate arrived with migration 036 and is the reason that migration is safe.
               * Before it, these three buttons rendered on every COMPLETED invoice the viewer
               * could see — and "could see" was "created". Now that a shared ticket is visible,
               * the same code would have let a stylist open a correction request against a
               * colleague's bill they can only see one line of. Asking a manager to void a bill
               * on the strength of a partial view is not a correction, it's a guess.
               *
               * Not a security boundary: Invoices_Update is OWNER/MANAGER only and
               * invoice_edit_requests has its own policies. This is about not offering it.
               */
              if (isStaff && selectedInvoice.i_raised_it === false) {
                return (
                  <div className="sheet-actions">
                    <p className="sheet-action-hint">
                      A colleague rang this bill up. You can see the part you did — ask them or a
                      manager to change anything on it.
                    </p>
                  </div>
                );
              }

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
