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
// Its own stylesheet, because the `.sal-*` classes live in pure-billing.css and this screen is
// now rendered from TWO places: PureMoreScreen (Counter plan) and SettingsPage (every other
// plan). Relying on the parent to have imported the CSS worked while there was one parent.
import './pure-billing.css';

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
  /** The salon's active service names, so a group can be shown resolving to real menu items
   *  instead of being typed blind into a substring match. */
  const [menu, setMenu] = useState<string[]>([]);

  const lastMonth = monthBounds(1);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const today = toDateString(new Date());
      const [rule, rowsData, catalog] = await Promise.all([
        fetchEffectiveRule(member.userId, today),
        fetchEarnings(member.userId, lastMonth.from, lastMonth.to),
        supabase.from('catalog_items').select('name')
          .eq('is_active', true).eq('type', 'SERVICE').order('name'),
      ]);
      if (cancelled) return;
      setExisting(rule);
      if (rule) {
        const flat = rule.rules.find(r => r.kind === 'flat_base');
        setBase(flat?.amount != null ? String(flat.amount) : '');
        setRows(rule.rules.filter(r => r.kind !== 'flat_base'));
      }
      setEarnings(rowsData);
      setMenu(((catalog.data ?? []) as { name: string }[]).map(c => c.name).filter(Boolean));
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
          <div className="sal-rule-row-v2" key={i}>
            {/* KIND, and it is now CHANGEABLE. Two identically-styled dashed "add" buttons used to
                be the only way to choose, and once a row existed the kind was fixed — a wrong
                pick meant deleting the row and starting again, having first worked out which of
                two visually identical buttons you had pressed. */}
            <div className="sal-kind">
              <button
                type="button"
                className={`sal-kind-opt ${r.kind === 'per_item' ? 'sal-kind-on' : ''}`}
                aria-pressed={r.kind === 'per_item'}
                onClick={() => setRows(prev => prev.map((x, j) => j === i
                  ? { kind: 'per_item', group: x.group, amount: x.amount ?? x.percent } : x))}
              >
                ₹ per service
              </button>
              <button
                type="button"
                className={`sal-kind-opt ${r.kind === 'percent_of_value' ? 'sal-kind-on' : ''}`}
                aria-pressed={r.kind === 'percent_of_value'}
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
                onChange={e => setRows(prev => prev.map((x, j) => j === i ? { ...x, group: e.target.value } : x))}
              />
              {/* Native datalist: suggests real menu names without replacing free text, because a
                  group is deliberately allowed to be a partial word covering several items. */}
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

            <GroupMatches group={r.group} menu={menu} />
          </div>
        ))}

        <div className="sal-add-row">
          <button
            type="button"
            className="sal-add"
            onClick={() => setRows(prev => [...prev, { kind: 'per_item', group: '', amount: undefined }])}
          >
            <Plus size={16} /> Add a rule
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

/**
 * What a typed group actually catches, resolved against the live menu as you type.
 *
 * Group matching is case-insensitive SUBSTRING in all four implementations — salary.ts's
 * `rowsInGroup`, salary.py's `_tag_rows`, and migration 033's `evaluate_salary_rules`. That is
 * deliberate: salon catalogues are hand-typed, the same cut is "Haircut", "Hair Cut" and "H.Cut"
 * across three branches, and an owner who says "₹20 per haircut" means all of them.
 *
 * But it is also invisible, and invisible substring matching is how "cut" quietly starts paying
 * commission on "Cutting Wax". So the resolved set is shown here, before anything is saved —
 * which is the same disclosure doc 09 §3 requires of the AI's derivation card, for the same
 * reason: the disagreement is almost never about the arithmetic, it is about what got counted.
 */
function GroupMatches({ group, menu }: { group?: string; menu: string[] }) {
  const needle = (group ?? '').trim().toLowerCase();
  if (!needle) {
    return <div className="sal-matches sal-matches-idle">Type a service name to see what it covers.</div>;
  }
  const hits = menu.filter(n => n.toLowerCase().includes(needle));
  if (hits.length === 0) {
    return (
      <div className="sal-matches sal-matches-none">
        Nothing on your menu matches “{group}” — this rule would pay nothing. Check the spelling.
      </div>
    );
  }
  return (
    <div className="sal-matches">
      Covers {hits.length} service{hits.length === 1 ? '' : 's'}: {hits.slice(0, 8).join(', ')}
      {hits.length > 8 ? ` and ${hits.length - 8} more` : ''}
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────────────────────
   STAFF — my own pay
   ───────────────────────────────────────────────────────────────────────────── */

interface PublishedPayslip {
  id: string;
  period_from: string;
  period_to: string;
  status: 'FINALISED' | 'PAID';
  steps_snapshot: { kind: string; label: string; formula: string; amount: number;
                    matched_lines?: number; segment_from?: string; segment_to?: string }[];
  adjustments: { kind: string; label: string; amount: number }[];
  gross_amount: number;
  adjustments_total: number;
  net_amount: number;
  finalised_at: string | null;
}

/**
 * My pay — two different kinds of number, deliberately never blended.
 *
 * A PUBLISHED PAYSLIP is a frozen snapshot (migration 033). It is what the owner stood behind, it
 * cannot move, and it is read straight off `payroll_runs` — no arithmetic runs here at all. RLS
 * only ever returns a person's own FINALISED/PAID rows, so a draft the owner is still checking
 * stays invisible.
 *
 * AN ESTIMATE is this screen computing a figure live from the current rule and recorded work. It
 * is useful — "how am I doing this month?" — and it is NOT a payslip.
 *
 * Before 033 this screen only ever showed the estimate, which meant a stylist could open the app
 * and see a figure that differed from the payslip they had already been given, because an invoice
 * had been edited in between. That is the exact failure migration 028's header is about, and it
 * needed the snapshot to fix rather than better wording.
 */
function MyPayView({ onBack }: { onBack?: () => void }) {
  const [monthsAgo, setMonthsAgo] = useState(0);
  const [rule, setRule] = useState<EffectiveRule | null>(null);
  const [rows, setRows] = useState<EarningRow[]>([]);
  const [payslips, setPayslips] = useState<PublishedPayslip[]>([]);
  const [openSlip, setOpenSlip] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Six months back is as far as the month picker goes: beyond that, a published payslip is the
  // only figure worth showing anyway, and those are listed regardless of age.
  const months = useMemo(() => [0, 1, 2, 3, 4, 5].map(monthBounds), []);
  const period = months[monthsAgo];

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      const [r, e, slips] = await Promise.all([
        // The rule as at the END of the selected month — the one that period was actually paid on.
        supabase.rpc('get_my_salary_rules', { p_as_of: period.to }),
        fetchEarnings(null, period.from, period.to),
        // RLS returns only this person's FINALISED/PAID rows, so no status filter is needed here
        // and adding one would imply the draft was merely hidden rather than unreadable.
        supabase
          .from('payroll_runs')
          .select('id, period_from, period_to, status, steps_snapshot, adjustments,'
                  + ' gross_amount, adjustments_total, net_amount, finalised_at')
          .order('period_from', { ascending: false })
          .limit(24),
      ]);
      if (cancelled) return;
      const row = (r.data as { rules: SalaryRule[]; effective_from: string; note: string | null }[] | null)?.[0];
      setRule(row ? { rules: row.rules ?? [], effectiveFrom: row.effective_from, note: row.note } : null);
      setRows(e);
      setPayslips((slips.data ?? []) as unknown as PublishedPayslip[]);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [period.from, period.to]);

  const breakdown = rule ? computeSalary(rows, rule.rules) : null;

  /** Does a published payslip already cover the month being viewed? If so the estimate is
   *  redundant at best and contradictory at worst, so it is replaced by a pointer to the payslip. */
  const coveringSlip = payslips.find(
    p => p.period_from <= period.from && p.period_to >= period.to
  );

  return (
    <DetailScreen title="My pay" onBack={onBack}>
      {/* ── Published payslips: the authoritative record ───────────────────────── */}
      {payslips.length > 0 && (
        <Group label="Your payslips">
          {payslips.map(p => (
            <div key={p.id}>
              <Row
                icon={<Wallet size={19} />}
                label={`${new Date(p.period_from).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })} – ${new Date(p.period_to).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}`}
                hint={p.status === 'PAID' ? 'Paid' : 'Published — not yet marked paid'}
                value={formatPaise(Math.round(Number(p.net_amount) * 100))}
                onClick={() => setOpenSlip(openSlip === p.id ? null : p.id)}
              />
              {openSlip === p.id && <SnapshotBreakdown slip={p} />}
            </div>
          ))}
          <p className="sal-help" style={{ padding: '0 1.25rem 0.75rem' }}>
            These are final. They were worked out when the period closed and do not change
            afterwards, even if a bill is corrected later.
          </p>
        </Group>
      )}

      {/* ── The estimate, for a month you pick ────────────────────────────────── */}
      <div className="set-group">
        <div className="pay-presets">
          {months.map((m, i) => (
            <button
              key={m.from}
              type="button"
              className={`pb-cat ${monthsAgo === i ? 'pb-cat-on' : ''}`}
              onClick={() => setMonthsAgo(i)}
            >
              {i === 0 ? 'This month' : m.label.replace(/ \d{4}$/, '')}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="set-group"><div className="set-list"><SkeletonRows count={3} /></div></div>
      ) : coveringSlip ? (
        <Notice icon={<Info size={17} />} title={`${period.label} has been paid`}>
          Your payslip for this period is above — {formatPaise(Math.round(Number(coveringSlip.net_amount) * 100))}.
          That is the final figure, so there is no estimate to show.
        </Notice>
      ) : !rule ? (
        /* The one thing this screen must never do is show ₹0 here. "No rule set" and "you
           earned nothing" are different facts, and only one of them is true. */
        <Notice icon={<Info size={17} />} title="Your pay isn't set up yet">
          Nobody has recorded how your pay is worked out, so we can't show a figure — showing ₹0
          would be wrong, not empty. Ask the owner to set it in More → Salaries & commission.
          {rows.length > 0 && ` Your ${rows.length} completed service${rows.length === 1 ? '' : 's'} in ${period.label} are all recorded.`}
        </Notice>
      ) : breakdown && breakdown.totalPaise !== null ? (
        <>
          <div className="sal-total-card">
            {/* Labelled an ESTIMATE, always. This figure moves as more bills are raised and can
                differ from what is eventually published. */}
            <div className="sal-total-label">
              Estimate for {period.label}{monthsAgo === 0 ? ', so far' : ''}
            </div>
            <div className="sal-total-value">{formatPaise(breakdown.totalPaise)}</div>
          </div>
          <Group label="How that's worked out">
            <Breakdown breakdown={breakdown} rows={rows} />
          </Group>
          <div style={{ marginTop: '1.25rem' }}>
            <Notice icon={<Info size={17} />} title="This is an estimate, not a payslip">
              Worked out from the rule set on {new Date(rule.effectiveFrom).toLocaleDateString('en-IN', {
                day: 'numeric', month: 'long', year: 'numeric',
              })}
              {rule.note ? ` — ${rule.note}` : ''}, and from the services recorded so far. Your
              actual payslip is issued when the period closes. Ask the assistant "how was my
              salary calculated?" for the full list of services.
            </Notice>
          </div>
        </>
      ) : (
        <Empty
          title={`Nothing recorded in ${period.label}`}
          text="Once bills are raised with your name on them, your pay will show here."
        />
      )}
    </DetailScreen>
  );
}

/**
 * A published payslip's derivation, read from the snapshot.
 *
 * A separate renderer from `Breakdown` on purpose. Breakdown takes a live `SalaryBreakdown` and
 * can drill into the rows behind each step; a snapshot stores per-step counts rather than row
 * indices, and — more importantly — it must render only what was frozen. Reaching back into
 * today's invoices to enrich a published payslip is precisely how the figure would start moving
 * again.
 */
function SnapshotBreakdown({ slip }: { slip: PublishedPayslip }) {
  const money = (n: number | string) => formatPaise(Math.round(Number(n) * 100));
  const spans = new Set(
    (slip.steps_snapshot ?? []).map(s => s.segment_from).filter(Boolean)
  );

  return (
    <div className="sal-breakdown">
      {(slip.steps_snapshot ?? []).map((s, i) => (
        <div className="sal-step" key={i}>
          <span className="sal-step-label">{s.kind === 'flat_base' ? 'Base' : s.label}</span>
          <span className="sal-step-formula">
            {s.formula}
            {/* Only shown when the rule actually changed mid-period, or two "Base" rows would
                read as a duplicate rather than as a raise. */}
            {spans.size > 1 && s.segment_from
              ? ` · ${new Date(s.segment_from).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}–${new Date(s.segment_to!).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`
              : ''}
          </span>
          <span className="sal-step-value">{money(s.amount)}</span>
        </div>
      ))}

      {(slip.adjustments ?? []).map((a, i) => (
        <div className="sal-step" key={`adj-${i}`}>
          <span className="sal-step-label">{a.label}</span>
          <span className="sal-step-formula">
            {a.kind === 'BONUS' ? 'Bonus'
              : a.kind === 'DEDUCTION' ? 'Deduction'
              : a.kind === 'ADVANCE' ? 'Advance already taken'
              : 'Correction'}
          </span>
          <span className="sal-step-value">
            {a.kind === 'DEDUCTION' || a.kind === 'ADVANCE' ? '−' : ''}{money(Math.abs(a.amount))}
          </span>
        </div>
      ))}

      <div className="sal-step sal-step-total">
        <span className="sal-step-label">Total paid</span>
        <span className="sal-step-value">{money(slip.net_amount)}</span>
      </div>
    </div>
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
