import { useState, useEffect, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowLeft, Plus, Minus, Check, X, Search, IndianRupee, Split, Trash2, AlertCircle, User,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import {
  computeTotals, buildPaymentRows, buildLinePayload, splitIsBalanced, splitTotal, round2,
  unattributedLines, totalGivenAway,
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
  category: string | null;
  /** NULL = use the branch default for this item's type (migration 032). */
  tax_rate_pct: number | null;
}

interface StaffOption {
  userId: string;
  name: string;
}

/**
 * The branch's own policy (migration 032's public.salon_settings).
 *
 * Absent row = defaults, which is deliberate: resolve_salon_settings() treats a branch that has
 * never opened the settings screen as one with defaults, so there is no "unconfigured" state for
 * this screen to handle either. Tax is OFF and discounts are ON out of the box, which is exactly
 * what every salon currently does.
 */
interface SalonSettings {
  discountsEnabled: boolean;
  taxEnabled: boolean;
  /** Rate for a service when the catalog row does not override it. */
  defaultTaxRateService: number;
}

const DEFAULT_SETTINGS: SalonSettings = {
  discountsEnabled: true,
  taxEnabled: false,
  defaultTaxRateService: 18,
};

/**
 * The tax already inside a tax-inclusive amount.
 *
 * DISPLAY ONLY. reapportion_invoice() (migration 032) is the authority and computes exactly this
 * per line, after discounts, from the rate snapshotted on the row. This exists so the counter can
 * see the carve-out before charging; the stored figure comes from the server.
 *
 * Inclusive means the customer pays the menu price and the tax is taken OUT of it — a ₹118
 * service at 18% is a ₹100 base plus ₹18 of tax, so `total_amount` never moves when tax is
 * switched on. That property is what let migration 032 ship without touching any of the four
 * invoice writers.
 */
function taxInsideOf(amountInclusive: number, ratePct: number): number {
  if (ratePct <= 0 || amountInclusive <= 0) return 0;
  return round2(amountInclusive - amountInclusive / (1 + ratePct / 100));
}

interface SplitRow {
  key: string;
  method: PaymentMethod;
  amount: number;
}

let splitKeySeq = 0;
const nextSplitKey = () => `split-${++splitKeySeq}`;

/**
 * Roughly how many tiles fit a phone without scrolling, and therefore the point at which a
 * search box starts earning its space rather than taking it.
 *
 * Derived, not guessed: pure-billing.css's grid is `repeat(auto-fill, minmax(9.5rem, 1fr))` with
 * a 0.6rem gap and 1rem of body padding either side. On a 390px viewport that is ~22.4rem of
 * usable width, which fits 2 columns (19.6rem) and not 3 (29.7rem). Vertically, 844px less the
 * header, the tabs and the 15rem reserved for the fixed pay bar leaves ~6 rows. 2 x 6 = 12, so
 * 14 gives a little headroom before the box appears.
 *
 * The only Counter-plan salon in production has 8 active services, so it never appears for them
 * — which is the point. A search box above eight tiles is furniture.
 */
const FITS_ON_SCREEN = 14;

/** How far back to look for "what this salon actually bills". Bounded so the query stays cheap
 *  and so a service they stopped offering months ago stops floating to the top. */
const RECENT_WINDOW_DAYS = 30;
const RECENT_SAMPLE = 200;

export default function PureBillPage() {
  const navigate = useNavigate();
  const { workspace, user } = useAuth();

  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [staff, setStaff] = useState<StaffOption[]>([]);
  const [settings, setSettings] = useState<SalonSettings>(DEFAULT_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  /** catalog_item_id → times billed recently. Orders the grid so the services this salon
   *  actually sells come first, instead of whatever happens to be alphabetically early. */
  const [recentCounts, setRecentCounts] = useState<Record<string, number>>({});
  const [category, setCategory] = useState<string>('');

  const [lines, setLines] = useState<BillLine[]>([]);
  const [discount, setDiscount] = useState('');
  const [method, setMethod] = useState<PaymentMethod>('UPI');
  const [split, setSplit] = useState<SplitRow[] | null>(null);

  const [customName, setCustomName] = useState('');
  const [customPrice, setCustomPrice] = useState('');
  const [showCustom, setShowCustom] = useState(false);

  const [charging, setCharging] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<{ total: number; tax: number } | null>(null);

  const hasWallet = !!workspace?.enableWallets;
  const methods: PaymentMethod[] = hasWallet ? ['UPI', 'CASH', 'CARD', 'WALLET'] : ['UPI', 'CASH', 'CARD'];

  /* ── Catalog & staff ──────────────────────────────────────────────────────────────── */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!workspace?.orgId) return;

      // default_commission_percent is deliberately NOT selected. It is 0.00 on every catalog
      // item in every salon and has no UI that writes it, so the commission it fed was always
      // 0 — migration 032 deprecated the column and create_walkin_bill no longer writes it.
      // `category` replaces it, to group the service picker (step 3).
      let q = supabase
        .from('catalog_items')
        .select('id, name, default_price, category, tax_rate_pct')
        .eq('org_id', workspace.orgId)
        .eq('is_active', true)
        .eq('type', 'SERVICE')
        .order('name');

      if (workspace.branchId) {
        q = q.or(`branch_id.eq.${workspace.branchId},branch_id.is.null`);
      }

      const [catRes, staffRes, setRes] = await Promise.all([
        q,
        // A front desk is not a stylist, so it must not be offered as one — commission
        // follows whoever performed the service, and a till performs nothing.
        // create_walkin_bill refuses it server-side via role_performs_services() (migration
        // 044); this only keeps it out of the dropdown. Note it filters RECEPTIONIST alone
        // and NOT owners: owners perform more line items than staff on this data.
        supabase
          .from('memberships')
          .select('user_id, users(full_name)')
          .eq('org_id', workspace.orgId)
          .eq('is_active', true)
          .neq('role', 'RECEPTIONIST'),
        // No row is the normal case, not an error — see SalonSettings. maybeSingle() rather than
        // single() so an absent row does not log a PostgREST 406 on every bill.
        workspace.branchId
          ? supabase
              .from('salon_settings')
              .select('discounts_enabled, tax_enabled, default_tax_rate_service')
              .eq('branch_id', workspace.branchId)
              .maybeSingle()
          : Promise.resolve({ data: null }),
      ]);

      if (cancelled) return;

      setCatalog((catRes.data ?? []) as CatalogItem[]);
      setStaff(((staffRes.data ?? []) as unknown as {
        user_id: string; users: { full_name: string } | null;
      }[]).map(m => ({ userId: m.user_id, name: m.users?.full_name || 'Unnamed' })));

      const s = (setRes as {
        data: {
          discounts_enabled: boolean;
          tax_enabled: boolean;
          default_tax_rate_service: number;
        } | null;
      }).data;
      setSettings(s
        ? {
            discountsEnabled: s.discounts_enabled,
            taxEnabled: s.tax_enabled,
            defaultTaxRateService: Number(s.default_tax_rate_service ?? 18),
          }
        : DEFAULT_SETTINGS);
      setLoading(false);

      // Ordering only, so it runs AFTER the grid is already usable and never blocks it. Any
      // failure leaves the alphabetical order alone — a worse-sorted grid is not worth a spinner,
      // and for a STAFF caller RLS narrows this to bills they raised, which is still useful.
      const since = new Date(Date.now() - RECENT_WINDOW_DAYS * 86400_000).toISOString();
      supabase
        .from('invoice_line_items')
        .select('catalog_item_id, created_at')
        .not('catalog_item_id', 'is', null)
        .gte('created_at', since)
        .order('created_at', { ascending: false })
        .limit(RECENT_SAMPLE)
        .then(({ data }) => {
          if (cancelled || !data) return;
          const counts: Record<string, number> = {};
          for (const row of data as { catalog_item_id: string }[]) {
            counts[row.catalog_item_id] = (counts[row.catalog_item_id] ?? 0) + 1;
          }
          setRecentCounts(counts);
        });
    })();
    return () => { cancelled = true; };
  }, [workspace?.orgId, workspace?.branchId]);

  /* ── Derived ──────────────────────────────────────────────────────────────────────── */
  const totals = useMemo(() => computeTotals(lines, discount), [lines, discount]);
  const balanced = split ? splitIsBalanced(split, totals.total) : true;
  const splitSum = split ? splitTotal(split) : 0;
  /** Lines with nobody assigned. Blocks the charge — the server refuses them too (032). */
  const unassigned = useMemo(() => unattributedLines(lines), [lines]);
  const givenAway = useMemo(() => totalGivenAway(lines, totals.discount), [lines, totals.discount]);
  const rateCardTotal = useMemo(
    () => round2(lines.reduce((s, l) => s + l.price * Math.max(1, l.quantity), 0)),
    [lines]
  );

  /**
   * Tax sitting inside the total, per line at that line's own rate.
   *
   * Summed per line rather than applied to the bill total, because services can be taxed at
   * different rates — and the bill-level discount is apportioned by line value on the server, so
   * this is the closest honest client-side preview. Zero whenever the owner has not enabled tax,
   * which is every salon today.
   */
  const taxInside = useMemo(() => {
    if (!settings.taxEnabled || lines.length === 0) return 0;
    const rateFor = (l: BillLine) => {
      const item = l.catalogItemId ? catalog.find(c => c.id === l.catalogItemId) : undefined;
      return Number(item?.tax_rate_pct ?? settings.defaultTaxRateService);
    };
    // Apportion the bill discount the same way reapportion_invoice() does — by line value — so
    // the preview and the stored figure agree rather than differing by the discount.
    const gross = lines.reduce((s, l) => {
      const g = l.price * Math.max(1, l.quantity);
      return s + g - Math.min(Math.max(l.discount || 0, 0), g);
    }, 0);
    if (gross <= 0) return 0;
    return round2(lines.reduce((sum, l) => {
      const g = l.price * Math.max(1, l.quantity);
      const net = g - Math.min(Math.max(l.discount || 0, 0), g);
      const afterBillDiscount = net - (totals.discount * net) / gross;
      return sum + taxInsideOf(afterBillDiscount, rateFor(l));
    }, 0));
  }, [settings.taxEnabled, settings.defaultTaxRateService, lines, catalog, totals.discount]);

  /** A search box is only worth its space once the grid outgrows the screen. See FITS_ON_SCREEN. */
  const showSearch = catalog.length > FITS_ON_SCREEN;

  /** Category tabs, likewise only once there is enough to be worth splitting — and only if the
   *  catalog is actually categorised. 72 of 153 items in production have no category, so tabs
   *  cannot be the only way to reach a service. */
  const categories = useMemo(() => {
    if (catalog.length <= FITS_ON_SCREEN) return [];
    const seen = new Set<string>();
    for (const c of catalog) if (c.category) seen.add(c.category);
    return seen.size > 1 ? [...seen].sort() : [];
  }, [catalog]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const rows = catalog.filter(c =>
      (!needle || c.name.toLowerCase().includes(needle)) &&
      (!category || c.category === category)
    );
    // Most-billed first, then alphabetical. Searching switches back to plain alphabetical: once
    // somebody has typed a name they are looking for that specific thing, and reordering the
    // matches by popularity just moves the target while they type.
    if (needle) return rows;
    return [...rows].sort((a, b) => {
      const diff = (recentCounts[b.id] ?? 0) - (recentCounts[a.id] ?? 0);
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    });
  }, [catalog, search, category, recentCounts]);

  /** How many of this catalog item are on the bill — drives the stepper on each tile. */
  const countOf = useCallback(
    (catalogItemId: string) => lines.filter(l => l.catalogItemId === catalogItemId).length,
    [lines]
  );

  /* ── Line editing ─────────────────────────────────────────────────────────────────── */
  /**
   * staffId starts EMPTY, not as the person billing.
   *
   * It used to be `user?.id ?? ''`, which credited every service to whoever held the phone
   * unless somebody noticed a 6.5rem-wide dropdown and changed it. Sayali's two staff have zero
   * recorded work month-to-date against seven billed lines because of this — so their pay, and
   * every "who did what" report, is wrong at source. A second tap is cheaper than a wrong wage.
   *
   * Repeat taps on the same tile add a line each, so the FIRST one asks and later ones inherit
   * what was already chosen for that service — you do not answer "who did this haircut?" four
   * times in a row.
   */
  function addCatalogItem(item: CatalogItem) {
    setLines(prev => {
      const sameService = prev.find(l => l.catalogItemId === item.id && l.staffId);
      return [...prev, {
        id: crypto.randomUUID(),
        name: item.name,
        price: Number(item.default_price),
        quantity: 1,
        catalogItemId: item.id,
        staffId: sameService?.staffId ?? '',
        discount: 0,
      }];
    });
  }

  /** Attribute every line on the bill to one person. The common case at a one-chair salon, and
   *  the fastest way out of a long bill where everything was done by the same stylist. */
  function setAllStaff(staffId: string) {
    if (!staffId) return;
    setLines(prev => prev.map(l => ({ ...l, staffId })));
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
      staffId: '',   // asked for, never assumed — see addCatalogItem
      discount: 0,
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
    if (unassigned.length > 0) return;   // the button is disabled; this is the belt to its braces
    if (split && !balanced) return;

    setCharging(true);
    setError('');

    // Generated here, not by the server: if the response is lost, the retry carries the same id
    // and create_walkin_bill returns "already done" instead of charging twice.
    const invoiceId = crypto.randomUUID();

    const { data, error: rpcError } = await supabase.rpc('create_walkin_bill', {
      p_invoice_id: invoiceId,
      p_lines: buildLinePayload(lines),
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

    setDone({
      total: (data as { total_amount?: number })?.total_amount ?? totals.total,
      // The RPC does not return tax — the reapportion trigger writes it after the INSERT — so
      // this is the client preview, shown only when the owner has tax on. Nothing is paid or
      // remitted on the strength of it; the invoice row is the record.
      tax: taxInside,
    });
  }

  /* ── Done ─────────────────────────────────────────────────────────────────────────── */
  if (done) {
    return (
      <div className="pb-done">
        <div className="pb-done-tick"><Check size={40} /></div>
        <div className="pb-done-amount">₹{done.total.toLocaleString('en-IN')}</div>
        <div className="pb-done-label">
          {done.tax > 0 ? `Paid · includes ₹${done.tax.toLocaleString('en-IN')} tax` : 'Paid'}
        </div>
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
        {/* Rendered only when the price list outgrows the screen. Below that it is a box you
            scroll past to reach the eight tiles you were always going to tap. */}
        {showSearch && (
          <div className="pb-search">
            <Search size={17} className="pb-search-icon" />
            <input
              className="pb-search-input"
              placeholder={`Find one of ${catalog.length} services`}
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
            {search && (
              <button type="button" className="pb-search-clear" onClick={() => setSearch('')} aria-label="Clear">
                <X size={15} />
              </button>
            )}
          </div>
        )}

        {categories.length > 0 && !search && (
          <div className="pb-cats" role="tablist" aria-label="Service categories">
            <button
              type="button"
              role="tab"
              aria-selected={!category}
              className={`pb-cat ${!category ? 'pb-cat-on' : ''}`}
              onClick={() => setCategory('')}
            >
              Most used
            </button>
            {categories.map(c => (
              <button
                key={c}
                type="button"
                role="tab"
                aria-selected={category === c}
                className={`pb-cat ${category === c ? 'pb-cat-on' : ''}`}
                onClick={() => setCategory(c)}
              >
                {c.charAt(0) + c.slice(1).toLowerCase()}
              </button>
            ))}
          </div>
        )}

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
            <div className="pb-lines-head">
              <span>On this bill</span>
              {/* Only worth the space once there is more than one line to set at once. */}
              {lines.length > 1 && staff.length > 1 && (
                <select
                  className="pb-bulk-staff"
                  value=""
                  onChange={e => { setAllStaff(e.target.value); e.currentTarget.value = ''; }}
                  aria-label="Set the stylist for every line"
                >
                  <option value="">All by…</option>
                  {staff.map(s => <option key={s.userId} value={s.userId}>{s.name}</option>)}
                </select>
              )}
            </div>
            {lines.map(line => (
              <div
                className={`pb-line ${line.staffId ? '' : 'pb-line-needs-staff'}`}
                key={line.id}
              >
                <div className="pb-line-name">{line.name}</div>

                {/* A catalog price is a SNAPSHOT of the rate card, not an editable field. Making
                    it typeable is what allowed "bill it at ₹150, discount ₹50" — the customer
                    pays the same ₹100 while the commission base (rate card, under
                    SALON_ABSORBS) silently rises by 50%. An ad-hoc line keeps its input,
                    because it has no rate card to deviate from. */}
                {line.catalogItemId ? (
                  <div className="pb-line-fixed">
                    ₹{(line.price * Math.max(1, line.quantity)).toLocaleString('en-IN')}
                  </div>
                ) : (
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
                )}

                <button
                  type="button"
                  className="pb-line-remove"
                  onClick={() => setLines(prev => prev.filter(l => l.id !== line.id))}
                  aria-label={`Remove ${line.name}`}
                >
                  <Trash2 size={16} />
                </button>

                {/* Its own full-width row rather than a 6.5rem dropdown squeezed beside the
                    price. Who did the work decides who gets paid for it, so it needs to be
                    legible at a glance and not something you go looking for. */}
                <div className="pb-line-staff-row">
                  <User size={13} className="pb-line-staff-icon" />
                  <select
                    className="pb-line-staff"
                    value={line.staffId}
                    onChange={e => setLines(prev => prev.map(l => l.id === line.id ? { ...l, staffId: e.target.value } : l))}
                    aria-label={`Who did ${line.name}`}
                  >
                    {/* An explicit empty option, so an unassigned line SHOWS as unassigned. With
                        no option matching value="" the browser displays the first name in the
                        list while the value is still empty — which is how "it looked assigned"
                        and wasn't. */}
                    <option value="">Who did this?</option>
                    {staff.map(s => <option key={s.userId} value={s.userId}>{s.name}</option>)}
                  </select>

                  {/* Per-line discount, on the same row as the stylist so a line stays two rows
                      tall. Recessive until it holds a value: production has ZERO line discounts
                      across 113 lines, so this must not shout on every bill. Hidden entirely
                      when the owner has turned discounts off. */}
                  {settings.discountsEnabled && (
                    <div className={`pb-line-disc ${line.discount > 0 ? 'pb-line-disc-on' : ''}`}>
                      <span className="pb-line-disc-sign">−₹</span>
                      <input
                        className="pb-line-disc-input"
                        type="number"
                        inputMode="numeric"
                        min={0}
                        placeholder="0"
                        value={line.discount || ''}
                        onChange={e => {
                          const v = parseFloat(e.target.value);
                          setLines(prev => prev.map(l => l.id === line.id
                            ? { ...l, discount: Number.isFinite(v) && v > 0 ? v : 0 } : l));
                        }}
                        aria-label={`Discount on ${line.name}`}
                      />
                    </div>
                  )}
                </div>
              </div>
            ))}

            {settings.discountsEnabled && (
            <div className="pb-discount">
              <label htmlFor="pb-disc">Discount on the whole bill</label>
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
            )}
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
          disabled={charging || lines.length === 0 || unassigned.length > 0 || (!!split && !balanced)}
          onClick={handleCharge}
        >
          <IndianRupee size={18} />
          {/* The label names what is blocking, rather than sitting greyed out with no reason.
              create_walkin_bill would refuse an unattributed line anyway (032), so telling them
              here turns a server error at the last tap into an obvious next action. */}
          <span>
            {charging
              ? 'Taking payment…'
              : lines.length === 0
                ? 'Add a service'
                : unassigned.length === 1
                  ? `Who did the ${unassigned[0].name}?`
                  : unassigned.length > 1
                    ? `Pick who did ${unassigned.length} services`
                    : `Charge ₹${totals.total.toLocaleString('en-IN')}`}
          </span>
        </button>

        {/* Both kinds of discount, together. A per-line discount was previously invisible here,
            which meant the counter could give money away and see no summary of it — and a
            discount nobody sees is one nobody questions. */}
        {(givenAway > 0 || taxInside > 0) && (
          <div className="pb-pay-sub">
            {givenAway > 0 && (
              <>₹{rateCardTotal.toLocaleString('en-IN')} rate card, less ₹{givenAway.toLocaleString('en-IN')} given away</>
            )}
            {givenAway > 0 && taxInside > 0 && ' · '}
            {/* "Includes", not "plus" — inclusive pricing means the customer already paid it. */}
            {taxInside > 0 && <>includes ₹{taxInside.toLocaleString('en-IN')} tax</>}
          </div>
        )}
      </div>
    </div>
  );
}
