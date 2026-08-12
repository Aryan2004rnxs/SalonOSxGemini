import { useState, useEffect, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Plus, Search, Pencil, Loader2, X } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { capabilitiesFor } from '../../lib/capabilities';
import { DetailScreen, Switch, Empty, SkeletonRows } from './primitives';

/**
 * Services & prices.
 *
 * Was two stacked modals on the old screen (list-in-a-modal, then form-in-a-modal on top
 * of it at z-index 1000). A modal over a modal is unusable one-handed on a phone, so the
 * list is now a real screen and only the add/edit form is a sheet.
 *
 * ── READ FOR EVERYONE, WRITE FOR THE OWNER ────────────────────────────────────────────
 *
 * This screen shipped fully editable for every role, on the stated grounds that
 * catalog_items had no role predicate in RLS. It didn't, and that was the hole rather than
 * the licence: an APPRENTICE could add services, rewrite prices, and hide them — org-wide,
 * because catalog_items is scoped by org_id with a nullable branch_id, so an edit made at
 * one counter reached every counter in the salon.
 *
 * Migration 037 closed it in Postgres (SELECT for the org, INSERT/UPDATE for OWNER, no
 * DELETE for anyone). This screen now agrees with that: everyone still reaches the list,
 * because knowing the price is part of billing, but the three controls that write — add,
 * edit, show/hide — are rendered only for an owner. A disabled button that explains itself
 * would be the alternative; three of them on every row is noise, and the list reads better
 * as what it is for a stylist: the rate card.
 */

export interface CatalogItem {
  id: string;
  name: string;
  default_price: number;
  duration_minutes: number;
  is_active: boolean;
  /**
   * Menu grouping for the public booking page (migration 009). NULL is a normal state,
   * not an error — uncategorised services still appear, filed last under "More services".
   */
  category: ServiceCategory | null;
}

/**
 * The five groups a salon menu actually has. Stored as TEXT with a CHECK constraint
 * rather than an enum (migration 009), so a sixth category later is one migration and
 * one line here.
 *
 * These are the same labels the booking portal prints. Keep them in step: an owner who
 * files a service under "Skin & beauty" here must find it under that heading there.
 */
type ServiceCategory = 'HAIR' | 'COLOUR' | 'SKIN' | 'NAILS' | 'GROOMING';

const CATEGORIES: { value: ServiceCategory; label: string }[] = [
  { value: 'HAIR', label: 'Hair' },
  { value: 'COLOUR', label: 'Colour' },
  { value: 'SKIN', label: 'Skin & beauty' },
  { value: 'NAILS', label: 'Nails' },
  { value: 'GROOMING', label: 'Grooming' },
];

const CATEGORY_LABEL: Record<ServiceCategory, string> = {
  HAIR: 'Hair',
  COLOUR: 'Colour',
  SKIN: 'Skin & beauty',
  NAILS: 'Nails',
  GROOMING: 'Grooming',
};

interface Props {
  /** Omitted when this screen IS the destination — the Counter shell's "Services" tab enters it
   *  directly, and a back arrow there would point at a hub the user never came from. */
  onBack?: () => void;
  /** Lets the hub keep its "12 services" row value fresh without refetching. */
  onCountChange?: (activeCount: number) => void;
}

export default function ServicesScreen({ onBack, onCountChange }: Props) {
  const { workspace } = useAuth();
  const [services, setServices] = useState<CatalogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');

  // Add / edit sheet
  const [sheetOpen, setSheetOpen] = useState(false);
  const [editing, setEditing] = useState<CatalogItem | null>(null);
  const [name, setName] = useState('');
  const [price, setPrice] = useState('');
  const [duration, setDuration] = useState('');
  const [category, setCategory] = useState<ServiceCategory | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  // Read off `workspace` into locals so the memo deps are exactly the two values the
  // query uses — the React compiler can't preserve memoization when the callback closes
  // over the whole object but the dep list names its properties.
  const orgId = workspace?.orgId;
  const branchId = workspace?.branchId;
  const canEdit = capabilitiesFor(workspace?.planCode, workspace?.role).canEditServices;

  const fetchServices = useCallback(async () => {
    if (!orgId) { setLoading(false); return; }
    setLoading(true);
    try {
      let q = supabase
        .from('catalog_items')
        .select('id, name, default_price, duration_minutes, is_active, category')
        .eq('org_id', orgId)
        .eq('type', 'SERVICE')
        .order('name');

      if (branchId) {
        q = q.or(`branch_id.eq.${branchId},branch_id.is.null`);
      }

      const { data, error: fetchError } = await q;
      if (fetchError) throw fetchError;
      setServices((data as CatalogItem[]) ?? []);
    } catch (err) {
      console.error('Failed to fetch services:', err);
    } finally {
      setLoading(false);
    }
  }, [orgId, branchId]);

  useEffect(() => {
    // Fetch-on-mount is the intended use of an effect (synchronizing with Supabase), not
    // the "derive state from props" case this rule exists to catch.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchServices();
  }, [fetchServices]);

  useEffect(() => {
    onCountChange?.(services.filter((s) => s.is_active).length);
  }, [services, onCountChange]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return services;
    return services.filter((s) => s.name.toLowerCase().includes(q));
  }, [services, query]);

  async function handleToggleActive(service: CatalogItem) {
    const next = !service.is_active;
    // Optimistic — a toggle that waits on the network feels broken on a 3G counter.
    setServices((prev) => prev.map((s) => (s.id === service.id ? { ...s, is_active: next } : s)));
    const { error: updateError } = await supabase
      .from('catalog_items')
      .update({ is_active: next })
      .eq('id', service.id);
    if (updateError) {
      console.error('Failed to toggle service:', updateError);
      setServices((prev) => prev.map((s) => (s.id === service.id ? { ...s, is_active: !next } : s)));
    }
  }

  function openAdd() {
    setEditing(null);
    setName('');
    setPrice('');
    setDuration('');
    setCategory(null);
    setError('');
    setSheetOpen(true);
  }

  function openEdit(service: CatalogItem) {
    setEditing(service);
    setName(service.name);
    setPrice(String(service.default_price));
    setDuration(service.duration_minutes ? String(service.duration_minutes) : '');
    setCategory(service.category);
    setError('');
    setSheetOpen(true);
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    const priceValue = parseFloat(price);
    const durationValue = parseInt(duration, 10);

    if (!trimmed) { setError('Enter a name for this service'); return; }
    if (isNaN(priceValue) || priceValue < 0) { setError('Enter a price, like 500'); return; }
    if (isNaN(durationValue) || durationValue <= 0) { setError('Enter how many minutes it takes, like 30'); return; }
    // Guard the insert path rather than asserting with `!` — an insert with org_id omitted
    // would be rejected by RLS with a confusing error instead of a clear one.
    if (!editing && !orgId) { setError('No salon selected. Reopen Hivance and try again.'); return; }

    setSaving(true);
    setError('');
    try {
      if (editing) {
        const { error: saveError } = await supabase
          .from('catalog_items')
          .update({
            name: trimmed,
            default_price: priceValue,
            duration_minutes: durationValue,
            // NULL clears it — "Not set" is a real choice, and the CHECK constraint
            // permits NULL for exactly that reason.
            category,
          })
          .eq('id', editing.id);
        if (saveError) throw saveError;
      } else {
        const { error: saveError } = await supabase.from('catalog_items').insert({
          org_id: orgId,
          branch_id: branchId || null,
          name: trimmed,
          default_price: priceValue,
          duration_minutes: durationValue,
          category,
          type: 'SERVICE',
          is_active: true,
        });
        if (saveError) throw saveError;
      }
      setSheetOpen(false);
      setEditing(null);
      fetchServices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save this service. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <DetailScreen
        title="Services & prices"
        onBack={onBack}
        intro={
          canEdit
            ? 'These are the services you can bill. Turn one off to hide it from the billing screen without deleting its history.'
            : 'The services and prices you can bill. Only the salon owner can change them — ask them if something here is wrong.'
        }
      >
        {canEdit && (
          <div className="set-action">
            <button type="button" className="btn btn-primary" onClick={openAdd}>
              <Plus size={18} /> Add a service
            </button>
          </div>
        )}

        {services.length > 6 && (
          <div className="set-search">
            <Search size={16} className="set-search-icon" />
            <input
              type="search"
              placeholder="Search services"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search services"
            />
          </div>
        )}

        <div className="set-list">
          {loading ? (
            <SkeletonRows count={4} />
          ) : services.length === 0 ? (
            <Empty
              title="No services yet"
              text={
                canEdit
                  ? 'Add your first service — a haircut, a shave, a facial — and it will show up on the billing screen.'
                  : 'Nothing has been added to the price list yet. The salon owner sets this up.'
              }
            />
          ) : filtered.length === 0 ? (
            <Empty title="No matches" text={`Nothing here matches "${query.trim()}".`} />
          ) : (
            filtered.map((service) => (
              <div key={service.id} className={`set-service${service.is_active ? '' : ' off'}`}>
                <div className="set-service-body">
                  <div className="set-service-name">{service.name}</div>
                  <div className="set-service-meta">
                    <span className="set-service-price">₹{service.default_price}</span>
                    {service.duration_minutes ? ` · ${service.duration_minutes} min` : ''}
                    {service.category ? ` · ${CATEGORY_LABEL[service.category]}` : ''}
                    {service.is_active ? '' : ' · Hidden'}
                  </div>
                </div>
                {canEdit && (
                  <>
                    <button
                      type="button"
                      className="set-icon-btn"
                      onClick={() => openEdit(service)}
                      aria-label={`Edit ${service.name}`}
                    >
                      <Pencil size={17} />
                    </button>
                    {/* Hiding a service withdraws it from every till in the salon and from the
                        public booking page, so it is an owner's call for the same reason the
                        price is — not a lesser one because it is a toggle. */}
                    <Switch
                      checked={service.is_active}
                      onChange={() => handleToggleActive(service)}
                      label={`Show ${service.name} on the billing screen`}
                    />
                  </>
                )}
              </div>
            ))
          )}
        </div>
      </DetailScreen>

      {sheetOpen && createPortal(
        <div
          className="modal-overlay animate-fade-in"
          onClick={(e) => { if (e.target === e.currentTarget) setSheetOpen(false); }}
        >
          <div className="modal-content animate-slide-up">
            <div className="modal-header">
              <h3 className="h3">{editing ? 'Edit service' : 'Add a service'}</h3>
              <button className="modal-close" onClick={() => setSheetOpen(false)} aria-label="Close">
                <X size={20} />
              </button>
            </div>

            <form className="modal-form" onSubmit={handleSave} noValidate>
              {error && <div className="auth-error"><span>{error}</span></div>}

              <div className="auth-field">
                <label className="auth-label" htmlFor="svc-name">Service name</label>
                <input
                  id="svc-name"
                  type="text"
                  className="auth-input"
                  placeholder="Haircut"
                  value={name}
                  onChange={(e) => { setName(e.target.value); setError(''); }}
                  autoFocus
                  disabled={saving}
                  maxLength={100}
                />
              </div>

              <div className="auth-field">
                <label className="auth-label" htmlFor="svc-price">Price (₹)</label>
                <input
                  id="svc-price"
                  type="number"
                  className="auth-input"
                  placeholder="500"
                  value={price}
                  onChange={(e) => { setPrice(e.target.value); setError(''); }}
                  disabled={saving}
                  inputMode="decimal"
                  min="0"
                  step="0.01"
                />
              </div>

              <div className="auth-field">
                <label className="auth-label" htmlFor="svc-duration">How long it takes (minutes)</label>
                <input
                  id="svc-duration"
                  type="number"
                  className="auth-input"
                  placeholder="30"
                  value={duration}
                  onChange={(e) => { setDuration(e.target.value); setError(''); }}
                  disabled={saving}
                  inputMode="numeric"
                  min="1"
                  step="5"
                />
                <span className="auth-hint">Used to work out online booking slots</span>
              </div>

              {/* Chips rather than a <select>: five options fit on one phone screen, and a
                  native picker on Android hides them behind a tap. Optional on purpose —
                  a salon adding its menu at 9pm should not be blocked on filing. */}
              <div className="auth-field">
                <label className="auth-label" id="svc-cat-label">
                  Menu group <span className="set-optional">(optional)</span>
                </label>
                <div className="set-chips" role="group" aria-labelledby="svc-cat-label">
                  {CATEGORIES.map((c) => (
                    <button
                      key={c.value}
                      type="button"
                      className="set-chip"
                      aria-pressed={category === c.value}
                      disabled={saving}
                      // Tapping the chosen one again clears it, so there is no way to get
                      // stuck with a category an owner set by accident.
                      onClick={() => setCategory(category === c.value ? null : c.value)}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
                <span className="auth-hint">
                  Groups this service on your online booking page. Leave it off and it shows
                  under “More services”.
                </span>
              </div>

              <button
                type="submit"
                className="btn btn-primary auth-btn"
                disabled={saving || !name.trim() || !price.trim() || !duration.trim()}
              >
                {saving ? <Loader2 size={20} className="auth-spinner" /> : editing ? 'Save changes' : 'Add service'}
              </button>
            </form>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
