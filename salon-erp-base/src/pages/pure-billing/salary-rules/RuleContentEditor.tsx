import { useCallback, useEffect, useMemo, useState } from 'react';
import { Info, Plus, Trash2 } from 'lucide-react';
import { supabase } from '../../../lib/supabase';
import { useAuth } from '../../../contexts/AuthContext';
import { toDateString } from '../../../lib/dates';
import {
  computeSalary, type SalaryRule, type EarningRow, type SalaryBreakdown, type PayCycleType,
} from '../../../lib/salary';
import { Group, Row, Notice, SkeletonRows, Switch, Choice, ChoiceGroup } from '../../settings/primitives';
import { GroupMatches, Breakdown, type StaffMember } from '../SalaryRulesScreen';
import { fetchEarnings } from '../../../lib/salaryData';
import type { RuleRow } from './RulesTab';

/**
 * The rule-authoring form — base salary, per-service rules, pay cycle, and the date range this
 * rule is effective for. Used for both "add a new rule" (`rule === null`) and "edit an existing
 * one", saving through `create_salary_rule` / `update_salary_rule` (migration 039), which do the
 * real validation (the floor, overlap, locking) — this form's own checks are just to fail fast
 * with a friendlier message before the round trip.
 */
export default function RuleContentEditor({
  member,
  branchId,
  rule,
  readOnly,
  onDone,
}: {
  member: StaffMember;
  branchId: string;
  rule: RuleRow | null;
  readOnly?: boolean;
  onDone: () => void;
}) {
  const { workspace, user } = useAuth();
  const isNew = rule === null;
  const today = toDateString(new Date());

  const [base, setBase] = useState(() => {
    const flat = rule?.rules.find(r => r.kind === 'flat_base');
    return flat?.amount != null ? String(flat.amount) : '';
  });
  const [rows, setRows] = useState<SalaryRule[]>(() => rule?.rules.filter(r => r.kind !== 'flat_base') ?? []);
  const [effectiveFrom, setEffectiveFrom] = useState(rule?.effective_from ?? today);
  const [ongoing, setOngoing] = useState(rule ? rule.effective_to === null : true);
  const [effectiveTo, setEffectiveTo] = useState(rule?.effective_to ?? '');
  const [cycleType, setCycleType] = useState<PayCycleType>(rule?.pay_cycle_type ?? 'NONE');
  const [cycleDays, setCycleDays] = useState(rule?.pay_cycle_days != null ? String(rule.pay_cycle_days) : '');

  const [branchFloor, setBranchFloor] = useState<string | null>(null);
  const [menu, setMenu] = useState<string[]>([]);
  const [earnings, setEarnings] = useState<EarningRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [branch, catalog] = await Promise.all([
        supabase.from('branches').select('created_at').eq('id', branchId).maybeSingle(),
        supabase.from('catalog_items').select('name')
          .eq('is_active', true).eq('type', 'SERVICE').order('name'),
      ]);
      if (cancelled) return;
      setBranchFloor(branch.data?.created_at ? toDateString(new Date(branch.data.created_at as string)) : null);
      setMenu(((catalog.data ?? []) as { name: string }[]).map(c => c.name).filter(Boolean));
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [branchId]);

  // The preview runs against real work inside THIS rule's own range — clamped so it never asks
  // for earnings that haven't happened yet — rather than a generic "last month", since the range
  // is now something the owner is actively choosing.
  const previewFrom = effectiveFrom || today;
  const previewTo = !ongoing && effectiveTo && effectiveTo < today ? effectiveTo : today;

  useEffect(() => {
    let cancelled = false;
    // Every setState call lives inside the async callback, including the "nothing to fetch"
    // branch — a direct call in the effect body itself risks a cascading render.
    (async () => {
      if (previewFrom > previewTo) {
        if (!cancelled) setEarnings([]);
        return;
      }
      const data = await fetchEarnings(member.userId, previewFrom, previewTo);
      if (!cancelled) setEarnings(data);
    })();
    return () => { cancelled = true; };
  }, [member.userId, previewFrom, previewTo]);

  const buildRules = useCallback((): SalaryRule[] => {
    const out: SalaryRule[] = [];
    const baseNum = Number(base);
    if (base.trim() !== '' && Number.isFinite(baseNum) && baseNum > 0) {
      out.push({ kind: 'flat_base', amount: baseNum });
    }
    for (const r of rows) {
      if (!r.group?.trim()) continue;
      if (r.kind === 'per_item' && Number(r.amount) > 0) {
        out.push({ kind: 'per_item', group: r.group.trim(), amount: Number(r.amount) });
      } else if (r.kind === 'percent_of_value' && Number(r.percent) > 0) {
        out.push({ kind: 'percent_of_value', group: r.group.trim(), percent: Number(r.percent) });
      }
    }
    return out;
  }, [base, rows]);

  const preview = useMemo<SalaryBreakdown | null>(() => {
    if (!earnings) return null;
    const rulesPayload = buildRules();
    if (rulesPayload.length === 0) return null;
    return computeSalary(
      earnings,
      rulesPayload,
      cycleType === 'NONE'
        ? undefined
        : {
            periodFrom: previewFrom,
            periodTo: previewTo,
            payCycleType: cycleType,
            payCycleDays: cycleDays ? Number(cycleDays) : undefined,
          }
    );
  }, [earnings, buildRules, cycleType, cycleDays, previewFrom, previewTo]);

  async function handleSave() {
    if (!workspace?.orgId || !user?.id || !branchId) return;
    const rulesPayload = buildRules();
    if (rulesPayload.length === 0) {
      setError('Add a base salary or at least one rule.');
      return;
    }
    if (cycleType === 'FIXED_DAYS' && (!cycleDays.trim() || Number(cycleDays) <= 0)) {
      setError('Enter how many days the fixed cycle covers.');
      return;
    }
    if (!ongoing && effectiveTo && effectiveTo < effectiveFrom) {
      setError("The end date can't be before the start date.");
      return;
    }

    setSaving(true);
    setError('');

    const shared = {
      p_rules: rulesPayload,
      p_effective_from: effectiveFrom,
      p_effective_to: ongoing ? null : (effectiveTo || null),
      p_pay_cycle_type: cycleType,
      p_pay_cycle_days: cycleType === 'FIXED_DAYS' ? Number(cycleDays) : null,
      p_note: rule?.note ?? null,
    };

    const { error: rpcError } = isNew
      ? await supabase.rpc('create_salary_rule', {
          p_user_id: member.userId, p_branch_id: branchId, ...shared,
        })
      : await supabase.rpc('update_salary_rule', { p_rule_id: rule.id, ...shared });

    setSaving(false);
    if (rpcError) {
      console.error('Failed to save salary rule:', rpcError);
      setError((rpcError.message ?? 'Could not save that rule.').replace(/^[A-Z ]+:\s*/, ''));
      return;
    }
    onDone();
  }

  if (loading) {
    return <div className="set-group"><div className="set-list"><SkeletonRows count={3} /></div></div>;
  }

  return (
    <>
      {error && (
        <div style={{ marginTop: '0.5rem', marginBottom: '1.25rem' }}>
          <Notice icon={<Info size={17} />}>{error}</Notice>
        </div>
      )}

      <div className="set-group">
        <div className="sal-field">
          <label className="sal-label" htmlFor="sal-base">Fixed monthly salary</label>
          <div className="sal-input-wrap">
            <span className="sal-prefix">₹</span>
            <input
              id="sal-base"
              className="sal-input"
              type="number"
              inputMode="numeric"
              min={0}
              placeholder="0"
              value={base}
              disabled={readOnly}
              onChange={e => setBase(e.target.value)}
            />
          </div>
          <p className="sal-help">Leave blank if they're paid only on commission.</p>
        </div>
      </div>

      <Group label="Per service">
        {rows.length === 0 && (
          <div className="sal-empty-hint">
            Nothing yet. Add a rate per service, or a share of the bill.
          </div>
        )}
        {rows.map((r, i) => (
          <div className="sal-rule-row-v2" key={i}>
            <div className="sal-kind">
              <button
                type="button"
                className={`sal-kind-opt ${r.kind === 'per_item' ? 'sal-kind-on' : ''}`}
                aria-pressed={r.kind === 'per_item'}
                disabled={readOnly}
                onClick={() => setRows(prev => prev.map((x, j) => j === i
                  ? { kind: 'per_item', group: x.group, amount: x.amount ?? x.percent } : x))}
              >
                ₹ per service
              </button>
              <button
                type="button"
                className={`sal-kind-opt ${r.kind === 'percent_of_value' ? 'sal-kind-on' : ''}`}
                aria-pressed={r.kind === 'percent_of_value'}
                disabled={readOnly}
                onClick={() => setRows(prev => prev.map((x, j) => j === i
                  ? { kind: 'percent_of_value', group: x.group, percent: x.percent ?? x.amount } : x))}
              >
                % of the bill
              </button>
            </div>

            <div className="sal-rule-main">
              <input
                className="sal-input sal-input-group"
                placeholder="Service, e.g. haircut"
                list={`sal-menu-${i}`}
                value={r.group ?? ''}
                disabled={readOnly}
                onChange={e => setRows(prev => prev.map((x, j) => j === i ? { ...x, group: e.target.value } : x))}
              />
              <datalist id={`sal-menu-${i}`}>
                {menu.map(n => <option key={n} value={n} />)}
              </datalist>
              <div className="sal-input-wrap sal-input-wrap-narrow">
                <span className="sal-prefix">{r.kind === 'per_item' ? '₹' : '%'}</span>
                <input
                  className="sal-input"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={r.kind === 'percent_of_value' ? 100 : undefined}
                  placeholder="0"
                  value={(r.kind === 'per_item' ? r.amount : r.percent) ?? ''}
                  disabled={readOnly}
                  onChange={e => {
                    const v = e.target.value === '' ? undefined : Number(e.target.value);
                    setRows(prev => prev.map((x, j) => j === i
                      ? (x.kind === 'per_item' ? { ...x, amount: v } : { ...x, percent: v })
                      : x));
                  }}
                />
              </div>
              {!readOnly && (
                <button
                  type="button"
                  className="sal-remove"
                  aria-label="Remove this rule"
                  onClick={() => setRows(prev => prev.filter((_, j) => j !== i))}
                >
                  <Trash2 size={17} />
                </button>
              )}
            </div>

            <GroupMatches group={r.group} menu={menu} />
          </div>
        ))}

        {!readOnly && (
          <div className="sal-add-row">
            <button
              type="button"
              className="sal-add"
              onClick={() => setRows(prev => [...prev, { kind: 'per_item', group: '', amount: undefined }])}
            >
              <Plus size={16} /> Add a rule
            </button>
          </div>
        )}
      </Group>

      <Group label="Effective dates">
        <Row
          label="From"
          trailing={
            <span className="set-row-value">
              <input
                className="set-inline-input"
                type="date"
                value={effectiveFrom}
                min={branchFloor ?? undefined}
                disabled={readOnly}
                onChange={e => setEffectiveFrom(e.target.value)}
                aria-label="Effective from"
              />
            </span>
          }
        />
        <Row
          label="Ongoing"
          hint="No end date yet — this is the current rule"
          trailing={<Switch checked={ongoing} onChange={setOngoing} disabled={readOnly} label="Ongoing" presentational={false} />}
        />
        {!ongoing && (
          <Row
            label="To"
            trailing={
              <span className="set-row-value">
                <input
                  className="set-inline-input"
                  type="date"
                  value={effectiveTo}
                  min={effectiveFrom}
                  disabled={readOnly}
                  onChange={e => setEffectiveTo(e.target.value)}
                  aria-label="Effective to"
                />
              </span>
            }
          />
        )}
        {branchFloor && (
          <p className="set-caption">
            Can't start before {new Date(branchFloor).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })} — that's when this branch started using Hivance.
          </p>
        )}
      </Group>

      <Group label="Pay cycle for the fixed salary">
        <ChoiceGroup label="Pay cycle">
          <Choice
            active={cycleType === 'NONE'}
            label="No fixed cycle"
            desc="Pay the full amount for whatever range you run payroll"
            onSelect={() => { if (!readOnly) setCycleType('NONE'); }}
          />
          <Choice
            active={cycleType === 'CALENDAR_MONTH'}
            label="Calendar month"
            desc="A full month's amount — prorated by actual days if you ever run a partial period"
            onSelect={() => { if (!readOnly) setCycleType('CALENDAR_MONTH'); }}
          />
          <Choice
            active={cycleType === 'FIXED_DAYS'}
            label="Fixed number of days"
            desc="E.g. weekly (7 days), fortnightly (14), or any custom length"
            onSelect={() => { if (!readOnly) setCycleType('FIXED_DAYS'); }}
          />
        </ChoiceGroup>
        {cycleType === 'FIXED_DAYS' && (
          <Row
            label="Cycle length"
            trailing={
              <span className="set-row-value">
                <input
                  className="set-inline-input"
                  style={{ width: '4.5rem' }}
                  type="number"
                  min={1}
                  placeholder="days"
                  value={cycleDays}
                  disabled={readOnly}
                  onChange={e => setCycleDays(e.target.value)}
                  aria-label="Cycle length in days"
                />
              </span>
            }
          />
        )}
        <p className="set-caption">
          Only affects the fixed monthly salary above — a rate per service or a share of the bill
          is never prorated, since it already reflects exactly what was done.
        </p>
      </Group>

      <Group label={`If this rule ran ${previewFrom} to ${previewTo}`}>
        {!earnings || earnings.length === 0 ? (
          <div className="sal-empty-hint">
            No completed bills for {member.name} in that range yet, so there's nothing to work it
            out from.
          </div>
        ) : preview && preview.totalPaise !== null ? (
          <Breakdown breakdown={preview} rows={earnings} />
        ) : (
          <div className="sal-empty-hint">Add a base salary or a rule to see what it would pay.</div>
        )}
      </Group>

      {!readOnly && (
        <div className="sal-actions">
          <button type="button" className="sal-save" disabled={saving} onClick={handleSave}>
            {saving ? 'Saving…' : isNew ? 'Create rule' : 'Save changes'}
          </button>
        </div>
      )}
    </>
  );
}
