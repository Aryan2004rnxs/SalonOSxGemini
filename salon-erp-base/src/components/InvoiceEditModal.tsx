import { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { X, Plus, Trash2, Loader2, Search, AlertTriangle, RotateCcw } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import {
  fetchCatalogItems,
  fetchBranchMembers,
  submitInvoiceEditRequest,
  type ProposedLineItem,
  type ProposedPayment,
  type EditProposedChanges,
  type RequestType,
} from '../services/invoiceEditService';
import { sendInvoiceUpdateNotification } from '../services/whatsappService';
import './InvoiceEditModal.css';

// ─── Types ───────────────────────────────────────────────────────────────────

interface OriginalLineItem {
  id: string;
  catalog_item_id: string | null;
  item_name: string;
  staff_user_id: string;
  quantity: number;
  unit_price: number;
  line_discount_amount: number;
  commission_earned: number;
  users: { full_name: string } | null;
}

interface OriginalPayment {
  id: string;
  payment_method: 'CASH' | 'UPI' | 'CARD' | 'WALLET';
  amount: number;
}

interface OriginalInvoice {
  id: string;
  org_id: string;
  branch_id: string;
  subtotal_amount: number;
  discount_amount: number;
  tax_amount: number;
  total_amount: number;
  status: 'COMPLETED' | 'CANCELLED' | 'REFUNDED';
  customers: { full_name: string; phone_number: string } | null;
  invoice_line_items: OriginalLineItem[];
  invoice_payments: OriginalPayment[];
}

interface CatalogItem {
  id: string;
  name: string;
  type: string;
  default_price: number;
  default_commission_percent: number;
}

interface StaffMember {
  id: string;
  full_name: string;
  role: string;
}

interface EditLineItem {
  key: string;
  catalog_item_id: string | null;
  item_name: string;
  staff_user_id: string;
  quantity: number;
  unit_price: number;
  line_discount_amount: number;
  commission_earned: number;
  commission_percent: number;
}

type ModalMode = 'EDIT' | 'VOID' | 'REFUND';

interface Props {
  invoice: OriginalInvoice;
  /** Initial mode — when opened from the actions menu we know what the user wants */
  initialMode?: ModalMode;
  onClose: () => void;
  onSuccess: (autoApproved: boolean) => void;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function formatINR(v: number) {
  return v.toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

let keyCounter = 0;
function nextKey() { return `item-${++keyCounter}`; }

const PAYMENT_METHODS: OriginalPayment['payment_method'][] = ['CASH', 'UPI', 'CARD', 'WALLET'];

// ─── Component ───────────────────────────────────────────────────────────────

export default function InvoiceEditModal({ invoice, initialMode = 'EDIT', onClose, onSuccess }: Props) {
  const { workspace, user } = useAuth();
  const { showToast } = useToast();
  const role = workspace?.role ?? '';
  const isOwner = role === 'OWNER';
  const isManager = role === 'MANAGER';
  const isAdminRole = isOwner || isManager;

  // Owners can do everything. Managers can edit + submit status requests.
  // Staff/Apprentice can only submit requests (edit or status).
  const canEditDirectly = isAdminRole;        // owners & managers → no approval gate

  const [mode, setMode] = useState<ModalMode>(initialMode);
  const [catalogLoaded, setCatalogLoaded] = useState(initialMode === 'EDIT');

  // ── EDIT mode state ───────────────────────────────────────────────────────
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [members, setMembers] = useState<StaffMember[]>([]);
  const [loadingMeta, setLoadingMeta] = useState(true);
  const [lineItems, setLineItems] = useState<EditLineItem[]>([]);
  const [payments, setPayments] = useState<OriginalPayment[]>([]);
  const [invoiceDiscount, setInvoiceDiscount] = useState(0);
  const [searchTerms, setSearchTerms] = useState<Record<string, string>>({});

  // ── Shared state ─────────────────────────────────────────────────────────
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // ── Load catalog & staff — only when EDIT mode is needed ────────────────
  useEffect(() => {
    if (!catalogLoaded) return;
    if (!workspace?.orgId || !workspace?.branchId) return;
    setLoadingMeta(true);
    Promise.all([
      fetchCatalogItems(workspace.orgId),
      fetchBranchMembers(workspace.orgId, workspace.branchId),
    ])
      .then(([cat, mem]) => {
        setCatalog(cat as CatalogItem[]);
        setMembers(mem);
      })
      .catch(() => showToast('Failed to load catalog/staff data', 'error'))
      .finally(() => setLoadingMeta(false));
  }, [catalogLoaded, workspace?.orgId, workspace?.branchId]);

  // Lazy-trigger catalog load when user switches to EDIT tab
  function handleModeChange(next: ModalMode) {
    setMode(next);
    if (next === 'EDIT' && !catalogLoaded) setCatalogLoaded(true);
  }

  // ── Seed line items & payments from invoice ───────────────────────────────
  useEffect(() => {
    const items: EditLineItem[] = invoice.invoice_line_items.map(li => ({
      key: nextKey(),
      catalog_item_id: li.catalog_item_id,
      item_name: li.item_name,
      staff_user_id: li.staff_user_id,
      quantity: li.quantity,
      unit_price: Number(li.unit_price),
      line_discount_amount: Number(li.line_discount_amount),
      commission_earned: Number(li.commission_earned),
      commission_percent: Number(li.unit_price) > 0
        ? (Number(li.commission_earned) / Number(li.unit_price)) * 100
        : 0,
    }));
    setLineItems(items);
    setInvoiceDiscount(Number(invoice.discount_amount));
    setPayments(invoice.invoice_payments.map(p => ({ ...p, amount: Number(p.amount) })));
  }, [invoice]);

  // ── Live totals ───────────────────────────────────────────────────────────
  const calcTotals = useCallback(() => {
    const subtotal = lineItems.reduce(
      (s, li) => s + (li.unit_price * li.quantity - li.line_discount_amount),
      0,
    );
    const tax = Number(invoice.tax_amount);
    const total = subtotal - invoiceDiscount + tax;
    return { subtotal, tax, total };
  }, [lineItems, invoiceDiscount, invoice.tax_amount]);

  const totals = calcTotals();

  // ── Line item helpers ─────────────────────────────────────────────────────
  function updateLine(key: string, patch: Partial<EditLineItem>) {
    setLineItems(prev => prev.map(li => {
      if (li.key !== key) return li;
      const updated = { ...li, ...patch };
      if ('unit_price' in patch || 'quantity' in patch || 'commission_percent' in patch) {
        const baseAmt = updated.unit_price * updated.quantity;
        updated.commission_earned = Math.round((baseAmt * updated.commission_percent) / 100 * 100) / 100;
      }
      return updated;
    }));
  }

  function removeLine(key: string) {
    setLineItems(prev => prev.filter(li => li.key !== key));
  }

  function addLine() {
    const key = nextKey();
    const defaultStaff = members[0]?.id ?? '';
    setLineItems(prev => [...prev, {
      key,
      catalog_item_id: null,
      item_name: '',
      staff_user_id: defaultStaff,
      quantity: 1,
      unit_price: 0,
      line_discount_amount: 0,
      commission_earned: 0,
      commission_percent: 0,
    }]);
    setSearchTerms(prev => ({ ...prev, [key]: '' }));
  }

  function selectCatalogItem(key: string, cat: CatalogItem) {
    updateLine(key, {
      catalog_item_id: cat.id,
      item_name: cat.name,
      unit_price: cat.default_price,
      commission_percent: cat.default_commission_percent,
    });
    setSearchTerms(prev => ({ ...prev, [key]: '' }));
  }

  // ── Payment helpers ───────────────────────────────────────────────────────
  function updatePayment(idx: number, patch: Partial<OriginalPayment>) {
    setPayments(prev => prev.map((p, i) => i === idx ? { ...p, ...patch } : p));
  }

  function addPayment() {
    const usedMethods = payments.map(p => p.payment_method);
    const available = PAYMENT_METHODS.find(m => !usedMethods.includes(m)) ?? 'CASH';
    setPayments(prev => [...prev, { id: `new-${Date.now()}`, payment_method: available, amount: 0 }]);
  }

  function removePayment(idx: number) {
    setPayments(prev => prev.filter((_, i) => i !== idx));
  }

  // ── Diff computation (EDIT mode) ──────────────────────────────────────────
  const diffLines: string[] = [];
  const origItems = invoice.invoice_line_items;

  origItems.forEach(orig => {
    const match = lineItems.find(li => li.catalog_item_id && li.catalog_item_id === orig.catalog_item_id)
      || lineItems.find(li => li.item_name === orig.item_name);
    if (!match) {
      diffLines.push(`Removed: ${orig.item_name}`);
    } else {
      if (match.unit_price !== Number(orig.unit_price)) {
        diffLines.push(`${match.item_name}: ₹${formatINR(Number(orig.unit_price))} → ₹${formatINR(match.unit_price)}`);
      }
    }
  });

  lineItems.forEach(li => {
    const wasInOriginal = origItems.find(o =>
      (li.catalog_item_id && o.catalog_item_id === li.catalog_item_id) || o.item_name === li.item_name,
    );
    if (!wasInOriginal) {
      diffLines.push(`Added: ${li.item_name || '(unnamed)'} (₹${formatINR(li.unit_price)})`);
    }
  });

  const origDiscount = Number(invoice.discount_amount);
  if (invoiceDiscount !== origDiscount) {
    diffLines.push(`Discount: ₹${formatINR(origDiscount)} → ₹${formatINR(invoiceDiscount)}`);
  }

  const origTotal = Number(invoice.total_amount);
  if (Math.abs(totals.total - origTotal) > 0.01) {
    diffLines.push(`Total: ₹${formatINR(origTotal)} → ₹${formatINR(totals.total)}`);
  }

  const hasChanges = diffLines.length > 0;

  // ── Payment balance check ─────────────────────────────────────────────────
  const paymentsTotal = Math.round(payments.reduce((s, p) => s + p.amount, 0) * 100) / 100;
  const invoiceTotal = Math.round(totals.total * 100) / 100;
  const paymentBalanced = Math.abs(paymentsTotal - invoiceTotal) < 0.01;
  const paymentDelta = paymentsTotal - invoiceTotal;

  // ── Validity ──────────────────────────────────────────────────────────────
  const REASON_MIN = 10;
  const reasonOk = reason.trim().length >= REASON_MIN;

  const canSubmitEdit = hasChanges && reasonOk && paymentBalanced && !submitting && !loadingMeta;
  const canSubmitStatus = reasonOk && !submitting;

  // ── Submit ────────────────────────────────────────────────────────────────
  async function handleSubmit() {
    if (!user || !workspace?.orgId || !workspace?.branchId) return;

    let requestType: RequestType;
    let proposedChanges: any;

    if (mode === 'EDIT') {
      if (!canSubmitEdit) return;
      requestType = 'EDIT';
      proposedChanges = {
        invoice_totals: {
          subtotal_amount: Math.round(totals.subtotal * 100) / 100,
          discount_amount: invoiceDiscount,
          tax_amount: Number(invoice.tax_amount),
          total_amount: Math.round(totals.total * 100) / 100,
        },
        line_items: lineItems.map(li => ({
          catalog_item_id: li.catalog_item_id,
          item_name: li.item_name,
          staff_user_id: li.staff_user_id,
          quantity: li.quantity,
          unit_price: li.unit_price,
          line_discount_amount: li.line_discount_amount,
          commission_earned: li.commission_earned,
        } as ProposedLineItem)),
        payments: payments.map(p => ({
          payment_method: p.payment_method,
          amount: p.amount,
        } as ProposedPayment)),
      } as EditProposedChanges;
    } else if (mode === 'VOID') {
      if (!canSubmitStatus) return;
      requestType = 'VOID';
      proposedChanges = { proposed_status: 'CANCELLED' };
    } else {
      if (!canSubmitStatus) return;
      requestType = 'REFUND';
      proposedChanges = { proposed_status: 'REFUNDED' };
    }

    setSubmitting(true);
    try {
      const result = await submitInvoiceEditRequest({
        invoiceId: invoice.id,
        orgId: workspace.orgId,
        branchId: workspace.branchId,
        requestedBy: user.id,
        reason: reason.trim(),
        type: requestType,
        proposedChanges,
      });
      const autoApproved = result.status === 'APPROVED';
      if (autoApproved) {
        if (mode === 'EDIT') showToast('Invoice updated successfully', 'success');
        else if (mode === 'VOID') showToast('Invoice voided', 'success');
        else showToast('Invoice marked as refunded', 'success');
        
        // Send WhatsApp notification
        sendInvoiceUpdateNotification(invoice.id, mode, user.id);
      } else {
        showToast('Request submitted for approval', 'success');
      }
      onSuccess(autoApproved);
    } catch (err: any) {
      showToast(err?.message ?? 'Failed to submit request', 'error');
    } finally {
      setSubmitting(false);
    }
  }

  // ── Labels per mode ───────────────────────────────────────────────────────
  const modeConfig = {
    EDIT: {
      title: canEditDirectly ? 'Edit Invoice' : 'Request Invoice Edit',
      submitLabel: canEditDirectly ? 'Save Changes' : 'Submit for Approval',
      canSubmit: canSubmitEdit,
    },
    VOID: {
      title: isOwner ? 'Void Invoice' : 'Request Void',
      submitLabel: isOwner ? 'Void Invoice' : 'Submit Void Request',
      canSubmit: canSubmitStatus,
    },
    REFUND: {
      title: isOwner ? 'Mark as Refunded' : 'Request Refund',
      submitLabel: isOwner ? 'Mark as Refunded' : 'Submit Refund Request',
      canSubmit: canSubmitStatus,
    },
  };

  const cfg = modeConfig[mode];

  // ── Render ────────────────────────────────────────────────────────────────
  return createPortal(
    <div className="iem-overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="iem-sheet animate-slide-up" onClick={e => e.stopPropagation()}>
        <div className="iem-handle" />

        {/* Header */}
        <div className="iem-header">
          <div>
            <h3 className="iem-title">{cfg.title}</h3>
            <p className="iem-subtitle">
              {invoice.customers?.full_name || 'Walk-in Customer'}
              <span className="iem-inv-id"> · #{invoice.id.split('-')[0].toUpperCase()}</span>
            </p>
          </div>
          <button className="iem-close-btn" onClick={onClose} disabled={submitting}>
            <X size={18} />
          </button>
        </div>

        {/* Mode Switcher */}
        <div className="iem-mode-tabs">
          <button
            className={`iem-mode-tab ${mode === 'EDIT' ? 'active' : ''}`}
            onClick={() => handleModeChange('EDIT')}
          >
            Edit Lines
          </button>
          <button
            className={`iem-mode-tab iem-mode-tab-void ${mode === 'VOID' ? 'active' : ''}`}
            onClick={() => handleModeChange('VOID')}
          >
            {isOwner ? 'Void' : 'Request Void'}
          </button>
          <button
            className={`iem-mode-tab iem-mode-tab-refund ${mode === 'REFUND' ? 'active' : ''}`}
            onClick={() => handleModeChange('REFUND')}
          >
            {isOwner ? 'Refund' : 'Request Refund'}
          </button>
        </div>

        {/* ── EDIT Mode Body ── */}
        {mode === 'EDIT' && (
          loadingMeta ? (
            <div className="iem-loader">
              <Loader2 size={24} className="auth-spinner" />
              <span>Loading catalog...</span>
            </div>
          ) : (
            <>
              {/* Line Items */}
              <section className="iem-section">
                <div className="iem-section-header">
                  <h4 className="iem-section-title">Services / Products</h4>
                </div>

                <div className="iem-items">
                  {lineItems.map(li => {
                    const searchTerm = searchTerms[li.key] ?? '';
                    const filteredCatalog = searchTerm.length > 0
                      ? catalog.filter(c => c.name.toLowerCase().includes(searchTerm.toLowerCase()))
                      : [];

                    return (
                      <div key={li.key} className="iem-item-card">
                        {/* Service Name */}
                        <div className="iem-item-row">
                          <div className="iem-search-wrap">
                            <div className="iem-input-icon-wrap">
                              <Search size={14} className="iem-input-icon" />
                              <input
                                className="iem-input iem-input-search"
                                placeholder="Service / product name"
                                value={li.item_name || searchTerm}
                                onChange={e => {
                                  const val = e.target.value;
                                  updateLine(li.key, { item_name: val, catalog_item_id: null });
                                  setSearchTerms(prev => ({ ...prev, [li.key]: val }));
                                }}
                              />
                            </div>
                            {filteredCatalog.length > 0 && (
                              <div className="iem-catalog-dropdown">
                                {filteredCatalog.slice(0, 6).map(cat => (
                                  <button
                                    key={cat.id}
                                    className="iem-catalog-option"
                                    type="button"
                                    onClick={() => selectCatalogItem(li.key, cat)}
                                  >
                                    <span className="iem-catalog-name">{cat.name}</span>
                                    <span className="iem-catalog-price">₹{formatINR(cat.default_price)}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                          <button
                            className="iem-remove-btn"
                            type="button"
                            onClick={() => removeLine(li.key)}
                            disabled={lineItems.length <= 1}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>

                        {/* Staff */}
                        <div className="iem-item-row">
                          <div className="iem-field">
                            <label className="iem-label">Staff</label>
                            <select
                              className="iem-input iem-select"
                              value={li.staff_user_id}
                              onChange={e => updateLine(li.key, { staff_user_id: e.target.value })}
                            >
                              <option value="">— Unassigned —</option>
                              {members.map(m => (
                                <option key={m.id} value={m.id}>{m.full_name}</option>
                              ))}
                            </select>
                          </div>
                        </div>

                        {/* Price row */}
                        <div className="iem-item-row iem-price-row">
                          <div className="iem-field">
                            <label className="iem-label">Unit Price (₹)</label>
                            <input
                              type="text" inputMode="decimal"
                              className="iem-input"
                              value={li.unit_price}
                              onChange={e => updateLine(li.key, { unit_price: Number(e.target.value) })}
                              onWheel={e => (e.target as HTMLInputElement).blur()}
                            />
                          </div>
                          <div className="iem-field iem-field-sm">
                            <label className="iem-label">Qty</label>
                            <input
                              type="text" inputMode="decimal"
                              className="iem-input"
                              value={li.quantity}
                              onChange={e => updateLine(li.key, { quantity: Math.max(1, Number(e.target.value)) })}
                              onWheel={e => (e.target as HTMLInputElement).blur()}
                            />
                          </div>
                          <div className="iem-field">
                            <label className="iem-label">Line Disc (₹)</label>
                            <input
                              type="text" inputMode="decimal"
                              className="iem-input"
                              value={li.line_discount_amount}
                              onChange={e => updateLine(li.key, { line_discount_amount: Number(e.target.value) })}
                              onWheel={e => (e.target as HTMLInputElement).blur()}
                            />
                          </div>
                        </div>

                        {/* Commission */}
                        <div className="iem-commission-row">
                          <span className="iem-commission-label">Commission:</span>
                          <span className="iem-commission-value">
                            {li.commission_percent}% = ₹{formatINR(li.commission_earned)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <button className="iem-add-btn" type="button" onClick={addLine}>
                  <Plus size={15} />
                  Add Service / Product
                </button>
              </section>

              {/* Invoice-level Discount */}
              <section className="iem-section">
                <h4 className="iem-section-title">Invoice Discount</h4>
                <div className="iem-field">
                  <label className="iem-label">Discount Amount (₹)</label>
                  <input
                    type="text" inputMode="decimal"
                    className="iem-input"
                    value={invoiceDiscount}
                    onChange={e => setInvoiceDiscount(Math.max(0, Number(e.target.value)))}
                    onWheel={e => (e.target as HTMLInputElement).blur()}
                  />
                </div>
              </section>

              {/* Payments */}
              <section className="iem-section">
                <div className="iem-section-header">
                  <h4 className="iem-section-title">Payments</h4>
                </div>
                <div className="iem-items" style={{ gap: '0.5rem' }}>
                  {payments.map((p, idx) => (
                    <div key={p.id} className="iem-payment-row-edit">
                      <select
                        className="iem-input iem-select"
                        value={p.payment_method}
                        onChange={e => updatePayment(idx, { payment_method: e.target.value as any })}
                        style={{ flex: 1 }}
                      >
                        {PAYMENT_METHODS.map(m => (
                          <option key={m} value={m}>{m}</option>
                        ))}
                      </select>
                      <input
                        type="text" inputMode="decimal"
                        className="iem-input"
                        value={p.amount}
                        onChange={e => updatePayment(idx, { amount: Number(e.target.value) })}
                        onWheel={e => (e.target as HTMLInputElement).blur()}
                        style={{ flex: 1 }}
                        placeholder="Amount (₹)"
                      />
                      <button
                        className="iem-remove-btn"
                        type="button"
                        onClick={() => removePayment(idx)}
                        disabled={payments.length <= 1}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                </div>
                {!paymentBalanced && payments.length > 0 && (
                  <div className={`iem-payment-mismatch ${paymentDelta > 0 ? 'iem-payment-mismatch-over' : 'iem-payment-mismatch-short'}`}>
                    {paymentDelta > 0
                      ? `₹${formatINR(paymentDelta)} over — payments must equal ₹${formatINR(invoiceTotal)}`
                      : `₹${formatINR(Math.abs(paymentDelta))} short — payments must equal ₹${formatINR(invoiceTotal)}`
                    }
                  </div>
                )}
                {payments.length < PAYMENT_METHODS.length && (
                  <button className="iem-add-btn" type="button" onClick={addPayment} style={{ marginTop: '0.5rem' }}>
                    <Plus size={15} />
                    Add Payment Method
                  </button>
                )}
              </section>

              {/* Live Totals */}
              <section className="iem-section iem-totals-section">
                <div className="iem-totals-row">
                  <span>Subtotal</span>
                  <span>₹{formatINR(totals.subtotal)}</span>
                </div>
                {invoiceDiscount > 0 && (
                  <div className="iem-totals-row iem-discount-row">
                    <span>Discount</span>
                    <span>− ₹{formatINR(invoiceDiscount)}</span>
                  </div>
                )}
                {totals.tax > 0 && (
                  <div className="iem-totals-row">
                    <span>Tax</span>
                    <span>₹{formatINR(totals.tax)}</span>
                  </div>
                )}
                <div className="iem-totals-row iem-total-final">
                  <span>Total</span>
                  <span>₹{formatINR(totals.total)}</span>
                </div>
              </section>

              {/* Diff Preview */}
              <section className="iem-section">
                <h4 className="iem-section-title">Changes Preview</h4>
                {hasChanges ? (
                  <div className="iem-diff-box">
                    {diffLines.map((d, i) => (
                      <div key={i} className="iem-diff-line">
                        <span className="iem-diff-bullet">•</span>
                        <span>{d}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="iem-no-changes">No changes made yet.</p>
                )}
              </section>
            </>
          )
        )}

        {/* ── VOID Mode Body ── */}
        {mode === 'VOID' && (
          <div className="iem-status-change-body">
            <div className="iem-status-banner iem-status-banner-void">
              <AlertTriangle size={22} />
              <div>
                <p className="iem-status-banner-title">
                  {isOwner ? 'Void this Invoice' : 'Request Invoice Void'}
                </p>
                <p className="iem-status-banner-desc">
                  {isOwner
                    ? 'This will mark the invoice as CANCELLED immediately. This action cannot be undone.'
                    : 'Your void request will be sent to the Owner for approval. The invoice stays active until approved.'}
                </p>
              </div>
            </div>

            <div className="iem-invoice-preview-pill">
              <span className="iem-preview-label">Invoice Total</span>
              <span className="iem-preview-val">₹{formatINR(Number(invoice.total_amount))}</span>
            </div>

            {!isOwner && (
              <div className="iem-role-notice">
                Only the Owner can directly void invoices. Your request will go to them for review.
              </div>
            )}
          </div>
        )}

        {/* ── REFUND Mode Body ── */}
        {mode === 'REFUND' && (
          <div className="iem-status-change-body">
            <div className="iem-status-banner iem-status-banner-refund">
              <RotateCcw size={22} />
              <div>
                <p className="iem-status-banner-title">
                  {isOwner ? 'Mark as Refunded' : 'Request Refund'}
                </p>
                <p className="iem-status-banner-desc">
                  {isOwner
                    ? 'This marks the invoice as REFUNDED immediately. The line items are preserved for records.'
                    : 'Your refund request will be sent to the Owner for approval.'}
                </p>
              </div>
            </div>

            <div className="iem-invoice-preview-pill">
              <span className="iem-preview-label">Invoice Total</span>
              <span className="iem-preview-val">₹{formatINR(Number(invoice.total_amount))}</span>
            </div>

            {!isOwner && (
              <div className="iem-role-notice">
                Only the Owner can directly mark refunds. Your request will go to them for review.
              </div>
            )}
          </div>
        )}

        {/* ── Shared: Reason field ── */}
        <section className="iem-section">
          <h4 className="iem-section-title">
            Reason <span className="iem-required">*</span>
          </h4>
          <textarea
            className="iem-textarea"
            placeholder={
              mode === 'EDIT'
                ? 'Describe why this invoice needs to be edited (min 10 characters)...'
                : mode === 'VOID'
                ? 'Why should this invoice be voided? (min 10 characters)...'
                : 'Why should this invoice be refunded? (min 10 characters)...'
            }
            value={reason}
            onChange={e => setReason(e.target.value)}
            rows={3}
          />
          {reason.trim().length > 0 && reason.trim().length < REASON_MIN && (
            <p className="iem-reason-hint">
              {REASON_MIN - reason.trim().length} more character{REASON_MIN - reason.trim().length !== 1 ? 's' : ''} required
            </p>
          )}
        </section>

        {/* ── Footer ── */}
        <div className="iem-footer">
          <button className="btn btn-secondary" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button
            className={`btn btn-primary iem-submit-btn ${mode === 'VOID' ? 'iem-submit-void' : mode === 'REFUND' ? 'iem-submit-refund' : ''}`}
            disabled={!cfg.canSubmit}
            onClick={handleSubmit}
          >
            {submitting ? (
              <><Loader2 size={17} className="auth-spinner" /> Submitting...</>
            ) : cfg.submitLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
