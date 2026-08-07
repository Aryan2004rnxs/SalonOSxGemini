import { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  X, Bell, Loader2, CheckCircle, XCircle, AlertCircle,
  Clock, ChevronRight, ArrowLeft, AlertTriangle, RotateCcw, FilePen,
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import {
  fetchEditRequestById,
  fetchInvoiceDetail,
  approveEditRequest,
  rejectEditRequest,
  markNotificationRead,
  subscribeToNotifications,
  type InvoiceEditRequest,
  type RequestType,
} from '../services/invoiceEditService';
import { sendInvoiceUpdateNotification } from '../services/whatsappService';
import './NotificationCentre.css';

// ─── Types ───────────────────────────────────────────────────────────────────

interface AppNotification {
  id: string;
  category: string;
  title: string;
  message: string;
  action_data: Record<string, any> | null;
  is_read: boolean;
  created_at: string;
}

interface Props {
  onClose: () => void;
  onUnreadChange?: (count: number) => void;
  /**
   * Open the booking a notification refers to.
   *
   * The DB has been publishing `action_data.appointment_id` on every booking notification
   * since migration 001 (and now on the overdue/cancellation alerts from 012), and NOTHING
   * has ever read it — the only key this file consumed was `request_id`. So a "Booking needs
   * an outcome" alert could be dismissed but not acted on, which made it a dead end: the app
   * told you to do something and gave you no way to do it.
   */
  onOpenAppointment?: (appointmentId: string) => void;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function timeAgo(dateStr: string) {
  const diff = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function fmt(v: number) {
  return '₹' + Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

const REQUEST_TYPE_CONFIG: Record<RequestType, { icon: React.ReactNode; color: string; label: string }> = {
  EDIT: { icon: <FilePen size={15} />, color: '#f59e0b', label: 'Edit Request' },
  VOID: { icon: <AlertTriangle size={15} />, color: '#ef4444', label: 'Void Request' },
  REFUND: { icon: <RotateCcw size={15} />, color: '#8b5cf6', label: 'Refund Request' },
};

// ─── Diff Detail Modal ────────────────────────────────────────────────────────

interface DiffModalProps {
  request: InvoiceEditRequest;
  original: any;
  onClose: () => void;
  onApprove: () => void;
  onReject: (reason: string) => void;
  canAct: boolean;
  acting: boolean;
}

function DiffModal({ request, original, onClose, onApprove, onReject, canAct, acting }: DiffModalProps) {
  const [rejectMode, setRejectMode] = useState(false);
  const [rejectReason, setRejectReason] = useState('');

  const isEditType = request.type === 'EDIT';
  const isStatusType = request.type === 'VOID' || request.type === 'REFUND';

  const cfg = REQUEST_TYPE_CONFIG[request.type] ?? REQUEST_TYPE_CONFIG.EDIT;
  const isResolved = request.status !== 'PENDING';

  // EDIT diff
  const origItems: any[] = original?.invoice_line_items ?? [];
  const newItems = isEditType
    ? ((request.proposed_changes as any).line_items ?? [])
    : [];

  const allNames = Array.from(new Set([
    ...origItems.map((o: any) => o.item_name),
    ...newItems.map((n: any) => n.item_name),
  ]));

  const rows = allNames.map(name => {
    const orig = origItems.find((o: any) => o.item_name === name);
    const next = newItems.find((n: any) => n.item_name === name);
    return { name, orig, next };
  });

  const origTotal = Number(original?.total_amount ?? 0);
  const newTotal = isEditType
    ? Number((request.proposed_changes as any).invoice_totals?.total_amount ?? 0)
    : origTotal;
  const origDiscount = Number(original?.discount_amount ?? 0);
  const newDiscount = isEditType
    ? Number((request.proposed_changes as any).invoice_totals?.discount_amount ?? 0)
    : origDiscount;
  const totalChanged = Math.abs(newTotal - origTotal) > 0.01;
  const discountChanged = Math.abs(newDiscount - origDiscount) > 0.01;

  const proposedStatus: string = isStatusType
    ? (request.proposed_changes as any).proposed_status ?? ''
    : '';

  return createPortal(
    <div className="nc-diff-overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="nc-diff-modal animate-slide-up" onClick={e => e.stopPropagation()}>
        <div className="nc-diff-modal-handle" />

        {/* Header */}
        <div className="nc-diff-modal-header">
          <button className="nc-diff-back-btn" onClick={onClose}>
            <ArrowLeft size={18} />
          </button>
          <div className="nc-diff-modal-titles">
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <h3 className="nc-diff-modal-title">{cfg.label}</h3>
              <span className={`nc-type-badge nc-type-${request.type.toLowerCase()}`}>{request.type}</span>
            </div>
            <p className="nc-diff-modal-sub">
              By <strong>{request.requester?.full_name ?? 'Staff'}</strong>
              <span className="nc-sep"> · </span>
              #{request.invoice_id.split('-')[0].toUpperCase()}
              <span className="nc-sep"> · </span>
              {timeAgo(request.created_at)}
            </p>
          </div>
        </div>

        {/* Status banner if resolved */}
        {isResolved && (
          <div className={`nc-resolved-banner ${request.status === 'APPROVED' ? 'nc-resolved-approved' : 'nc-resolved-rejected'}`}>
            {request.status === 'APPROVED'
              ? <CheckCircle size={14} />
              : <XCircle size={14} />}
            <span>
              {request.status === 'APPROVED' ? 'Approved' : 'Rejected'}
              {request.reviewer?.full_name ? ` by ${request.reviewer.full_name}` : ''}
              {request.reviewed_at ? ` · ${timeAgo(request.reviewed_at)}` : ''}
            </span>
          </div>
        )}

        {/* Reason */}
        <div className="nc-diff-reason-box">
          <span className="nc-diff-reason-label">Reason given</span>
          <p className="nc-diff-reason-text">"{request.reason}"</p>
        </div>

        {/* EDIT: line items diff */}
        {isEditType && (
          <>
            <div className="nc-diff-section-label">Line Items</div>
            <div className="nc-diff-cols-header">
              <span>Before</span>
              <span />
              <span>After</span>
            </div>

            <div className="nc-diff-item-list">
              {rows.map(({ name, orig, next }) => {
                const isAdded = !orig && !!next;
                const isRemoved = !!orig && !next;
                const priceChanged = orig && next && Math.abs(Number(orig.unit_price) - next.unit_price) > 0.01;
                const qtyChanged = orig && next && orig.quantity !== next.quantity;

                return (
                  <div
                    key={name}
                    className={`nc-diff-item-row ${isAdded ? 'nc-diff-added' : isRemoved ? 'nc-diff-removed' : priceChanged || qtyChanged ? 'nc-diff-changed' : 'nc-diff-same'}`}
                  >
                    <div className="nc-diff-cell">
                      {orig ? (
                        <>
                          <span className="nc-diff-item-name">{orig.item_name}</span>
                          <span className="nc-diff-item-detail">
                            {fmt(orig.unit_price)}{orig.quantity > 1 ? ` × ${orig.quantity}` : ''}
                            {orig.users?.full_name && <span className="nc-diff-staff"> · {orig.users.full_name}</span>}
                          </span>
                        </>
                      ) : (
                        <span className="nc-diff-cell-empty">—</span>
                      )}
                    </div>

                    <div className="nc-diff-arrow">
                      {isAdded ? (
                        <span className="nc-diff-tag nc-diff-tag-added">+ Added</span>
                      ) : isRemoved ? (
                        <span className="nc-diff-tag nc-diff-tag-removed">Removed</span>
                      ) : (priceChanged || qtyChanged) ? (
                        <ChevronRight size={14} style={{ color: '#f59e0b' }} />
                      ) : (
                        <span className="nc-diff-tag nc-diff-tag-same">No change</span>
                      )}
                    </div>

                    <div className="nc-diff-cell nc-diff-cell-right">
                      {next ? (
                        <>
                          <span className={`nc-diff-item-name ${isAdded ? 'nc-diff-text-added' : priceChanged ? 'nc-diff-text-changed' : ''}`}>
                            {next.item_name}
                          </span>
                          <span className="nc-diff-item-detail">
                            {fmt(next.unit_price)}{next.quantity > 1 ? ` × ${next.quantity}` : ''}
                          </span>
                        </>
                      ) : (
                        <span className="nc-diff-cell-empty">—</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="nc-diff-section-label" style={{ marginTop: '1.25rem' }}>Summary</div>
            <div className="nc-diff-summary-grid">
              {discountChanged && (
                <>
                  <span className="nc-diff-summary-key">Discount</span>
                  <span className="nc-diff-summary-before">{fmt(origDiscount)}</span>
                  <ChevronRight size={13} style={{ color: '#f59e0b' }} />
                  <span className="nc-diff-summary-after">{fmt(newDiscount)}</span>
                </>
              )}
              <span className="nc-diff-summary-key nc-diff-total-key">Total</span>
              <span className={`nc-diff-summary-before ${totalChanged ? 'nc-diff-text-strike' : ''}`}>
                {fmt(origTotal)}
              </span>
              <ChevronRight size={13} style={{ color: totalChanged ? '#f59e0b' : 'var(--text-tertiary)' }} />
              <span className={`nc-diff-summary-after ${totalChanged ? 'nc-diff-text-changed' : ''}`}>
                {fmt(newTotal)}
              </span>
            </div>
          </>
        )}

        {/* VOID / REFUND: status change display */}
        {isStatusType && (
          <div className={`nc-status-change-preview nc-status-${proposedStatus.toLowerCase()}`}>
            <div className="nc-status-change-row">
              <div className="nc-status-chip nc-status-chip-before">COMPLETED</div>
              <ChevronRight size={16} style={{ color: 'var(--text-tertiary)' }} />
              <div className={`nc-status-chip nc-status-chip-after nc-status-chip-${proposedStatus.toLowerCase()}`}>
                {proposedStatus}
              </div>
            </div>
            <p className="nc-status-change-desc">
              {request.type === 'VOID'
                ? 'This will cancel the invoice and remove it from revenue calculations.'
                : 'This marks the invoice as refunded while preserving line item records.'}
            </p>
            <div className="nc-status-invoice-amount">
              <span>Invoice Total</span>
              <span>{fmt(origTotal)}</span>
            </div>
          </div>
        )}

        {/* Actions */}
        {canAct && !isResolved && (
          <div className="nc-diff-footer">
            {!rejectMode ? (
              <>
                <button
                  className="btn nc-diff-btn-approve"
                  onClick={onApprove}
                  disabled={acting}
                >
                  {acting ? <Loader2 size={17} className="auth-spinner" /> : <CheckCircle size={17} />}
                  Approve & Apply
                </button>
                <button
                  className="btn nc-diff-btn-reject"
                  onClick={() => setRejectMode(true)}
                  disabled={acting}
                >
                  <XCircle size={17} />
                  Reject
                </button>
              </>
            ) : (
              <div className="nc-diff-reject-wrap">
                <input
                  className="nc-diff-reject-input"
                  placeholder="Reason for rejection (optional)..."
                  value={rejectReason}
                  onChange={e => setRejectReason(e.target.value)}
                  autoFocus
                />
                <div className="nc-diff-reject-btns">
                  <button
                    className="btn nc-diff-btn-reject"
                    onClick={() => onReject(rejectReason.trim())}
                    disabled={acting}
                  >
                    {acting ? <Loader2 size={17} className="auth-spinner" /> : <XCircle size={17} />}
                    Confirm Reject
                  </button>
                  <button
                    className="btn btn-secondary"
                    onClick={() => { setRejectMode(false); setRejectReason(''); }}
                    disabled={acting}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

// ─── Approval Card ────────────────────────────────────────────────────────────

function ApprovalCard({
  notif,
  canAct,
  onMovedToPast,
  onDismiss,
}: {
  notif: AppNotification;
  canAct: boolean;
  onMovedToPast: (id: string, finalStatus: 'APPROVED' | 'REJECTED') => void;
  onDismiss: (id: string) => void;
}) {
  const { showToast } = useToast();
  const { user } = useAuth();
  const [request, setRequest] = useState<InvoiceEditRequest | null>(null);
  const [originalInvoice, setOriginalInvoice] = useState<any>(null);
  const [loadingRequest, setLoadingRequest] = useState(true);
  const [showDiff, setShowDiff] = useState(false);
  const [acting, setActing] = useState(false);
  const [dismissing, setDismissing] = useState(false);

  useEffect(() => {
    const requestId = notif.action_data?.request_id;
    if (!requestId) { setLoadingRequest(false); return; }

    fetchEditRequestById(requestId)
      .then(async r => {
        setRequest(r);
        try {
          const inv = await fetchInvoiceDetail(r.invoice_id);
          setOriginalInvoice(inv);
        } catch { /* non-fatal */ }
      })
      .catch(() => showToast('Could not load request details', 'error'))
      .finally(() => setLoadingRequest(false));
  }, [notif.action_data?.request_id]);

  async function handleApprove() {
    if (!request || acting) return;
    setActing(true);
    try {
      await approveEditRequest(request.id);
      await markNotificationRead(notif.id);
      showToast('Request approved and applied', 'success');
      
      // Send WhatsApp notification
      // We pass user.id as staffUserId (the one who approved)
      // and request.type as actionType
      sendInvoiceUpdateNotification(request.invoice_id, request.type, user?.id || '');

      setShowDiff(false);
      onMovedToPast(notif.id, 'APPROVED');
    } catch (err: any) {
      showToast(err?.message ?? 'Failed to approve', 'error');
    } finally {
      setActing(false);
    }
  }

  async function handleReject(reason: string) {
    if (!request || acting) return;
    setActing(true);
    try {
      await rejectEditRequest(request.id, reason);
      await markNotificationRead(notif.id);
      showToast('Request rejected', 'info');
      setShowDiff(false);
      onMovedToPast(notif.id, 'REJECTED');
    } catch (err: any) {
      showToast(err?.message ?? 'Failed to reject', 'error');
    } finally {
      setActing(false);
    }
  }

  // For a viewer who can see this request but not act on it (Staff/Apprentice on a
  // VOID/REFUND, which only Owner may resolve) — without this, is_read never flips for
  // them, since it otherwise only changes as a side effect of approve/reject.
  async function handleDismiss() {
    if (dismissing) return;
    setDismissing(true);
    try {
      await markNotificationRead(notif.id);
      onDismiss(notif.id);
    } catch {
      showToast('Could not dismiss notification', 'error');
      setDismissing(false);
    }
  }

  const reqType: RequestType = (request?.type ?? 'EDIT') as RequestType;
  const cfg = REQUEST_TYPE_CONFIG[reqType] ?? REQUEST_TYPE_CONFIG.EDIT;
  const requesterName = request?.requester?.full_name ?? 'Staff';

  // Compact summary line
  const cardSummary = (() => {
    if (!request) return '';
    if (request.type === 'VOID') return 'Requesting to VOID (cancel) this invoice';
    if (request.type === 'REFUND') return 'Requesting to mark this invoice as REFUNDED';

    const p = request.proposed_changes as any;
    if (!p?.line_items) return '';
    const parts: string[] = [];
    const origItems: any[] = originalInvoice?.invoice_line_items ?? [];

    p.line_items.forEach((li: any) => {
      const orig = origItems.find((o: any) => o.item_name === li.item_name);
      if (!orig) parts.push(`+${li.item_name}`);
      else if (Math.abs(Number(orig.unit_price) - li.unit_price) > 0.01) {
        parts.push(`${li.item_name} ${fmt(orig.unit_price)}→${fmt(li.unit_price)}`);
      }
    });
    origItems.forEach((o: any) => {
      if (!p.line_items.find((li: any) => li.item_name === o.item_name)) {
        parts.push(`−${o.item_name}`);
      }
    });
    if (!parts.length && p.invoice_totals) parts.push(`Total ${fmt(p.invoice_totals.total_amount)}`);
    return parts.join('  ·  ');
  })();

  return (
    <>
      <div className="nc-card nc-approval nc-unread">
        <div className="nc-card-header">
          <div className="nc-card-icon nc-icon-approval" style={{ color: cfg.color, background: `${cfg.color}18` }}>
            {cfg.icon}
          </div>
          <div className="nc-card-meta">
            <span className="nc-card-title">{notif.title}</span>
            <span className="nc-card-time">{timeAgo(notif.created_at)}</span>
          </div>
          <span className="nc-pending-badge">Pending</span>
        </div>

        {loadingRequest ? (
          <div className="nc-loader"><Loader2 size={15} className="auth-spinner" /></div>
        ) : request ? (
          <>
            <div className="nc-approval-by">
              <span>By <strong>{requesterName}</strong></span>
              <span className="nc-sep">·</span>
              <span>#{request.invoice_id.split('-')[0].toUpperCase()}</span>
              <span className={`nc-type-badge nc-type-${reqType.toLowerCase()}`}>{reqType}</span>
            </div>

            {cardSummary && (
              <div className="nc-card-summary">{cardSummary}</div>
            )}

            <div className="nc-reason">"{request.reason}"</div>

            <div className="nc-card-foot">
              <button className="nc-view-diff-btn" onClick={() => setShowDiff(true)}>
                View Details
                <ChevronRight size={13} />
              </button>

              {canAct && (
                <div className="nc-card-actions">
                  <button
                    className="nc-btn nc-btn-approve"
                    onClick={handleApprove}
                    disabled={acting}
                  >
                    {acting ? <Loader2 size={13} className="auth-spinner" /> : <CheckCircle size={13} />}
                    Approve
                  </button>
                  <button
                    className="nc-btn nc-btn-reject"
                    onClick={() => setShowDiff(true)}
                    disabled={acting}
                  >
                    <XCircle size={13} />
                    Reject
                  </button>
                </div>
              )}

              {!canAct && (
                <button
                  className="nc-btn"
                  onClick={handleDismiss}
                  disabled={dismissing}
                  style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)', borderColor: 'var(--border-color)' }}
                >
                  {dismissing ? <Loader2 size={13} className="auth-spinner" /> : <CheckCircle size={13} />}
                  Dismiss
                </button>
              )}
            </div>
          </>
        ) : (
          <p className="nc-meta-text">Request details unavailable</p>
        )}
      </div>

      {showDiff && request && (
        <DiffModal
          request={request}
          original={originalInvoice}
          onClose={() => setShowDiff(false)}
          onApprove={handleApprove}
          onReject={handleReject}
          canAct={canAct}
          acting={acting}
        />
      )}
    </>
  );
}

// ─── Past (resolved) Card ─────────────────────────────────────────────────────

function PastCard({ notif, onDismiss, onOpenAppointment }: {
  notif: AppNotification;
  onDismiss?: (id: string) => void;
  onOpenAppointment?: (appointmentId: string) => void;
}) {
  const [request, setRequest] = useState<InvoiceEditRequest | null>(null);
  const [loadingRequest, setLoadingRequest] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const { showToast } = useToast();

  async function handleDismiss(e: React.MouseEvent) {
    e.stopPropagation();
    if (dismissing) return;
    setDismissing(true);
    try {
      await markNotificationRead(notif.id);
      onDismiss?.(notif.id);
    } catch {
      showToast('Could not dismiss notification', 'error');
      setDismissing(false);
    }
  }

  // Lazy-load request details on expand for approval-type past notifs
  async function handleExpand() {
    setExpanded(v => !v);
    if (!expanded && notif.category === 'APPROVAL_REQUEST' && notif.action_data?.request_id && !request) {
      setLoadingRequest(true);
      try {
        const r = await fetchEditRequestById(notif.action_data.request_id);
        setRequest(r);
      } catch { /* non-fatal */ }
      finally { setLoadingRequest(false); }
    }
  }

  const isApproval = notif.category === 'APPROVAL_REQUEST';
  const reqType: RequestType = (request?.type ?? 'EDIT') as RequestType;

  /**
   * The booking this notification is about, if any.
   *
   * Reading `action_data.appointment_id` — written by notify_new_appointment() since
   * migration 001 and by the overdue sweep and cancellation trigger in 012, and until now
   * consumed by nothing at all.
   */
  const appointmentId: string | undefined = notif.action_data?.appointment_id;
  const canOpenBooking = Boolean(appointmentId && onOpenAppointment);

  /**
   * The overdue "Booking needs an outcome" alert specifically — the one that used to get
   * stuck forever, since nothing cleared it as a side effect of resolving the booking
   * (that gap is now closed at the row level by migration 022). This still gets its own
   * explicit, labeled way to clear it without acting yet: the corner X exists on every
   * general notification, but it's small, icon-only, and easy to miss on the one card
   * that's actually asking for a decision.
   */
  const isOverdueAlert = notif.action_data?.urgency === 'OVERDUE';

  /** Opening a notification marks it read. Seeing it IS the acknowledgement — requiring a
   *  separate tap on an X to clear something you've just read and acted on is pure friction,
   *  and it's why the Active list never emptied. */
  async function handleOpenBooking() {
    if (!appointmentId || !onOpenAppointment) return;
    if (!notif.is_read) {
      // Fire and forget: failing to flip a read flag must not block navigation to the booking.
      markNotificationRead(notif.id).catch(() => {});
      onDismiss?.(notif.id);
    }
    onOpenAppointment(appointmentId);
  }
  // notif.is_read is FALSE for anything in the pending list (this card is reused there
  // for general/system notifs) and TRUE for the Past tab. Dimming (nc-read) belongs only
  // to the latter — a brand-new unread notification should never look like old history.
  const isUnread = !notif.is_read;

  return (
    <div className={`nc-card ${isUnread ? 'nc-unread' : 'nc-read'}`}>
      <div
        className="nc-card-header"
        onClick={isApproval ? handleExpand : canOpenBooking ? handleOpenBooking : undefined}
        style={isApproval || canOpenBooking ? { cursor: 'pointer' } : {}}
      >
        <div className={`nc-card-icon ${isApproval ? 'nc-icon-past' : ''}`}>
          {isApproval ? <AlertCircle size={14} /> : <Bell size={14} />}
        </div>
        <div className="nc-card-meta">
          <span className="nc-card-title">{notif.title}</span>
          <span className="nc-card-time">{timeAgo(notif.created_at)}</span>
        </div>
        {onDismiss && (
          <button
            className="nc-close-btn"
            onClick={handleDismiss}
            disabled={dismissing}
            aria-label="Dismiss notification"
            style={{ flexShrink: 0 }}
          >
            {dismissing ? <Loader2 size={13} className="auth-spinner" /> : <X size={14} />}
          </button>
        )}
        {isApproval && (
          <ChevronRight
            size={14}
            style={{ color: 'var(--text-tertiary)', transform: expanded ? 'rotate(90deg)' : 'none', transition: 'transform 0.2s', flexShrink: 0 }}
          />
        )}
        {!isApproval && canOpenBooking && (
          <ChevronRight size={14} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
        )}
      </div>

      {notif.message && !isApproval && (
        <p className="nc-meta-text">{notif.message}</p>
      )}

      {/* An explicit affordance as well as the clickable header: on a card whose body is two
          lines of prose, "the whole row is tappable" is not discoverable on a phone. */}
      {!isApproval && (canOpenBooking || isOverdueAlert) && (
        <div className="nc-card-foot" style={{ marginTop: '0.5rem' }}>
          {canOpenBooking && (
            <button className="nc-view-diff-btn" onClick={handleOpenBooking}>
              View booking
              <ChevronRight size={13} />
            </button>
          )}
          {/* Overdue alerts auto-clear once the booking is given an outcome (arrived,
              no-show, cancelled, completed) — see migration 022. This is for the case where
              staff already know the answer without opening the sheet (e.g. they saw the
              customer walk out) and just want the alert gone without a trip through the
              booking sheet. */}
          {isOverdueAlert && onDismiss && (
            <button
              className="nc-btn"
              onClick={handleDismiss}
              disabled={dismissing}
              style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)', borderColor: 'var(--border-color)' }}
            >
              {dismissing ? <Loader2 size={13} className="auth-spinner" /> : null}
              Ignore
            </button>
          )}
        </div>
      )}

      {/* Expanded resolved request details */}
      {isApproval && expanded && (
        <div className="nc-past-detail">
          {loadingRequest ? (
            <div className="nc-loader"><Loader2 size={14} className="auth-spinner" /></div>
          ) : request ? (
            <>
              <div className="nc-approval-by" style={{ marginBottom: '0.375rem' }}>
                <span className={`nc-type-badge nc-type-${reqType.toLowerCase()}`}>{reqType}</span>
                <span>By <strong>{request.requester?.full_name ?? 'Staff'}</strong></span>
                <span className="nc-sep">·</span>
                <span>#{request.invoice_id.split('-')[0].toUpperCase()}</span>
              </div>
              <div className="nc-reason" style={{ marginBottom: '0.5rem' }}>"{request.reason}"</div>

              <div className={`nc-resolved-banner ${request.status === 'APPROVED' ? 'nc-resolved-approved' : 'nc-resolved-rejected'}`}>
                {request.status === 'APPROVED' ? <CheckCircle size={13} /> : <XCircle size={13} />}
                <span>
                  {request.status === 'APPROVED' ? 'Approved' : 'Rejected'}
                  {request.reviewer?.full_name ? ` by ${request.reviewer.full_name}` : ''}
                  {request.reviewed_at ? ` · ${timeAgo(request.reviewed_at)}` : ''}
                </span>
              </div>

              {request.type !== 'EDIT' && (
                <p className="nc-meta-text" style={{ marginTop: '0.375rem' }}>
                  {request.type === 'VOID' ? 'Invoice void' : 'Invoice refund'}
                  {request.status === 'APPROVED' ? ' was applied.' : ' was rejected.'}
                </p>
              )}
            </>
          ) : (
            <p className="nc-meta-text">Details unavailable</p>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────

type Tab = 'pending' | 'past';

export default function NotificationCentre({ onClose, onUnreadChange, onOpenAppointment }: Props) {
  const { user, workspace } = useAuth();
  const { showToast } = useToast();
  const role = workspace?.role ?? '';
  const orgId = workspace?.orgId ?? '';
  const branchId = workspace?.branchId ?? null;

  // Ownership determines who can approve/reject:
  // Owner: all request types. Manager: only EDIT. Staff/Apprentice: cannot act.
  const isOwner = role === 'OWNER';
  const isManager = role === 'MANAGER';

  const [tab, setTab] = useState<Tab>('pending');
  const [pending, setPending] = useState<AppNotification[]>([]);
  const [loadingPending, setLoadingPending] = useState(true);
  const [past, setPast] = useState<AppNotification[]>([]);
  const [loadingPast, setLoadingPast] = useState(false);
  const [pastLoaded, setPastLoaded] = useState(false);

  // ── Fetch helpers ─────────────────────────────────────────────────────────

  const buildQuery = useCallback((isReadFilter: boolean) => {
    // All roles always filter by their own user_id first (RLS already handles org isolation).
    // The RLS policy on app_notifications ensures org_id isolation, so we only
    // need to add frontend filters for the unread/read split and category.
    //
    // RLS rules (from DB):
    //   user_id = auth.uid()   ← direct messages
    //   user_id IS NULL + branch_id matches  ← branch blast (now deprecated, user_id is NOT NULL per migration)
    //   user_id IS NULL + branch_id IS NULL  ← org-wide blast (now deprecated)
    // Post-migration: every notification has user_id set, so we just filter by user_id.
    // RLS already handles org_id check → safe to query simply.
    return supabase
      .from('app_notifications')
      .select('id, category, title, message, action_data, is_read, created_at')
      .eq('user_id', user?.id ?? '')
      .eq('is_read', isReadFilter)
      .order('created_at', { ascending: false });
  }, [user?.id, orgId, branchId, role]);

  const loadPending = useCallback(async () => {
    if (!user) return;
    setLoadingPending(true);
    const { data, error } = await buildQuery(false).limit(50);
    if (error) showToast('Failed to load notifications', 'error');
    else setPending((data ?? []) as AppNotification[]);
    setLoadingPending(false);
  }, [user, buildQuery]);

  const loadPast = useCallback(async () => {
    if (!user || pastLoaded) return;
    setLoadingPast(true);
    const { data, error } = await buildQuery(true).limit(100);
    if (error) showToast('Failed to load history', 'error');
    else {
      setPast((data ?? []) as AppNotification[]);
      setPastLoaded(true);
    }
    setLoadingPast(false);
  }, [user, pastLoaded, buildQuery]);

  useEffect(() => { loadPending(); }, [loadPending]);
  useEffect(() => { if (tab === 'past') loadPast(); }, [tab, loadPast]);

  // Bubble unread count to parent (Dashboard bell badge). Every item in `pending` is
  // unread by construction (buildQuery(false)), so this is just its length — no
  // per-category exclusion. See Dashboard.tsx for why "New Appointment Booked" is no
  // longer carved out here.
  useEffect(() => {
    onUnreadChange?.(pending.length);
  }, [pending, onUnreadChange]);

  // Real-time: new notifications land instantly
  useEffect(() => {
    if (!user) return;
    const unsub = subscribeToNotifications(user.id, newNotif => {
      setPending(prev => [newNotif as AppNotification, ...prev]);
    }, 'panel');
    return unsub;
  }, [user]);

  // When a request is resolved: move from pending to past list
  function handleMovedToPast(notifId: string, _finalStatus: 'APPROVED' | 'REJECTED') {
    const moved = pending.find(n => n.id === notifId);
    setPending(prev => prev.filter(n => n.id !== notifId));
    if (moved) {
      setPast(prev => [{ ...moved, is_read: true }, ...prev]);
    }
  }

  // Dismissing a general/system notification (e.g. "New Appointment Booked") or an
  // approval request the viewer can see but not act on (Staff/Apprentice) — both were
  // previously stuck unread forever, since is_read only ever flipped as a side effect
  // of approving/rejecting.
  function handleDismissGeneral(notifId: string) {
    const moved = pending.find(n => n.id === notifId);
    setPending(prev => prev.filter(n => n.id !== notifId));
    if (moved) {
      setPast(prev => [{ ...moved, is_read: true }, ...prev]);
    }
  }

  /** Close the panel and hand the booking to the parent, which owns the detail sheet. */
  function handleOpenAppointment(appointmentId: string) {
    onOpenAppointment?.(appointmentId);
    onClose();
  }

  /**
   * Clear the whole Active list in one action.
   *
   * The panel previously had NO way to mark anything read except approving/rejecting a
   * request or tapping each item's X individually. For a "New Appointment Booked" — which
   * needs no action at all — that meant per-item busywork, and it's why the badge never
   * reached zero. Approval requests are deliberately excluded: they represent real pending
   * decisions, and letting a bulk action clear them would hide work rather than finish it.
   */
  const [markingAll, setMarkingAll] = useState(false);

  async function handleMarkAllRead() {
    if (markingAll || !user) return;
    const clearable = pending.filter(n => n.category !== 'APPROVAL_REQUEST');
    if (clearable.length === 0) return;

    setMarkingAll(true);
    try {
      const ids = clearable.map(n => n.id);
      const { error } = await supabase
        .from('app_notifications')
        .update({ is_read: true })
        .in('id', ids);

      if (error) throw error;

      setPending(prev => prev.filter(n => n.category === 'APPROVAL_REQUEST'));
      setPast(prev => [...clearable.map(n => ({ ...n, is_read: true })), ...prev]);
    } catch {
      showToast('Could not clear notifications', 'error');
    } finally {
      setMarkingAll(false);
    }
  }

  // Can the current user approve a given notification?
  function canActOnNotif(notif: AppNotification): boolean {
    // APPROVAL_REQUEST: owner can always act, manager can only act on EDIT type
    // We don't have the type here without loading the request, so we allow managers
    // to see the card and let the ApprovalCard component gate by type on the actual request.
    if (notif.category !== 'APPROVAL_REQUEST') return false;
    return isOwner || isManager;
  }

  // Partition pending: approval cards vs general info
  const pendingApprovals = pending.filter(n => n.category === 'APPROVAL_REQUEST');
  const pendingGeneral = pending.filter(n => n.category !== 'APPROVAL_REQUEST');

  return createPortal(
    <div className="nc-overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="nc-panel animate-slide-up" onClick={e => e.stopPropagation()}>
        <div className="nc-handle" />

        {/* Header */}
        <div className="nc-header">
          <div className="nc-header-left">
            <h3 className="nc-title">Notifications</h3>
            {pending.length > 0 && <span className="nc-badge">{pending.length}</span>}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
            {tab === 'pending' && pendingGeneral.length > 0 && (
              <button
                className="nc-mark-all-btn"
                onClick={handleMarkAllRead}
                disabled={markingAll}
              >
                {markingAll ? <Loader2 size={13} className="auth-spinner" /> : 'Clear all'}
              </button>
            )}
            <button className="nc-close-btn" onClick={onClose}><X size={18} /></button>
          </div>
        </div>

        {/* Tabs */}
        <div className="nc-tabs">
          <button
            className={`nc-tab ${tab === 'pending' ? 'nc-tab-active' : ''}`}
            onClick={() => setTab('pending')}
          >
            <AlertCircle size={14} />
            Active
            {pending.length > 0 && <span className="nc-tab-count">{pending.length}</span>}
          </button>
          <button
            className={`nc-tab ${tab === 'past' ? 'nc-tab-active' : ''}`}
            onClick={() => setTab('past')}
          >
            <Clock size={14} />
            Past
          </button>
        </div>

        {/* Body */}
        <div className="nc-body">
          {tab === 'pending' && (
            loadingPending ? (
              <div className="nc-loader-full"><Loader2 size={24} className="auth-spinner" /></div>
            ) : pending.length === 0 ? (
              <div className="nc-empty">
                <CheckCircle size={36} style={{ opacity: 0.2 }} />
                <p>All caught up</p>
                <span className="nc-empty-sub">No pending notifications</span>
              </div>
            ) : (
              <>
                {/* Approval requests first */}
                {pendingApprovals.length > 0 && (
                  <>
                    {(isOwner || isManager) && (
                      <div className="nc-section-label">Awaiting Your Action</div>
                    )}
                    {pendingApprovals.map(notif => (
                      <ApprovalCard
                        key={notif.id}
                        notif={notif}
                        canAct={canActOnNotif(notif)}
                        onMovedToPast={handleMovedToPast}
                        onDismiss={handleDismissGeneral}
                      />
                    ))}
                  </>
                )}

                {/* General notifications */}
                {pendingGeneral.length > 0 && (
                  <>
                    {pendingApprovals.length > 0 && <div className="nc-section-label" style={{ marginTop: '0.5rem' }}>Other</div>}
                    {pendingGeneral.map(notif => (
                      <PastCard
                        key={notif.id}
                        notif={notif}
                        onDismiss={handleDismissGeneral}
                        onOpenAppointment={handleOpenAppointment}
                      />
                    ))}
                  </>
                )}
              </>
            )
          )}

          {tab === 'past' && (
            loadingPast ? (
              <div className="nc-loader-full"><Loader2 size={24} className="auth-spinner" /></div>
            ) : past.length === 0 ? (
              <div className="nc-empty">
                <Bell size={36} style={{ opacity: 0.2 }} />
                <p>No history yet</p>
              </div>
            ) : (
              past.map(notif => (
                <PastCard key={notif.id} notif={notif} onOpenAppointment={handleOpenAppointment} />
              ))
            )
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
