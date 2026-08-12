import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, Info, Plus, Trash2, Wallet } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { formatPaise } from '../../lib/salary';
import { DetailScreen, Empty, Notice, Row, SkeletonRows } from './primitives';
import '../pure-billing/pure-billing.css';

/**
 * Payroll — migration 033.
 *
 * ── WHY THIS IS A COVERAGE SCREEN AND NOT A CALENDAR ────────────────────────────────────────
 * An Indian salon does not fix pay at the start of a month. Rates get renegotiated
 * mid-conversation, people leave on a Tuesday, and a payout might cover 1-30, then 1-14, then
 * 15-27. So there is no pay cycle in the schema at all — a period is just two dates, and the
 * presets below are shortcuts for filling them in.
 *
 * That means the owner's real question is not "did we run August", it is "have I paid everyone
 * for everything?". `payroll_coverage()` answers that directly — uncovered days per person — and
 * a mid-period leaver then needs no special handling: run 1-18, finalise, coverage complete.
 *
 * ── WHAT THIS SCREEN DOES NOT DO ────────────────────────────────────────────────────────────
 * It does not calculate anything. Every figure comes from `compute_payroll()` /
 * `create_payroll_draft()` in Postgres, so a payslip is reproducible from stored inputs and
 * cannot depend on which version of this file was open. The three finalise gates — period must be
 * closed, steps must sum to gross, unmatched work must be acknowledged — are enforced there too;
 * the UI's job is to make the refusal legible rather than to pre-empt it.
 *
 * ── WHY A DRAFT IS HIDDEN FROM THE PERSON IT IS ABOUT ───────────────────────────────────────
 * RLS only shows a staff member their FINALISED payslip. A draft is a working figure the owner is
 * still checking, and showing it would mean a stylist watching their pay change as anomalies get
 * resolved — then asking about a number nobody has stood behind yet.
 */

interface CoverageRow {
  user_id: string;
  full_name: string;
  role: string;
  has_rule: boolean;
  first_uncovered: string | null;
  last_uncovered: string | null;
  uncovered_days: number;
  covered_runs: number;
  last_finalised_to: string | null;
}

type AdjustmentKind = 'BONUS' | 'DEDUCTION' | 'ADVANCE' | 'CORRECTION';

interface Adjustment {
  kind: AdjustmentKind;
  label: string;
  amount: number;
}

interface RunRow {
  id: string;
  user_id: string;
  period_from: string;
  period_to: string;
  status: 'DRAFT' | 'FINALISED' | 'PAID';
  steps_snapshot: { kind: string; label: string; formula: string; amount: number;
                    segment_from?: string; segment_to?: string }[];
  rules_snapshot: { segment_from: string; segment_to: string; rules: unknown[] }[];
  anomalies: {
    unmatched_count?: number; unmatched_value?: number;
    unmatched_lines?: { item_name: string; quantity: string; value: string }[];
    line_discount_total?: number; bill_discount_share_total?: number;
    tax_total?: number; no_rate_card_lines?: number;
    price_deviations?: { item_name: string; billed_at: number; rate_card: number }[];
  };
  adjustments: Adjustment[];
  gross_amount: number;
  adjustments_total: number;
  net_amount: number;
}

const RUN_FIELDS =
  'id, user_id, period_from, period_to, status, steps_snapshot, rules_snapshot, anomalies,' +
  ' adjustments, gross_amount, adjustments_total, net_amount';

/** ₹ from a rupee NUMERIC. formatPaise works in paise, which is what salary.ts stores. */
const rupees = (n: number | string | null | undefined) =>
  formatPaise(Math.round(Number(n ?? 0) * 100));

function iso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Presets, not cycles. Each one only fills the two date fields — nothing downstream knows or
 * cares which button produced them, which is what keeps arbitrary ranges a first-class case
 * rather than an escape hatch.
 *
 * "Last month" and "Up to yesterday" both end on a CLOSED day, because finalise refuses an open
 * period: offering a preset that cannot be published would just teach people to distrust the
 * button.
 */
function presets(): { label: string; from: string; to: string }[] {
  const today = new Date();
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  const firstThis = new Date(today.getFullYear(), today.getMonth(), 1);
  const lastMonthEnd = new Date(today.getFullYear(), today.getMonth(), 0);
  const lastMonthStart = new Date(lastMonthEnd.getFullYear(), lastMonthEnd.getMonth(), 1);
  const fortnight = new Date(today); fortnight.setDate(today.getDate() - 14);
  return [
    { label: 'Last month', from: iso(lastMonthStart), to: iso(lastMonthEnd) },
    { label: 'This month so far', from: iso(firstThis), to: iso(yesterday) },
    { label: 'Last 14 days', from: iso(fortnight), to: iso(yesterday) },
  ];
}

export default function PayrollScreen({ onBack }: { onBack: () => void }) {
  const { workspace } = useAuth();
  const isOwner = workspace?.role === 'OWNER';

  const ps = useMemo(() => presets(), []);
  const [from, setFrom] = useState(ps[0].from);
  const [to, setTo] = useState(ps[0].to);

  const [coverage, setCoverage] = useState<CoverageRow[]>([]);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [openRun, setOpenRun] = useState<RunRow | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  /**
   * Bumped to re-read after a write. Same shape as PureBillPage's loader: an async IIFE with a
   * `cancelled` flag, rather than a useCallback the effect invokes.
   *
   * Two reasons. It keeps setState out of the effect body (React's own guidance — a setState
   * called synchronously there costs an extra render pass every time). And it fixes a real race
   * the useCallback version had: tapping through presets quickly could let a slower earlier fetch
   * resolve last and paint stale coverage over fresh, because nothing invalidated it.
   */
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey(k => k + 1), []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [cov, existing] = await Promise.all([
        supabase.rpc('payroll_coverage', { p_from: from, p_to: to }),
        supabase.from('payroll_runs').select(RUN_FIELDS)
          .lte('period_from', to).gte('period_to', from)
          .order('period_from', { ascending: false }),
      ]);
      if (cancelled) return;
      if (cov.error) {
        console.error('payroll_coverage failed:', cov.error);
        setProblem(cov.error.message);
      }
      setCoverage((cov.data ?? []) as CoverageRow[]);
      setRuns((existing.data ?? []) as unknown as RunRow[]);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [from, to, reloadKey]);

  /** Surfaces the server's own sentence. Every refusal from 033 is written to be read by an
   *  owner — "PERIOD NOT CLOSED: 2026-08-14 has not finished yet" says more than "failed". */
  function fail(err: { message?: string }, fallback: string) {
    console.error(fallback, err);
    setProblem((err.message ?? fallback).replace(/^[A-Z ]+:\s*/, ''));
  }

  async function draft(person: CoverageRow) {
    setBusy(person.user_id);
    setProblem(null);
    const { data, error } = await supabase.rpc('create_payroll_draft', {
      p_user_id: person.user_id, p_from: from, p_to: to,
    });
    setBusy(null);
    if (error) return fail(error, 'create_payroll_draft failed');
    const { data: row } = await supabase.from('payroll_runs').select(RUN_FIELDS)
      .eq('id', data as string).maybeSingle();
    if (row) setOpenRun(row as unknown as RunRow);
    reload();
  }

  const runFor = (userId: string) =>
    runs.find(r => r.user_id === userId && r.period_from === from && r.period_to === to);

  if (openRun) {
    return (
      <RunDetail
        run={openRun}
        personName={coverage.find(c => c.user_id === openRun.user_id)?.full_name ?? 'Staff'}
        canEdit={isOwner}
        onClose={() => { setOpenRun(null); reload(); }}
        onProblem={setProblem}
      />
    );
  }

  return (
    <DetailScreen
      title="Payroll"
      onBack={onBack}
      intro="Pick any two dates and pay for exactly those days. Nothing here is a fixed monthly cycle — the buttons below just fill in the dates."
    >
      {problem && (
        <div style={{ marginTop: '1.25rem' }}>
          <Notice icon={<Info size={17} />}>{problem}</Notice>
        </div>
      )}

      <div className="set-group">
        <div className="pay-presets">
          {ps.map(p => (
            <button
              key={p.label}
              type="button"
              className={`pb-cat ${from === p.from && to === p.to ? 'pb-cat-on' : ''}`}
              onClick={() => { setFrom(p.from); setTo(p.to); }}
            >
              {p.label}
            </button>
          ))}
        </div>
        <div className="set-list">
          <Row label="From" trailing={
            <span className="set-row-value">
              <input className="set-inline-input" type="date" value={from}
                     onChange={e => setFrom(e.target.value)} aria-label="Period from" />
            </span>} />
          <Row label="To" trailing={
            <span className="set-row-value">
              <input className="set-inline-input" type="date" value={to}
                     onChange={e => setTo(e.target.value)} aria-label="Period to" />
            </span>} />
        </div>
        <p className="set-caption">
          A period can only be published once it has finished — you cannot close a range that
          includes today, because work done later would have nowhere to go.
        </p>
      </div>

      {loading ? (
        <div className="set-group"><div className="set-list"><SkeletonRows count={3} /></div></div>
      ) : coverage.length === 0 ? (
        <Empty
          title="Nobody to pay yet"
          text="Add your team under Staff, then set how each person is paid under Salaries & commission."
        />
      ) : (
        <div className="set-group">
          <div className="set-group-label">Who is owed what</div>
          <div className="set-list">
            {coverage.map(person => {
              const run = runFor(person.user_id);
              return (
                <Row
                  key={person.user_id}
                  icon={<Wallet size={19} />}
                  label={person.full_name}
                  hint={
                    !person.has_rule
                      ? 'No pay rule set — set one before you can pay them'
                      : run
                        ? `${run.status === 'DRAFT' ? 'Draft' : run.status === 'PAID' ? 'Paid' : 'Published'} · ${rupees(run.net_amount)}`
                        : person.uncovered_days > 0
                          ? `${person.uncovered_days} unpaid day${person.uncovered_days === 1 ? '' : 's'} in this range`
                          : 'Fully paid for this range'
                  }
                  value={busy === person.user_id ? '…' : undefined}
                  disabled={!isOwner || !person.has_rule || busy !== null}
                  onClick={
                    !isOwner || !person.has_rule
                      ? undefined
                      : run
                        ? () => setOpenRun(run)
                        : () => void draft(person)
                  }
                />
              );
            })}
          </div>
          {!isOwner && (
            <p className="set-caption">
              Only the salon owner can create or publish a payslip. You can see what has been paid.
            </p>
          )}
        </div>
      )}
    </DetailScreen>
  );
}

/* ── One run: the derivation, the anomalies, the adjustments, the gates ───────────────────── */

function RunDetail({ run, personName, canEdit, onClose, onProblem }: {
  run: RunRow; personName: string; canEdit: boolean;
  onClose: () => void; onProblem: (s: string | null) => void;
}) {
  const [current, setCurrent] = useState<RunRow>(run);
  const [adjustments, setAdjustments] = useState<Adjustment[]>(run.adjustments ?? []);
  const [saving, setSaving] = useState(false);
  const locked = current.status !== 'DRAFT';

  const anom = current.anomalies ?? {};
  const unmatched = anom.unmatched_count ?? 0;

  async function refresh() {
    const { data } = await supabase.from('payroll_runs').select(RUN_FIELDS)
      .eq('id', current.id).maybeSingle();
    if (data) {
      setCurrent(data as unknown as RunRow);
      setAdjustments((data as unknown as RunRow).adjustments ?? []);
    }
  }

  async function saveAdjustments(next: Adjustment[]) {
    setAdjustments(next);
    if (locked) return;
    setSaving(true);
    onProblem(null);
    const { error } = await supabase.rpc('set_payroll_adjustments', {
      p_run_id: current.id,
      // Sent as typed; the server signs by kind, so a DEDUCTION cannot become a credit however
      // the amount was entered.
      p_adjustments: next.filter(a => a.label.trim() && Number.isFinite(a.amount)),
    });
    setSaving(false);
    if (error) {
      onProblem((error.message ?? '').replace(/^[A-Z ]+:\s*/, ''));
      void refresh();
      return;
    }
    void refresh();
  }

  async function finalise(acceptUnmatched: boolean) {
    setSaving(true);
    onProblem(null);
    const { error } = await supabase.rpc('finalise_payroll_run', {
      p_run_id: current.id, p_accept_unmatched: acceptUnmatched,
    });
    setSaving(false);
    if (error) return onProblem((error.message ?? '').replace(/^[A-Z ]+:\s*/, ''));
    void refresh();
  }

  async function markPaid() {
    setSaving(true);
    const { error } = await supabase.rpc('mark_payroll_paid', { p_run_id: current.id });
    setSaving(false);
    if (error) return onProblem((error.message ?? '').replace(/^[A-Z ]+:\s*/, ''));
    void refresh();
  }

  return (
    <DetailScreen
      title={personName}
      onBack={onClose}
      intro={`${current.period_from} to ${current.period_to} · ${
        current.status === 'DRAFT' ? 'draft, not yet visible to them'
        : current.status === 'FINALISED' ? 'published — they can see this'
        : 'paid'}`}
    >
      {/* ── The derivation ─────────────────────────────────────────────────────── */}
      <div className="set-group">
        <div className="set-group-label">How this was worked out</div>
        <div className="set-list">
          {(current.steps_snapshot ?? []).map((s, i) => (
            <Row
              key={i}
              label={s.kind === 'flat_base' ? 'Base' : s.label}
              hint={
                // The span is shown when the period was split, because two "Base" rows otherwise
                // look like a duplicate rather than like a mid-period raise.
                (current.rules_snapshot?.length ?? 0) > 1 && s.segment_from
                  ? `${s.formula} · ${s.segment_from} to ${s.segment_to}`
                  : s.formula
              }
              value={rupees(s.amount)}
            />
          ))}
          <Row label="Gross" value={rupees(current.gross_amount)} />
          {Number(current.adjustments_total) !== 0 && (
            <Row label="Adjustments" value={rupees(current.adjustments_total)} />
          )}
          <Row label="Net to pay" value={rupees(current.net_amount)} />
        </div>
        {(current.rules_snapshot?.length ?? 0) > 1 && (
          <p className="set-caption">
            Their pay rule changed during this period, so it was worked out in{' '}
            {current.rules_snapshot.length} parts — each at the rate in force at the time.
          </p>
        )}
      </div>

      {/* ── Work no rule covered: the one anomaly that changes what somebody is paid ── */}
      {unmatched > 0 && (
        <div className="set-group">
          <div className="set-list">
            <Notice icon={<AlertTriangle size={17} />} title={`${unmatched} service${unmatched === 1 ? '' : 's'} earned nothing`}>
              {rupees(anom.unmatched_value)} of recorded work matched no pay rule:{' '}
              {(anom.unmatched_lines ?? []).slice(0, 6)
                .map(l => `${l.quantity}× ${l.item_name}`).join(', ')}.
              That may be right — or the rule may be missing a service. Add it under Salaries &amp;
              commission, or publish anyway if it is correct.
            </Notice>
          </div>
        </div>
      )}

      {/* ── Everything else that affected the figure ───────────────────────────── */}
      {(Number(anom.line_discount_total) > 0
        || Number(anom.bill_discount_share_total) > 0
        || Number(anom.tax_total) > 0
        || Number(anom.no_rate_card_lines) > 0
        || (anom.price_deviations?.length ?? 0) > 0) && (
        <div className="set-group">
          <div className="set-group-label">Worth knowing</div>
          <div className="set-list">
            {Number(anom.line_discount_total) > 0 && (
              <Row label="Discount on their lines" value={rupees(anom.line_discount_total)} />
            )}
            {Number(anom.bill_discount_share_total) > 0 && (
              <Row
                label="Share of bill discounts"
                hint="Those bills may have carried other people's services too, so it is split by line value — never charged whole to one person"
                value={rupees(anom.bill_discount_share_total)}
              />
            )}
            {Number(anom.tax_total) > 0 && (
              <Row label="Tax carved out"
                   hint="Pay is worked out before tax — that part was never the salon's"
                   value={rupees(anom.tax_total)} />
            )}
            {Number(anom.no_rate_card_lines) > 0 && (
              <Row label="Typed-in services"
                   hint="No price-list entry, so counted at the price on the bill"
                   value={String(anom.no_rate_card_lines)} />
            )}
            {(anom.price_deviations ?? []).slice(0, 5).map((d, i) => (
              <Row key={i} label={d.item_name}
                   hint={`Billed at ${rupees(d.billed_at)}, price list says ${rupees(d.rate_card)}`}
                   value="check" />
            ))}
          </div>
        </div>
      )}

      {/* ── Adjustments ────────────────────────────────────────────────────────── */}
      <div className="set-group">
        <div className="set-group-label">Bonus, deduction or advance</div>
        <div className="set-list">
          {adjustments.length === 0 && (
            <Row label="Nothing added" hint="Anything one-off for this period only" />
          )}
          {adjustments.map((a, i) => (
            <div className="pay-adj" key={i}>
              <select
                className="pb-line-staff" value={a.kind} disabled={locked}
                onChange={e => saveAdjustments(adjustments.map((x, j) =>
                  j === i ? { ...x, kind: e.target.value as AdjustmentKind } : x))}
                aria-label="Kind"
              >
                <option value="BONUS">Bonus</option>
                <option value="DEDUCTION">Deduction</option>
                <option value="ADVANCE">Advance taken</option>
                <option value="CORRECTION">Correction</option>
              </select>
              <input
                className="pay-adj-label" placeholder="What is it for?" value={a.label}
                disabled={locked}
                onChange={e => setAdjustments(adjustments.map((x, j) =>
                  j === i ? { ...x, label: e.target.value } : x))}
                onBlur={() => saveAdjustments(adjustments)}
                aria-label="Reason"
              />
              <input
                className="set-inline-input" style={{ width: '4.5rem' }} type="number" min={0}
                value={a.amount || ''} disabled={locked} placeholder="0"
                onChange={e => setAdjustments(adjustments.map((x, j) =>
                  j === i ? { ...x, amount: parseFloat(e.target.value) || 0 } : x))}
                onBlur={() => saveAdjustments(adjustments)}
                aria-label="Amount"
              />
              {!locked && (
                <button type="button" className="pb-line-remove"
                        onClick={() => saveAdjustments(adjustments.filter((_, j) => j !== i))}
                        aria-label="Remove">
                  <Trash2 size={15} />
                </button>
              )}
            </div>
          ))}
        </div>
        {!locked && canEdit && (
          <button type="button" className="pb-custom-open"
                  onClick={() => setAdjustments([...adjustments,
                    { kind: 'BONUS', label: '', amount: 0 }])}>
            <Plus size={15} /> Add one
          </button>
        )}
        <p className="set-caption">
          A deduction or advance always comes off, a bonus always goes on — whichever way you type
          the number. Every line needs a reason, because an unexplained figure on somebody's
          payslip is a question you cannot answer later.
        </p>
      </div>

      {/* ── The gate ───────────────────────────────────────────────────────────── */}
      {canEdit && (
        <div className="set-group">
          <div className="set-list">
            {current.status === 'DRAFT' && (
              <>
                <Row
                  label={unmatched > 0 ? 'Publish anyway' : 'Publish this payslip'}
                  hint={
                    unmatched > 0
                      ? 'Confirms the unpaid services above are correct'
                      : 'They will be able to see it in their app'
                  }
                  disabled={saving}
                  onClick={() => void finalise(unmatched > 0)}
                />
                <p className="set-caption">
                  Once published it cannot be changed — a figure somebody has been told must not
                  move. A later correction goes on the next period.
                </p>
              </>
            )}
            {current.status === 'FINALISED' && (
              <Row icon={<Check size={19} />} label="Mark as paid"
                   hint="Records that the money actually changed hands"
                   disabled={saving} onClick={() => void markPaid()} />
            )}
            {current.status === 'PAID' && (
              <Row icon={<Check size={19} />} label="Paid" hint="Nothing further to do" />
            )}
          </div>
        </div>
      )}
    </DetailScreen>
  );
}
