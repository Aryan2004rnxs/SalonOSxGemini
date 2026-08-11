import { useState, useEffect, useCallback, useMemo } from 'react';
import { Info, Plus, Trash2, ChevronRight, Wallet } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { capabilitiesFor } from '../../lib/capabilities';
import { toDateString } from '../../lib/dates';
import {
  computeSalary, describeRules, formatPaise, salaryDevSelfCheck,
  type SalaryRule, type EarningRow, type SalaryBreakdown,
} from '../../lib/salary';
import { DetailScreen, Group, Row, Notice, Empty, SkeletonRows } from '../settings/primitives';

/**
 * How pay is calculated — set by the owner, read by everyone about themselves.
 *
 * Two audiences, one screen, because they are looking at the same object from opposite sides:
 * the owner authors a rule, the stylist reads what it paid them. Splitting them would mean two
 * renderings of the same derivation that could disagree.
 *
 * ── WHY THE PREVIEW IS THE POINT ─────────────────────────────────────────────────────────
 *
 * "₹20 per haircut" is ambiguous until you see which services it caught. Group matching is
 * substring (see lib/salary.ts `rowsInGroup`), so "cut" quietly also matches "Cutting Wax" —
 * and a rule set wrong here becomes a wrong number in a stylist's hand a month later, which is
 * exactly the failure this whole feature exists to prevent. So the preview runs the rule
 * against real recorded work and shows both the total and the counts that produced it, before
 * anything is saved.
 *
 * ── SERVER SCOPE ────────────────────────────────────────────────────────────────────────
 *
 * Nothing here is trusted to enforce anything. get_staff_earnings() refuses a colleague's
 * earnings to a STAFF caller, staff_salary_rules has no UPDATE policy at all, and its INSERT
 * policy is OWNER-only (migration 028). The role checks below only decide what to draw.
 */

interface StaffMember {
  userId: string;
  name: string;
  role: string;
}

interface EffectiveRule {
  rules: SalaryRule[];
  effectiveFrom: string;
  note: string | null;
}

/** First and last day of a month offset from this one, as local 'YYYY-MM-DD'. */
function monthBounds(monthsAgo: number): { from: string; to: string; label: string } {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth() - monthsAgo, 1);
  const end = new Date(now.getFullYear(), now.getMonth() - monthsAgo + 1, 0);
  return {
    from: toDateString(start),
    to: toDateString(end),
    label: start.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }),
  };
}

async function fetchEffectiveRule(userId: string, asOf: string): Promise<EffectiveRule | null> {
  const { data, error } = await supabase.rpc('get_effective_salary_rules', {
    p_user_id: userId,
    p_as_of: asOf,
  });
  if (error || !data || data.length === 0) return null;
  const row = data[0] as { rules: SalaryRule[]; effective_from: string; note: string | null };
  return { rules: row.rules ?? [], effectiveFrom: row.effective_from, note: row.note };
}

async function fetchEarnings(userId: string | null, from: string, to: string): Promise<EarningRow[]> {
  // The self-only wrapper when asking about yourself: it has no user-id parameter at all, so a
  // stylist's request cannot be pointed at a colleague even by a tampered client.
  const { data, error } = userId
    ? await supabase.rpc('get_staff_earnings', { p_user_id: userId, p_from: from, p_to: to })
    : await supabase.rpc('get_my_earnings', { p_from: from, p_to: to });
  if (error || !data) return [];
  return data as EarningRow[];
}

export default function SalaryRulesScreen({ onBack }: { onBack?: () => void }) {
  const { workspace, user } = useAuth();
  const caps = capabilitiesFor(workspace?.planCode, workspace?.role);
  const [editing, setEditing] = useState<StaffMember | null>(null);

  // Fails loudly in dev if this file's arithmetic and commission_calc.py have drifted. Cheap
  // enough to run on mount, and the one place a developer is guaranteed to see it.
  useEffect(() => {
    if (import.meta.env.DEV) salaryDevSelfCheck();
  }, []);

  if (!caps.canSetSalaryRules) return <MyPayView onBack={onBack} />;
  if (editing) return <RuleEditor member={editing} onBack={() => setEditing(null)} />;
  return <StaffRuleList onBack={onBack} onPick={setEditing} currentUserId={user?.id} />;
}

/* ─────────────────────────────────────────────────────────────────────────────
   OWNER — the roster, each with its current rule
   ───────────────────────────────────────────────────────────────────────────── */

function StaffRuleList({
  onBack, onPick, currentUserId,
}: { onBack?: () => void; onPick: (m: StaffMember) => void; currentUserId?: string }) {
  const { workspace } = useAuth();
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [rules, setRules] = useState<Record<string, EffectiveRule | null>>({});
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!workspace?.orgId) return;
      setLoading(true);

      const { data } = await supabase
        .from('memberships')
        .select('user_id, role, users(full_name)')
        .eq('org_id', workspace.orgId)
        .eq('is_active', true);

      const members: StaffMember[] = ((data ?? []) as unknown as {
        user_id: string; role: string; users: { full_name: string } | null;
      }[]).map(m => ({
        userId: m.user_id,
        name: m.users?.full_name || 'Unnamed',
        role: m.role,
      }));

      const today = toDateString(new Date());
      const resolved = await Promise.all(
        members.map(async m => [m.userId, await fetchEffectiveRule(m.userId, today)] as const)
      );

      if (cancelled) return;
      setStaff(members);
      setRules(Object.fromEntries(resolved));
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [workspace?.orgId]);

  return (
    <DetailScreen
      title="Salaries & commission"
      onBack={onBack}
      intro="Set how each person's pay is worked out. They can see their own — and ask the assistant how it was calculated — but only you can change it."
    >
      {loading ? (
        <div className="set-group"><div className="set-list"><SkeletonRows count={4} /></div></div>
      ) : staff.length === 0 ? (
        <Empty title="No staff yet" text="Invite your team from More → Unused invites, then set their pay here." />
      ) : (
        <Group label="Your team">
          {staff.map(m => {
            const rule = rules[m.userId];
            return (
              <Row
                key={m.userId}
                icon={<Wallet size={19} />}
                label={m.name + (m.userId === currentUserId ? ' (you)' : '')}
                hint={m.role}
                value={rule ? describeRules(rule.rules) : 'Not set'}
                onClick={() => onPick(m)}
              />
            );
          })}
        </Group>
      )}

      <div style={{ marginTop: '1.25rem' }}>
        <Notice icon={<Info size={17} />} title="Pay history is never rewritten">
          Changing someone's pay adds a new rule from today onwards. Last month keeps the rule it
          was actually paid on, so a figure you have already told someone can't change behind you.
        </Notice>
      </div>
    </DetailScreen>
  );
}

/* ─────────────────────────────────────────────────────────────────────────────
   OWNER — the editor
   ───────────────────────────────────────────────────────────────────────────── */

function RuleEditor({ member, onBack }: { member: StaffMember; onBack: () => void }) {
  const { workspace, user } = useAuth();
  const [base, setBase] = useState('');
  const [rows, setRows] = useState<SalaryRule[]>([]);
  const [existing, setExisting] = useState<EffectiveRule | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const [earnings, setEarnings] = useState<EarningRow[] | null>(null);

  const lastMonth = monthBounds(1);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const today = toDateString(new Date());
      const [rule, rowsData] = await Promise.all([
        fetchEffectiveRule(member.userId, today),
        fetchEarnings(member.userId, lastMonth.from, lastMonth.to),
      ]);
      if (cancelled) return;
      setExisting(rule);
      if (rule) {
        const flat = rule.rules.find(r => r.kind === 'flat_base');
        setBase(flat?.amount != null ? String(flat.amount) : '');
        setRows(rule.rules.filter(r => r.kind !== 'flat_base'));
      }
      setEarnings(rowsData);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [member.userId, lastMonth.from, lastMonth.to]);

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

  // Derived, not stored: the preview is a pure function of the fetched rows and whatever is
  // currently typed in the form, so it recomputes as you type with no request per keystroke and
  // no chance of showing a total that belongs to an earlier version of the rule.
  const preview = useMemo<SalaryBreakdown | null>(() => {
    if (!earnings) return null;
    const rules = buildRules();
    if (rules.length === 0) return null;
    return computeSalary(earnings, rules);
  }, [earnings, buildRules]);

  async function handleSave() {
    if (!workspace?.orgId || !workspace?.branchId || !user?.id) return;
    const rules = buildRules();
    if (rules.length === 0) {
      setError('Add a base salary or at least one rule.');
      return;
    }

    setSaving(true);
    setError('');
    const today = toDateString(new Date());

    // Same-day replace. staff_salary_rules is insert-only and UNIQUE on
    // (branch_id, user_id, effective_from), so a second edit today would collide — and a typo
    // corrected within the minute is not a pay change worth keeping in history. Any PREVIOUS
    // day's row is left untouched, which is what keeps last month's figure stable.
    const { error: delErr } = await supabase
      .from('staff_salary_rules')
      .delete()
      .eq('branch_id', workspace.branchId)
      .eq('user_id', member.userId)
      .eq('effective_from', today);

    if (delErr) {
      setSaving(false);
      setError('Could not save. Check your connection and try again.');
      return;
    }

    const { error: insErr } = await supabase.from('staff_salary_rules').insert({
      org_id: workspace.orgId,
      branch_id: workspace.branchId,
      user_id: member.userId,
      rules,
      effective_from: today,
      created_by_user_id: user.id,
    });

    setSaving(false);
    if (insErr) {
      // The CHECK constraint is the likely cause and its message is not for a salon owner.
      console.error('Failed to save salary rules:', insErr);
      setError('Could not save that rule. Check the amounts and try again.');
      return;
    }
    onBack();
  }

  if (loading) {
    return (
      <DetailScreen title={member.name} onBack={onBack}>
        <div className="set-group"><div className="set-list"><SkeletonRows count={3} /></div></div>
      </DetailScreen>
    );
  }

  return (
    <DetailScreen
      title={member.name}
      onBack={onBack}
      intro="Pay is worked out from what they actually did. Add a fixed monthly amount, a rate per service, or a share of what a service brings in — or any combination."
    >
      {error && (
        <div style={{ marginTop: '1.25rem' }}>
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
          <div className="sal-rule-row" key={i}>
            <input
              className="sal-input sal-input-group"
              placeholder="Service name, e.g. haircut"
              value={r.group ?? ''}
              onChange={e => setRows(prev => prev.map((x, j) => j === i ? { ...x, group: e.target.value } : x))}
            />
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
                onChange={e => {
                  const v = e.target.value === '' ? undefined : Number(e.target.value);
                  setRows(prev => prev.map((x, j) => j === i
                    ? (x.kind === 'per_item' ? { ...x, amount: v } : { ...x, percent: v })
                    : x));
                }}
              />
            </div>
            <button
              type="button"
              className="sal-remove"
              aria-label="Remove this rule"
              onClick={() => setRows(prev => prev.filter((_, j) => j !== i))}
            >
              <Trash2 size={17} />
            </button>
          </div>
        ))}

        <div className="sal-add-row">
          <button
            type="button"
            className="sal-add"
            onClick={() => setRows(prev => [...prev, { kind: 'per_item', group: '', amount: undefined }])}
          >
            <Plus size={16} /> Rate per service
          </button>
          <button
            type="button"
            className="sal-add"
            onClick={() => setRows(prev => [...prev, { kind: 'percent_of_value', group: '', percent: undefined }])}
          >
            <Plus size={16} /> Share of the bill
          </button>
        </div>
      </Group>

      {/* The preview. Real work, real numbers, before anything is saved. */}
      <Group label={`If this rule had applied in ${lastMonth.label}`}>
        {!earnings || earnings.length === 0 ? (
          <div className="sal-empty-hint">
            No completed bills for {member.name} in {lastMonth.label}, so there's nothing to work
            it out from yet. The rule still applies from today.
          </div>
        ) : preview && preview.totalPaise !== null ? (
          <Breakdown breakdown={preview} rows={earnings} />
        ) : (
          <div className="sal-empty-hint">Add a base salary or a rule to see what it would pay.</div>
        )}
      </Group>

      <div className="sal-actions">
        <button type="button" className="sal-save" disabled={saving} onClick={handleSave}>
          {saving ? 'Saving…' : existing ? 'Update from today' : 'Save'}
        </button>
      </div>
    </DetailScreen>
  );
}

/* ─────────────────────────────────────────────────────────────────────────────
   STAFF — my own pay
   ───────────────────────────────────────────────────────────────────────────── */

function MyPayView({ onBack }: { onBack?: () => void }) {
  const [rule, setRule] = useState<EffectiveRule | null>(null);
  const [rows, setRows] = useState<EarningRow[]>([]);
  const [loading, setLoading] = useState(true);
  const thisMonth = monthBounds(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [r, e] = await Promise.all([
        supabase.rpc('get_my_salary_rules', { p_as_of: toDateString(new Date()) }),
        fetchEarnings(null, thisMonth.from, thisMonth.to),
      ]);
      if (cancelled) return;
      const row = (r.data as { rules: SalaryRule[]; effective_from: string; note: string | null }[] | null)?.[0];
      setRule(row ? { rules: row.rules ?? [], effectiveFrom: row.effective_from, note: row.note } : null);
      setRows(e);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [thisMonth.from, thisMonth.to]);

  const breakdown = rule ? computeSalary(rows, rule.rules) : null;

  return (
    <DetailScreen title="My pay" onBack={onBack} intro={`${thisMonth.label}, so far.`}>
      {loading ? (
        <div className="set-group"><div className="set-list"><SkeletonRows count={3} /></div></div>
      ) : !rule ? (
        /* The one thing this screen must never do is show ₹0 here. "No rule set" and "you
           earned nothing" are different facts, and only one of them is true. */
        <Notice icon={<Info size={17} />} title="Your pay isn't set up yet">
          Nobody has recorded how your pay is worked out, so we can't show a figure — showing ₹0
          would be wrong, not empty. Ask the owner to set it in More → Salaries & commission.
          {rows.length > 0 && ` Your ${rows.length} completed service${rows.length === 1 ? '' : 's'} this month are all recorded.`}
        </Notice>
      ) : breakdown && breakdown.totalPaise !== null ? (
        <>
          <div className="sal-total-card">
            <div className="sal-total-label">Earned so far this month</div>
            <div className="sal-total-value">{formatPaise(breakdown.totalPaise)}</div>
          </div>
          <Group label="How that's worked out">
            <Breakdown breakdown={breakdown} rows={rows} />
          </Group>
          <div style={{ marginTop: '1.25rem' }}>
            <Notice icon={<Info size={17} />}>
              Based on the rule set on {new Date(rule.effectiveFrom).toLocaleDateString('en-IN', {
                day: 'numeric', month: 'long', year: 'numeric',
              })}
              {rule.note ? ` — ${rule.note}` : ''}. Ask the assistant "how was my salary
              calculated?" for the full list of services.
            </Notice>
          </div>
        </>
      ) : (
        <Empty title="Nothing recorded yet" text="Once bills are raised with your name on them, your pay will show here." />
      )}
    </DetailScreen>
  );
}

/* ─────────────────────────────────────────────────────────────────────────────
   Shared derivation renderer — one implementation, so the owner's preview and the
   stylist's own view cannot present the same arithmetic differently.
   ───────────────────────────────────────────────────────────────────────────── */

function Breakdown({ breakdown, rows }: { breakdown: SalaryBreakdown; rows: EarningRow[] }) {
  const [openStep, setOpenStep] = useState<number | null>(null);

  return (
    <div className="sal-breakdown">
      {breakdown.steps.map((s, i) => (
        <div key={i}>
          <button
            type="button"
            className="sal-step"
            onClick={() => setOpenStep(openStep === i ? null : i)}
            disabled={s.matchedRowIndices.length === 0}
          >
            <span className="sal-step-label">{s.label}</span>
            <span className="sal-step-formula">{s.formula}</span>
            <span className="sal-step-value">{formatPaise(s.paise)}</span>
            {s.matchedRowIndices.length > 0 && <ChevronRight size={15} className="sal-step-chevron" />}
          </button>

          {/* "Which 14 haircuts?" — the same question matched_row_indices exists to answer in
              commission_calc.py. A total nobody can drill into is a number you have to take on
              faith, and pay is the last place for that. */}
          {openStep === i && (
            <ul className="sal-step-rows">
              {s.matchedRowIndices.map(ri => (
                <li key={ri}>
                  <span>{rows[ri].item_name}</span>
                  <span>×{rows[ri].quantity}</span>
                  <span>{formatPaise(Math.round(Number(rows[ri].revenue) * 100))}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}

      <div className="sal-step sal-step-total">
        <span className="sal-step-label">Total</span>
        <span className="sal-step-value">
          {breakdown.totalPaise !== null ? formatPaise(breakdown.totalPaise) : '—'}
        </span>
      </div>
    </div>
  );
}
