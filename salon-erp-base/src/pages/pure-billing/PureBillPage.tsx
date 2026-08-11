import { useState, useEffect, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowLeft, Plus, Minus, Check, X, Search, IndianRupee, Split, Trash2, AlertCircle,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import {
  computeTotals, buildPaymentRows, buildLinePayload, splitIsBalanced, splitTotal, round2,
  type BillLine, type PaymentMethod,
} from '../../lib/billing';
import './pure-billing.css';

/**
 * The Counter POS. Pick services, take payment, charge.
 *
 * ── WHAT ISN'T HERE IS THE PRODUCT ───────────────────────────────────────────────────────
 *
 * No customer search, no phone number, no name, no birthday, no gender, no retention note, no
 * callback date, no offer banner, no WhatsApp receipt, no rebook sheet, no draft. The whole
 * proposition of this plan is that a salon which has no time to run marketing shouldn't have to
 * walk past marketing fields to take ₹300 for a haircut.
 *
 * `invoices.customer_id` is left NULL, which the column has always allowed. In particular
 * `upsert_walkin_customer()` is never called — it RAISEs on anything that isn't a 10-digit
 * phone number (migration 018:126), so any accidental use of it here would be a hard failure at
 * the moment of charging.
 *
 * ── ONE CALL, NOT FOUR ───────────────────────────────────────────────────────────────────
 *
 * Charging goes through create_walkin_bill (migration 029): invoice, line items and payments in
 * one transaction. The existing screen makes four unprotected requests, so a phone that drops
 * signal midway leaves a bill with a total and no services. The RPC also computes the totals
 * itself and refuses the bill unless the payments balance — this component's arithmetic exists
 * to make the button label agree with the server, not to be believed.
 */

interface CatalogItem {
  id: string;
  name: string;
  default_price: number;
  default_commission_percent: number | null;
}

interface StaffOption {
  userId: string;
  name: string;
}

interface SplitRow {
  key: string;
  method: PaymentMethod;
  amount: number;
}

let splitKeySeq = 0;
const nextSplitKey = () => `split-${++splitKeySeq}`;

export default function PureBillPage() {
  const navigate = useNavigate();
  const { workspace, user } = useAuth();

  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [staff, setStaff] = useState<StaffOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');

  const [lines, setLines] = useState<BillLine[]>([]);
  const [discount, setDiscount] = useState('');
  const [method, setMethod] = useState<PaymentMethod>('UPI');
  const [split, setSplit] = useState<SplitRow[] | null>(null);

  const [customName, setCustomName] = useState('');
  const [customPrice, setCustomPrice] = useState('');
  const [showCustom, setShowCustom] = useState(false);

  const [charging, setCharging] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<{ total: number } | null>(null);

  const hasWallet = !!workspace?.enableWallets;
  const methods: PaymentMethod[] = hasWallet ? ['UPI', 'CASH', 'CARD', 'WALLET'] : ['UPI', 'CASH', 'CARD'];

  /* ── Catalog & staff ──────────────────────────────────────────────────────────────── */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!workspace?.orgId) return;

      // default_commission_percent is selected here and NOT in NewWalkInPage (:379). That
      // omission is why commission_earned has been 0.00 on every bill ever raised.
      let q = supabase
        .from('catalog_items')
        .select('id, name, default_price, default_commission_percent')
        .eq('org_id', workspace.orgId)
        .eq('is_active', true)
        .eq('type', 'SERVICE')
        .order('name');

      if (workspace.branchId) {
        q = q.or(`branch_id.eq.${workspace.branchId},branch_id.is.null`);
      }

      const [catRes, staffRes] = await Promise.all([
        q,
        supabase
          .from('memberships')
          .select('user_id, users(full_name)')
          .eq('org_id', workspace.orgId)
          .eq('is_active', true),
      ]);

      if (cancelled) return;

      setCatalog((catRes.data ?? []) as CatalogItem[]);
      setStaff(((staffRes.data ?? []) as unknown as {
        user_id: string; users: { full_name: string } | null;
      }[]).map(m => ({ userId: m.user_id, name: m.users?.full_name || 'Unnamed' })));
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [workspace?.orgId, workspace?.branchId]);

  /* ── Derived ──────────────────────────────────────────────────────────────────────── */
  const totals = useMemo(() => computeTotals(lines, discount), [lines, discount]);
  const balanced = split ? splitIsBalanced(split, totals.total) : true;
  const splitSum = split ? splitTotal(split) : 0;

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return catalog;
    return catalog.filter(c => c.name.toLowerCase().includes(needle));
  }, [catalog, search]);

  /** How many of this catalog item are on the bill — drives the stepper on each tile. */
  const countOf = useCallback(
    (catalogItemId: string) => lines.filter(l => l.catalogItemId === catalogItemId).length,
    [lines]
  );

  /* ── Line editing ─────────────────────────────────────────────────────────────────── */
  function addCatalogItem(item: CatalogItem) {
    setLines(prev => [...prev, {
      id: crypto.randomUUID(),
      name: item.name,
      price: Number(item.default_price),
      quantity: 1,
      catalogItemId: item.id,
      staffId: user?.id ?? '',
      commissionPercent: Number(item.default_commission_percent ?? 0),
    }]);
  }

  /** Removes the LAST matching line, so tapping − undoes the most recent tap rather than
   *  removing a line whose price was since edited. */
  function removeOneCatalogItem(catalogItemId: string) {
    setLines(prev => {
      const idx = [...prev].reverse().findIndex(l => l.catalogItemId === catalogItemId);
      if (idx === -1) return prev;
      const realIdx = prev.length - 1 - idx;
      return prev.filter((_, i) => i !== realIdx);
    });
  }

  function addCustomLine() {
    const name = customName.trim();
    const price = parseFloat(customPrice);
    if (!name || !Number.isFinite(price) || price < 0) return;
    setLines(prev => [...prev, {
      id: crypto.randomUUID(),
      name,
      price: round2(price),
      quantity: 1,
      catalogItemId: null,
      staffId: user?.id ?? '',
    }]);
    setCustomName('');
    setCustomPrice('');
    setShowCustom(false);
  }

  /* ── Split payment ────────────────────────────────────────────────────────────────── */
  function toggleSplit() {
    setSplit(prev => {
      if (prev) return null;
      // Seeded with the whole total on the currently-selected method, so switching to split
      // starts balanced instead of immediately blocking the charge button.
      return [{ key: nextSplitKey(), method, amount: totals.total }];
    });
  }

  function addSplitRow() {
    setSplit(prev => {
      const rows = prev ?? [];
      const used = rows.map(r => r.method);
      const available = methods.find(m => !used.includes(m)) ?? 'CASH';
      const remaining = round2(Math.max(0, totals.total - splitTotal(rows)));
      return [...rows, { key: nextSplitKey(), method: available, amount: remaining }];
    });
  }

  /* ── Charge ───────────────────────────────────────────────────────────────────────── */
  async function handleCharge() {
    if (!workspace?.orgId || !workspace?.branchId || !user?.id) {
      setError('Sign in again to take payment.');
      return;
    }
    if (lines.length === 0) return;
    if (split && !balanced) return;

    setCharging(true);
    setError('');

    // Generated here, not by the server: if the response is lost, the retry carries the same id
    // and create_walkin_bill returns "already done" instead of charging twice.
    const invoiceId = crypto.randomUUID();

    const { data, error: rpcError } = await supabase.rpc('create_walkin_bill', {
      p_invoice_id: invoiceId,
      p_lines: buildLinePayload(lines, user.id),
      p_payments: buildPaymentRows(totals.total, method, split),
      p_discount_amount: totals.discount,
      p_customer_id: null,   // Counter never records a customer. That is the plan.
    });

    setCharging(false);

    if (rpcError) {
      console.error('create_walkin_bill failed:', rpcError);
      // The RPC's messages are written for a salon owner (see migration 029), so surface it
      // rather than replacing it with something vaguer.
      setError(rpcError.message?.replace(/^[A-Z ]+:\s*/, '') || 'Could not take payment. Try again.');
      return;
    }

    setDone({ total: (data as { total_amount?: number })?.total_amount ?? totals.total });
  }

  /* ── Done ─────────────────────────────────────────────────────────────────────────── */
  if (done) {
    return (
      <div className="pb-done">
        <div className="pb-done-tick"><Check size={40} /></div>
        <div className="pb-done-amount">₹{done.total.toLocaleString('en-IN')}</div>
        <div className="pb-done-label">Paid</div>
        <div className="pb-done-actions">
          <button
            type="button"
            className="pb-done-primary"
            onClick={() => {
              setDone(null);
              setLines([]);
              setDiscount('');
              setSplit(null);
              setSearch('');
            }}
          >
            Next bill
          </button>
          <button type="button" className="pb-done-secondary" onClick={() => navigate('/')}>
            Done
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="pb">
      <header className="pb-header">
        <button type="button" className="pb-back" onClick={() => navigate('/')} aria-label="Cancel">
          <ArrowLeft size={20} />
        </button>
        <h1 className="pb-title">New bill</h1>
      </header>

      <div className="pb-body">
        <div className="pb-search">
          <Search size={17} className="pb-search-icon" />
          <input
            className="pb-search-input"
            placeholder="Find a service"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          {search && (
            <button type="button" className="pb-search-clear" onClick={() => setSearch('')} aria-label="Clear">
              <X size={15} />
            </button>
          )}
        </div>

        {loading ? (
          <div className="pb-grid">
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="pb-tile pb-tile-skeleton"><span className="skeleton-pulse" /></div>
            ))}
          </div>
        ) : catalog.length === 0 ? (
          <div className="pb-empty">
            <AlertCircle size={22} />
            <div className="pb-empty-title">No services yet</div>
            <div className="pb-empty-text">
              Add your price list in More → Services &amp; prices, then come back here.
            </div>
          </div>
        ) : (
          <div className="pb-grid">
            {filtered.map(item => {
              const n = countOf(item.id);
              return (
                <div key={item.id} className={`pb-tile ${n > 0 ? 'pb-tile-on' : ''}`}>
                  <button type="button" className="pb-tile-main" onClick={() => addCatalogItem(item)}>
                    <span className="pb-tile-name">{item.name}</span>
                    <span className="pb-tile-price">₹{Number(item.default_price).toLocaleString('en-IN')}</span>
                  </button>
                  {n > 0 && (
                    <div className="pb-tile-stepper">
                      <button type="button" onClick={() => removeOneCatalogItem(item.id)} aria-label={`One less ${item.name}`}>
                        <Minus size={14} />
                      </button>
                      <span className="pb-tile-count">{n}</span>
                      <button type="button" onClick={() => addCatalogItem(item)} aria-label={`One more ${item.name}`}>
                        <Plus size={14} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Something not on the price list — a one-off, without making them leave the bill to
            create a catalog entry they'll never use again. */}
        {showCustom ? (
          <div className="pb-custom">
            <input
              className="pb-custom-name"
              placeholder="What was it?"
              value={customName}
              onChange={e => setCustomName(e.target.value)}
              autoFocus
            />
            <div className="pb-custom-price-wrap">
              <span className="pb-prefix">₹</span>
              <input
                className="pb-custom-price"
                type="number"
                inputMode="numeric"
                min={0}
                placeholder="0"
                value={customPrice}
                onChange={e => setCustomPrice(e.target.value)}
              />
            </div>
            <button type="button" className="pb-custom-add" onClick={addCustomLine}>Add</button>
            <button type="button" className="pb-custom-cancel" onClick={() => setShowCustom(false)} aria-label="Cancel">
              <X size={16} />
            </button>
          </div>
        ) : (
          <button type="button" className="pb-custom-open" onClick={() => setShowCustom(true)}>
            <Plus size={15} /> Something else
          </button>
        )}

        {/* The bill so far. Only rendered once there's something on it — an empty list with
            headings is just noise on a small screen. */}
        {lines.length > 0 && (
          <div className="pb-lines">
            <div className="pb-lines-head">On this bill</div>
            {lines.map(line => (
              <div className="pb-line" key={line.id}>
                <div className="pb-line-name">{line.name}</div>

                <select
                  className="pb-line-staff"
                  value={line.staffId}
                  onChange={e => setLines(prev => prev.map(l => l.id === line.id ? { ...l, staffId: e.target.value } : l))}
                  aria-label={`Who did ${line.name}`}
                >
                  {staff.map(s => <option key={s.userId} value={s.userId}>{s.name}</option>)}
                </select>

                <div className="pb-line-price-wrap">
                  <span className="pb-prefix">₹</span>
                  <input
                    className="pb-line-price"
                    type="number"
                    inputMode="numeric"
                    min={0}
                    value={line.price}
                    onChange={e => {
                      const v = parseFloat(e.target.value);
                      setLines(prev => prev.map(l => l.id === line.id
                        ? { ...l, price: Number.isFinite(v) ? v : 0 } : l));
                    }}
                    aria-label={`Price for ${line.name}`}
                  />
                </div>

                <button
                  type="button"
                  className="pb-line-remove"
                  onClick={() => setLines(prev => prev.filter(l => l.id !== line.id))}
                  aria-label={`Remove ${line.name}`}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            ))}

            <div className="pb-discount">
              <label htmlFor="pb-disc">Discount</label>
              <div className="pb-line-price-wrap">
                <span className="pb-prefix">₹</span>
                <input
                  id="pb-disc"
                  className="pb-line-price"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  placeholder="0"
                  value={discount}
                  onChange={e => setDiscount(e.target.value)}
                />
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ── Pay bar ─────────────────────────────────────────────────────────────────── */}
      <div className="pb-pay">
        {error && (
          <div className="pb-error"><AlertCircle size={15} /><span>{error}</span></div>
        )}

        {!split ? (
          <div className="pb-methods">
            {methods.map(m => (
              <button
                key={m}
                type="button"
                className={`pb-method ${method === m ? 'pb-method-on' : ''}`}
                onClick={() => setMethod(m)}
              >
                {m === 'CASH' ? 'Cash' : m === 'UPI' ? 'UPI' : m === 'CARD' ? 'Card' : 'Wallet'}
              </button>
            ))}
            <button type="button" className="pb-method pb-method-split" onClick={toggleSplit} aria-label="Split payment">
              <Split size={15} />
            </button>
          </div>
        ) : (
          <div className="pb-split">
            {split.map(row => (
              <div className="pb-split-row" key={row.key}>
                <select
                  className="pb-split-method"
                  value={row.method}
                  onChange={e => setSplit(prev => (prev ?? []).map(r => r.key === row.key
                    ? { ...r, method: e.target.value as PaymentMethod } : r))}
                >
                  {methods.map(m => <option key={m} value={m}>{m}</option>)}
                </select>
                <div className="pb-line-price-wrap">
                  <span className="pb-prefix">₹</span>
                  <input
                    className="pb-line-price"
                    type="number"
                    inputMode="numeric"
                    min={0}
                    value={row.amount}
                    onChange={e => {
                      const v = parseFloat(e.target.value);
                      setSplit(prev => (prev ?? []).map(r => r.key === row.key
                        ? { ...r, amount: Number.isFinite(v) ? v : 0 } : r));
                    }}
                  />
                </div>
                <button
                  type="button"
                  className="pb-line-remove"
                  onClick={() => setSplit(prev => {
                    const next = (prev ?? []).filter(r => r.key !== row.key);
                    return next.length === 0 ? null : next;
                  })}
                  aria-label="Remove this payment"
                >
                  <Trash2 size={15} />
                </button>
              </div>
            ))}
            <div className="pb-split-foot">
              <button type="button" className="pb-split-add" onClick={addSplitRow}>
                <Plus size={14} /> Another method
              </button>
              {!balanced && (
                <span className="pb-split-delta">
                  {splitSum < totals.total
                    ? `₹${round2(totals.total - splitSum).toLocaleString('en-IN')} short`
                    : `₹${round2(splitSum - totals.total).toLocaleString('en-IN')} over`}
                </span>
              )}
              <button type="button" className="pb-split-off" onClick={toggleSplit}>One method</button>
            </div>
          </div>
        )}

        <button
          type="button"
          className="pb-charge"
          disabled={charging || lines.length === 0 || (!!split && !balanced)}
          onClick={handleCharge}
        >
          <IndianRupee size={18} />
          <span>
            {charging
              ? 'Taking payment…'
              : lines.length === 0
                ? 'Add a service'
                : `Charge ₹${totals.total.toLocaleString('en-IN')}`}
          </span>
        </button>

        {totals.discount > 0 && (
          <div className="pb-pay-sub">
            ₹{totals.subtotal.toLocaleString('en-IN')} less ₹{totals.discount.toLocaleString('en-IN')} discount
          </div>
        )}
      </div>
    </div>
  );
}
