import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X, Loader2, FilePen, AlertTriangle, RotateCcw, CheckCircle2, XCircle, Clock } from 'lucide-react';
import { fetchInvoiceHistory, type InvoiceEditRequest } from '../services/invoiceEditService';
import './InvoiceHistoryModal.css';

interface Props {
  invoiceId: string;
  invoiceCustomerName: string;
  onClose: () => void;
}

function formatINR(v: number) {
  return v.toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) +
    ' at ' + new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
}

const TYPE_CONFIG = {
  EDIT: { label: 'Edit', icon: FilePen, colorClass: 'ihm-type-edit' },
  VOID: { label: 'Void', icon: AlertTriangle, colorClass: 'ihm-type-void' },
  REFUND: { label: 'Refund', icon: RotateCcw, colorClass: 'ihm-type-refund' },
};

const STATUS_CONFIG = {
  PENDING: { label: 'Pending', icon: Clock, colorClass: 'ihm-status-pending' },
  APPROVED: { label: 'Approved', icon: CheckCircle2, colorClass: 'ihm-status-approved' },
  REJECTED: { label: 'Rejected', icon: XCircle, colorClass: 'ihm-status-rejected' },
};

function HistoryEntry({ req }: { req: InvoiceEditRequest }) {
  const [expanded, setExpanded] = useState(false);
  const typeCfg = TYPE_CONFIG[req.type] ?? TYPE_CONFIG.EDIT;
  const statusCfg = STATUS_CONFIG[req.status] ?? STATUS_CONFIG.PENDING;
  const TypeIcon = typeCfg.icon;
  const StatusIcon = statusCfg.icon;

  const changes = req.proposed_changes as any;
  const prev = req.previous_state as any;

  function renderDiff() {
    if (req.type === 'VOID') {
      return (
        <div className="ihm-status-transition">
          <span className="ihm-chip ihm-chip-completed">COMPLETED</span>
          <span className="ihm-arrow">→</span>
          <span className="ihm-chip ihm-chip-cancelled">CANCELLED</span>
        </div>
      );
    }
    if (req.type === 'REFUND') {
      return (
        <div className="ihm-status-transition">
          <span className="ihm-chip ihm-chip-completed">COMPLETED</span>
          <span className="ihm-arrow">→</span>
          <span className="ihm-chip ihm-chip-refunded">REFUNDED</span>
        </div>
      );
    }

    // EDIT — show what changed
    const lines: string[] = [];
    const prevTotals = prev?.invoice_totals ?? prev;
    const newTotals = changes?.invoice_totals;

    if (newTotals && prevTotals) {
      if (Number(newTotals.total_amount) !== Number(prevTotals.total_amount)) {
        lines.push(`Total: ₹${formatINR(Number(prevTotals.total_amount))} → ₹${formatINR(Number(newTotals.total_amount))}`);
      }
      if (Number(newTotals.discount_amount) !== Number(prevTotals.discount_amount)) {
        lines.push(`Discount: ₹${formatINR(Number(prevTotals.discount_amount))} → ₹${formatINR(Number(newTotals.discount_amount))}`);
      }
      if (Number(newTotals.subtotal_amount) !== Number(prevTotals.subtotal_amount)) {
        lines.push(`Subtotal: ₹${formatINR(Number(prevTotals.subtotal_amount))} → ₹${formatINR(Number(newTotals.subtotal_amount))}`);
      }
    }

    const prevItems: any[] = prev?.line_items ?? [];
    const newItems: any[] = changes?.line_items ?? [];

    prevItems.forEach(pi => {
      const match = newItems.find(ni => ni.item_name === pi.item_name);
      if (!match) {
        lines.push(`Removed: ${pi.item_name}`);
      } else if (Number(match.unit_price) !== Number(pi.unit_price)) {
        lines.push(`${pi.item_name}: ₹${formatINR(Number(pi.unit_price))} → ₹${formatINR(Number(match.unit_price))}`);
      }
    });
    newItems.forEach(ni => {
      if (!prevItems.find(pi => pi.item_name === ni.item_name)) {
        lines.push(`Added: ${ni.item_name} (₹${formatINR(Number(ni.unit_price))})`);
      }
    });

    const prevPayments: any[] = prev?.payments ?? [];
    const newPayments: any[] = changes?.payments ?? [];
    if (JSON.stringify(prevPayments.map((p: any) => ({ m: p.payment_method, a: Number(p.amount) })))
        !== JSON.stringify(newPayments.map((p: any) => ({ m: p.payment_method, a: Number(p.amount) })))) {
      const pStr = newPayments.map((p: any) => `${p.payment_method} ₹${formatINR(Number(p.amount))}`).join(', ');
      lines.push(`Payments updated → ${pStr}`);
    }

    if (lines.length === 0) return <p className="ihm-no-diff">No detailed diff available.</p>;

    return (
      <div className="ihm-diff-list">
        {lines.map((l, i) => (
          <div key={i} className="ihm-diff-line">
            <span className="ihm-diff-bullet">•</span>
            <span>{l}</span>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="ihm-entry">
      {/* Main row */}
      <div className="ihm-entry-top" onClick={() => setExpanded(x => !x)}>
        <div className={`ihm-type-icon ${typeCfg.colorClass}`}>
          <TypeIcon size={15} />
        </div>
        <div className="ihm-entry-info">
          <div className="ihm-entry-header">
            <span className="ihm-entry-type">{typeCfg.label} Request</span>
            <span className={`ihm-status-badge ${statusCfg.colorClass}`}>
              <StatusIcon size={11} />
              {statusCfg.label}
            </span>
          </div>
          <div className="ihm-entry-meta">
            By <strong>{req.requester?.full_name ?? 'Unknown'}</strong> · {formatDate(req.created_at)}
          </div>
        </div>
        <span className="ihm-chevron">{expanded ? '▲' : '▼'}</span>
      </div>

      {/* Expanded body */}
      {expanded && (
        <div className="ihm-entry-body">
          <div className="ihm-section-label">Reason</div>
          <p className="ihm-reason-text">"{req.reason}"</p>

          <div className="ihm-section-label">Changes Requested</div>
          {renderDiff()}

          {req.status !== 'PENDING' && (
            <div className={`ihm-resolved-banner ${req.status === 'APPROVED' ? 'ihm-resolved-approved' : 'ihm-resolved-rejected'}`}>
              <StatusIcon size={14} />
              <span>
                {req.status === 'APPROVED' ? 'Approved' : 'Rejected'} by{' '}
                <strong>{req.reviewer?.full_name ?? 'Unknown'}</strong>
                {req.reviewed_at ? ` · ${formatDate(req.reviewed_at)}` : ''}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function InvoiceHistoryModal({ invoiceId, invoiceCustomerName, onClose }: Props) {
  const [history, setHistory] = useState<InvoiceEditRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    fetchInvoiceHistory(invoiceId)
      .then(setHistory)
      .catch(() => setError('Failed to load history.'))
      .finally(() => setLoading(false));
  }, [invoiceId]);

  return createPortal(
    <div className="ihm-overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ihm-sheet animate-slide-up" onClick={e => e.stopPropagation()}>
        <div className="ihm-handle" />

        <div className="ihm-header">
          <div>
            <h3 className="ihm-title">Edit History</h3>
            <p className="ihm-subtitle">{invoiceCustomerName} · #{invoiceId.split('-')[0].toUpperCase()}</p>
          </div>
          <button className="ihm-close-btn" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="ihm-body">
          {loading ? (
            <div className="ihm-loader">
              <Loader2 size={22} className="auth-spinner" />
              <span>Loading history...</span>
            </div>
          ) : error ? (
            <p className="ihm-error">{error}</p>
          ) : history.length === 0 ? (
            <div className="ihm-empty">
              <FilePen size={36} style={{ opacity: 0.2, margin: '0 auto 0.75rem' }} />
              <p>No edit history for this invoice.</p>
            </div>
          ) : (
            <div className="ihm-list">
              {history.map(req => (
                <HistoryEntry key={req.id} req={req} />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
