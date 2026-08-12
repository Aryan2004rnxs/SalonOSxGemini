import { useEffect, useState } from 'react';
import { Info } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { DetailScreen, Choice, ChoiceGroup, Notice, Row, Switch, SkeletonRows } from './primitives';

/**
 * Tax and discount policy — the branch's `public.salon_settings` row (migration 032).
 *
 * WHY THESE TWO LIVE ON ONE SCREEN
 * ────────────────────────────────────────────────────────────────────────────────────────────
 * They are the two things that decide what a service is WORTH, as opposed to what it costs.
 * Tax decides how much of the price was never the salon's money; the discount policy decides
 * who absorbs money the salon chose to give away. Both feed the same figure — the commission
 * base in `public.line_economics` — so setting one without seeing the other is how you end up
 * paying a stylist a percentage of the government's share.
 *
 * WHY THE ROW MAY NOT EXIST
 * ────────────────────────────────────────────────────────────────────────────────────────────
 * `resolve_salon_settings()` treats an absent row as "the defaults", so nothing needed a
 * backfill and no other screen has an "unconfigured" state to handle. This screen therefore
 * UPSERTs rather than UPDATEs: the first save creates the row.
 *
 * WHY OWNER ONLY
 * ────────────────────────────────────────────────────────────────────────────────────────────
 * The RLS policy is OWNER-only for INSERT and UPDATE (032 §1). A manager can READ it — a
 * stylist is entitled to know whether their commission is figured on the rate card or on what
 * was collected; that is the terms of their pay, not a secret — but changing how pay is computed
 * belongs to whoever bears the cost. `canEditSalonSettings` mirrors that so the UI does not
 * offer a control the database will refuse.
 */

type DiscountPolicy = 'SALON_ABSORBS' | 'PRO_RATA';

interface Settings {
  taxEnabled: boolean;
  taxRateService: number;
  taxRateProduct: number;
  gstin: string;
  discountsEnabled: boolean;
  discountPolicy: DiscountPolicy;
}

const DEFAULTS: Settings = {
  taxEnabled: false,
  taxRateService: 18,
  taxRateProduct: 18,
  gstin: '',
  discountsEnabled: true,
  discountPolicy: 'SALON_ABSORBS',
};

export default function TaxAndDiscountScreen({ onBack }: { onBack: () => void }) {
  const { workspace } = useAuth();
  const canEdit = workspace?.role === 'OWNER';

  const [settings, setSettings] = useState<Settings>(DEFAULTS);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!workspace?.branchId) { setLoading(false); return; }
      const { data } = await supabase
        .from('salon_settings')
        .select('tax_enabled, default_tax_rate_service, default_tax_rate_product, gstin, discounts_enabled, discount_policy')
        .eq('branch_id', workspace.branchId)
        .maybeSingle();
      if (cancelled) return;
      if (data) {
        setSettings({
          taxEnabled: data.tax_enabled,
          taxRateService: Number(data.default_tax_rate_service ?? 18),
          taxRateProduct: Number(data.default_tax_rate_product ?? 18),
          gstin: data.gstin ?? '',
          discountsEnabled: data.discounts_enabled,
          discountPolicy: (data.discount_policy ?? 'SALON_ABSORBS') as DiscountPolicy,
        });
      }
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [workspace?.branchId]);

  /**
   * Optimistic, with a revert. A toggle that waits for a round trip before moving feels broken on
   * a slow connection, and every field here is independently correctable — so showing the change
   * and undoing it on failure is safer than leaving the owner unsure whether it took.
   */
  async function save(patch: Partial<Settings>) {
    if (!canEdit || !workspace?.branchId || !workspace?.orgId) return;
    const previous = settings;
    const next = { ...settings, ...patch };
    setSettings(next);
    setProblem(null);

    const { error } = await supabase.from('salon_settings').upsert({
      branch_id: workspace.branchId,
      org_id: workspace.orgId,
      tax_enabled: next.taxEnabled,
      default_tax_rate_service: next.taxRateService,
      default_tax_rate_product: next.taxRateProduct,
      gstin: next.gstin.trim() || null,
      discounts_enabled: next.discountsEnabled,
      discount_policy: next.discountPolicy,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'branch_id' });

    if (error) {
      console.error('salon_settings save failed:', error);
      setSettings(previous);
      // The CHECK constraints carry the reason (a 15-character GSTIN, a rate in 0..100), so
      // surface it rather than replacing it with something vaguer.
      setProblem(error.message.replace(/^[a-z_]+:\s*/i, ''));
    }
  }

  if (loading) {
    return (
      <DetailScreen title="Tax & discounts" onBack={onBack}>
        <div className="set-group"><div className="set-list"><SkeletonRows count={4} /></div></div>
      </DetailScreen>
    );
  }

  return (
    <DetailScreen
      title="Tax & discounts"
      onBack={onBack}
      intro="Two settings that decide what a service is worth: how much of the price is tax, and who absorbs a discount when you give one. Both change how staff pay is worked out."
    >
      {!canEdit && (
        <div style={{ marginTop: '1.25rem' }}>
          <Notice icon={<Info size={17} />} title="View only">
            Only the salon owner can change these, because they change how everyone's pay is
            calculated. You can see what is set.
          </Notice>
        </div>
      )}
      {problem && (
        <div style={{ marginTop: '1.25rem' }}>
          <Notice icon={<Info size={17} />}>{problem}</Notice>
        </div>
      )}

      {/* ── Tax ───────────────────────────────────────────────────────────────── */}
      <div className="set-group">
        <div className="set-list">
          <Row
            label="Charge GST"
            hint={settings.taxEnabled
              ? 'Prices stay the same — tax is worked out from inside them'
              : 'Off. Turn this on only once you are GST registered'}
            disabled={!canEdit}
            switchState={settings.taxEnabled}
            trailing={
              <Switch
                checked={settings.taxEnabled}
                disabled={!canEdit}
                onChange={v => save({ taxEnabled: v })}
                label="Charge GST"
              />
            }
          />
        </div>
      </div>

      {settings.taxEnabled && (
        <>
          <div className="set-group">
            <div className="set-list">
              <Notice icon={<Info size={17} />} title="Prices include tax">
                A ₹300 haircut stays ₹300 on the bill — ₹45.76 of it becomes tax at 18%. Your
                customers never see a price change, and staff pay is figured on the ₹254.24 that
                is actually yours, because the tax never was.
              </Notice>
            </div>
          </div>

          <div className="set-group">
            <div className="set-list">
              <NumberRow
                label="Rate on services"
                suffix="%"
                value={settings.taxRateService}
                disabled={!canEdit}
                onCommit={v => save({ taxRateService: v })}
              />
              <NumberRow
                label="Rate on products"
                suffix="%"
                value={settings.taxRateProduct}
                disabled={!canEdit}
                onCommit={v => save({ taxRateProduct: v })}
              />
              <TextRow
                label="GSTIN"
                placeholder="15 characters"
                value={settings.gstin}
                disabled={!canEdit}
                onCommit={v => save({ gstin: v })}
              />
            </div>
            <p className="set-caption">
              A single service can override its own rate under Services &amp; prices. These are
              just the defaults.
            </p>
          </div>
        </>
      )}

      {/* ── Discounts ─────────────────────────────────────────────────────────── */}
      <div className="set-group">
        <div className="set-list">
          <Row
            label="Allow discounts"
            hint={settings.discountsEnabled
              ? 'Staff can reduce a line or the whole bill'
              : 'Off. Nobody can discount at the counter'}
            disabled={!canEdit}
            switchState={settings.discountsEnabled}
            trailing={
              <Switch
                checked={settings.discountsEnabled}
                disabled={!canEdit}
                onChange={v => save({ discountsEnabled: v })}
                label="Allow discounts"
              />
            }
          />
        </div>
      </div>

      {settings.discountsEnabled && (
        <div className="set-group">
          <div className="set-list">
            <ChoiceGroup label="When you give a discount, whose pay absorbs it?">
              <Choice
                active={settings.discountPolicy === 'SALON_ABSORBS'}
                label="The salon absorbs it"
                desc="Staff are paid on the price list, whatever you discounted. You take the hit. This is what the app has always done, so choosing it changes nobody's pay."
                onSelect={() => canEdit && save({ discountPolicy: 'SALON_ABSORBS' })}
              />
              <Choice
                active={settings.discountPolicy === 'PRO_RATA'}
                label="Share it"
                desc="Staff are paid on what was actually collected. A ₹100 discount on a bill with two stylists is split between them by the value of what each did — never charged whole to one person."
                onSelect={() => canEdit && save({ discountPolicy: 'PRO_RATA' })}
              />
            </ChoiceGroup>
          </div>
          <p className="set-caption">
            Either way, every discount is listed against the person when pay is worked out — so
            you can always see what came off and why.
          </p>
        </div>
      )}
    </DetailScreen>
  );
}

/* ── Small local inputs ──────────────────────────────────────────────────────────
   Built on the shared `Row` primitive and its `trailing` slot rather than hand-rolled markup, so
   they inherit the hub's row metrics, hover suppression and disabled treatment for free — and so
   a later change to how a settings row looks reaches these too.

   Committed on BLUR, not on keystroke: each save is a network round trip and an UPSERT, so
   firing one per character would hammer PostgREST and let a half-typed rate ("1" on the way to
   "18") land in the database as a real setting that RLS would happily accept. */

/*
 * Both are UNCONTROLLED, with `key={value}`, and hold no draft state at all.
 *
 * The obvious version keeps a `draft` in useState and re-syncs it from the prop in an effect —
 * which is a genuine anti-pattern (react-hooks/set-state-in-effect flags it): setState inside an
 * effect causes a second render pass every time the saved value changes, for a field whose only
 * job is to be read once on blur.
 *
 * Keying on the committed value gets the same behaviour for free. React remounts the input with a
 * fresh defaultValue whenever the save lands OR is reverted, so a rejected edit snaps back to
 * what the database actually holds — with no effect and no extra render.
 */

function NumberRow({ label, value, suffix, disabled, onCommit }: {
  label: string; value: number; suffix?: string; disabled?: boolean;
  onCommit: (v: number) => void;
}) {
  return (
    <Row
      label={label}
      disabled={disabled}
      trailing={
        <span className="set-row-value">
          <input
            key={String(value)}
            className="set-inline-input"
            type="number"
            inputMode="decimal"
            min={0}
            max={100}
            style={{ width: '3.25rem' }}
            defaultValue={String(value)}
            disabled={disabled}
            onBlur={e => {
              const n = parseFloat(e.target.value);
              // Bounced locally as well as by the CHECK constraint, so a typo does not cost a
              // round trip to be told 0..100. Restoring the field is a DOM write rather than
              // state, since there is no state to set.
              if (!Number.isFinite(n) || n < 0 || n > 100) {
                e.target.value = String(value);
                return;
              }
              if (n !== value) onCommit(n);
            }}
            aria-label={label}
          />
          {suffix}
        </span>
      }
    />
  );
}

function TextRow({ label, value, placeholder, disabled, onCommit }: {
  label: string; value: string; placeholder?: string; disabled?: boolean;
  onCommit: (v: string) => void;
}) {
  return (
    <Row
      label={label}
      disabled={disabled}
      trailing={
        <span className="set-row-value">
          <input
            key={value}
            className="set-inline-input"
            style={{ width: '9.5rem' }}
            defaultValue={value}
            placeholder={placeholder}
            disabled={disabled}
            // GSTINs are upper-case by specification, so normalising saves a constraint
            // violation on the 15-character CHECK.
            onInput={e => {
              const el = e.currentTarget;
              el.value = el.value.toUpperCase();
            }}
            onBlur={e => {
              const next = e.target.value.trim();
              if (next !== value) onCommit(next);
            }}
            aria-label={label}
          />
        </span>
      }
    />
  );
}
