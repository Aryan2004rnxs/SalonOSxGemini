import { useState, useEffect, useMemo } from 'react';
import { Info, ChevronRight, Wallet } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { capabilitiesFor } from '../../lib/capabilities';
import { toDateString } from '../../lib/dates';
import {
  computeSalary, describeRules, formatPaise, salaryDevSelfCheck,
  type SalaryRule, type EarningRow, type SalaryBreakdown, type PayCycleType,
} from '../../lib/salary';
import { fetchEarnings } from '../../lib/salaryData';
import { DetailScreen, Group, Row, Notice, Empty, SkeletonRows } from '../settings/primitives';
import PayslipBreakdown, { type PayslipAdjustment, type PayslipAnomalies, type PayslipStep } from '../settings/PayslipBreakdown';
import PersonPayDetail from './salary-rules/PersonPayDetail';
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

export interface StaffMember {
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

export default function SalaryRulesScreen({
  onBack, onOpenPayroll,
}: { onBack?: () => void; onOpenPayroll?: () => void }) {
  const { workspace, user } = useAuth();
  const caps = capabilitiesFor(workspace?.planCode, workspace?.role);
  const [selected, setSelected] = useState<StaffMember | null>(null);

  // Fails loudly in dev if this file's arithmetic and commission_calc.py have drifted. Cheap
  // enough to run on mount, and the one place a developer is guaranteed to see it.
  useEffect(() => {
    if (import.meta.env.DEV) salaryDevSelfCheck();
  }, []);

  if (!caps.canSetSalaryRules) return <MyPayView onBack={onBack} />;
  if (selected) {
    return (
      <PersonPayDetail
        member={selected}
        onBack={() => setSelected(null)}
        onOpenPayroll={onOpenPayroll}
      />
    );
  }
  return <StaffRuleList onBack={onBack} onPick={setSelected} currentUserId={user?.id} />;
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
          Open a person to see every rule they've had, each with its own dates. A rule can be
          edited freely until part of its period has been paid out — after that it locks, so a
          figure you have already told someone can't change behind you.
        </Notice>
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
export function GroupMatches({ group, menu }: { group?: string; menu: string[] }) {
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
  steps_snapshot: PayslipStep[];
  rules_snapshot: { segment_from: string; segment_to: string; rules: unknown[] }[];
  anomalies: PayslipAnomalies;
  adjustments: PayslipAdjustment[];
  gross_amount: number;
  adjustments_total: number;
  net_amount: number;
  finalised_at: string | null;
}

/** One of MY OWN rows from `staff_salary_rules` (migration 039) — a closed, non-overlapping
 *  interval, not just "the one currently in force". */
interface MyRuleRow {
  id: string;
  rules: SalaryRule[];
  effective_from: string;
  effective_to: string | null;
  pay_cycle_type: PayCycleType;
  pay_cycle_days: number | null;
}

function ruleRangeLabel(row: { effective_from: string; effective_to: string | null }): string {
  const from = new Date(row.effective_from).toLocaleDateString('en-IN', {
    day: 'numeric', month: 'short', year: 'numeric',
  });
  const to = row.effective_to
    ? new Date(row.effective_to).toLocaleDateString('en-IN', {
        day: 'numeric', month: 'short', year: 'numeric',
      })
    : 'present';
  return `${from} → ${to}`;
}

/** Read-only content for one of my own rule rows — plain fields, not a live preview. Seeing a
 *  live "what would this pay me against my own recorded work" preview here is the estimate
 *  section below already does; this is just "what does the rule itself say". */
function MyRuleDetail({ row }: { row: MyRuleRow }) {
  return (
    <div className="sal-breakdown">
      {row.rules.map((r, i) => (
        <div className="sal-step" key={i}>
          <span className="sal-step-label">{r.kind === 'flat_base' ? 'Base' : (r.group || '—')}</span>
          <span className="sal-step-formula">
            {r.kind === 'flat_base' ? 'Fixed amount'
              : r.kind === 'per_item' ? 'Rate per service'
              : '% of the bill'}
          </span>
          <span className="sal-step-value">
            {r.kind === 'percent_of_value'
              ? `${r.percent}%`
              : formatPaise(Math.round((r.amount ?? 0) * 100))}
          </span>
        </div>
      ))}
      {row.pay_cycle_type !== 'NONE' && (
        <div className="sal-step">
          <span className="sal-step-label">Pay cycle</span>
          <span className="sal-step-value">
            {row.pay_cycle_type === 'CALENDAR_MONTH' ? 'Calendar month' : `Every ${row.pay_cycle_days} days`}
          </span>
        </div>
      )}
    </div>
  );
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
  const { user } = useAuth();
  const [monthsAgo, setMonthsAgo] = useState(0);
  const [rule, setRule] = useState<EffectiveRule | null>(null);
  const [rows, setRows] = useState<EarningRow[]>([]);
  const [payslips, setPayslips] = useState<PublishedPayslip[]>([]);
  const [openSlip, setOpenSlip] = useState<string | null>(null);
  const [myRules, setMyRules] = useState<MyRuleRow[]>([]);
  const [openRuleId, setOpenRuleId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Six months back is as far as the month picker goes: beyond that, a published payslip is the
  // only figure worth showing anyway, and those are listed regardless of age.
  const months = useMemo(() => [0, 1, 2, 3, 4, 5].map(monthBounds), []);
  const period = months[monthsAgo];

  // The rule history doesn't depend on which month is picked, so it's fetched once rather than
  // re-fetched on every month click. Explicitly scoped to this user's own id rather than relying
  // solely on RLS: a MANAGER also lands on this screen (only OWNER gets the roster), and RLS
  // grants a MANAGER branch-wide read of staff_salary_rules — an unfiltered select here would
  // show them everyone's rules under a "Your pay rules" heading.
  useEffect(() => {
    let cancelled = false;
    if (!user?.id) return;
    (async () => {
      const { data } = await supabase
        .from('staff_salary_rules')
        .select('id, rules, effective_from, effective_to, pay_cycle_type, pay_cycle_days')
        .eq('user_id', user.id)
        .order('effective_from', { ascending: false });
      if (!cancelled) setMyRules((data ?? []) as unknown as MyRuleRow[]);
    })();
    return () => { cancelled = true; };
  }, [user?.id]);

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
          .select('id, period_from, period_to, status, steps_snapshot, rules_snapshot, anomalies,'
                  + ' adjustments, gross_amount, adjustments_total, net_amount, finalised_at')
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
      {/* ── Your own rule history — what you're owed, not what you were paid ───── */}
      {myRules.length > 0 && (
        <Group label="Your pay rules">
          {myRules.map(r => (
            <div key={r.id}>
              <Row
                icon={<Wallet size={19} />}
                label={ruleRangeLabel(r)}
                hint={describeRules(r.rules)}
                onClick={() => setOpenRuleId(openRuleId === r.id ? null : r.id)}
              />
              {openRuleId === r.id && <MyRuleDetail row={r} />}
            </div>
          ))}
          <p className="sal-help" style={{ padding: '0 1.25rem 0.75rem' }}>
            Only the owner can change these. Ask the assistant "how was my salary calculated?"
            for the full derivation on a specific payslip.
          </p>
        </Group>
      )}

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
              {openSlip === p.id && (
                <PayslipBreakdown
                  stepsSnapshot={p.steps_snapshot ?? []}
                  rulesSnapshotSpans={p.rules_snapshot?.length ?? 0}
                  adjustments={p.adjustments ?? []}
                  adjustmentsTotal={p.adjustments_total}
                  grossAmount={p.gross_amount}
                  netAmount={p.net_amount}
                  anomalies={p.anomalies}
                />
              )}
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

/* ─────────────────────────────────────────────────────────────────────────────
   Shared derivation renderer — one implementation, so the owner's preview and the
   stylist's own view cannot present the same arithmetic differently.
   ───────────────────────────────────────────────────────────────────────────── */

export function Breakdown({ breakdown, rows }: { breakdown: SalaryBreakdown; rows: EarningRow[] }) {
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
