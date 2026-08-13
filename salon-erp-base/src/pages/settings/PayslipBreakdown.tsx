import { AlertTriangle } from 'lucide-react';
import { formatRupees as rupees } from '../../lib/salary';
import { Group, Row, Notice } from './primitives';

/**
 * The read-only derivation of one payroll_runs row — steps, gross, adjustments, net, and every
 * anomaly that needs disclosing alongside the figure.
 *
 * Pulled out of two renderers that had already drifted apart: RunDetail's "How this was worked
 * out" / "Worth knowing" blocks (PayrollScreen.tsx) and SalaryRulesScreen.tsx's
 * SnapshotBreakdown. Both read the exact same payroll_runs columns; this is the one place that
 * turns them into rows, so the owner's view of a run and a staff member's view of their own
 * payslip cannot present the same numbers differently.
 *
 * Deliberately does no fetching and triggers no writes — RunDetail keeps its own adjustments
 * editor and finalise/mark-paid buttons as chrome around this component.
 */

export interface PayslipStep {
  kind: string;
  label: string;
  formula: string;
  amount: number;
  segment_from?: string;
  segment_to?: string;
}

export type AdjustmentKind = 'BONUS' | 'DEDUCTION' | 'ADVANCE' | 'CORRECTION';

export interface PayslipAdjustment {
  kind: AdjustmentKind;
  label: string;
  amount: number;
}

export interface PayslipAnomalies {
  unmatched_count?: number;
  unmatched_value?: number;
  unmatched_lines?: { item_name: string; quantity: string; value: string }[];
  line_discount_total?: number;
  bill_discount_share_total?: number;
  tax_total?: number;
  no_rate_card_lines?: number;
  price_deviations?: { item_name: string; billed_at: number; rate_card: number }[];
  /** Dates inside the period with no salary rule on file at all — migration 039. Distinct from
   *  unmatched_* (a rule existed but a line matched none of its groups): this is more severe. */
  rule_gap?: {
    gap_days: number;
    gap_periods: { gap_from: string; gap_to: string }[];
    gap_value: number;
  };
}

export interface PayslipBreakdownProps {
  stepsSnapshot: PayslipStep[];
  /** rules_snapshot.length — more than one means the rule changed mid-period. */
  rulesSnapshotSpans: number;
  adjustments: PayslipAdjustment[];
  adjustmentsTotal: number;
  grossAmount: number;
  netAmount: number;
  anomalies?: PayslipAnomalies;
  /**
   * 'itemized' lists each adjustment as its own row — for a screen with no separate editor
   * (a staff member's own payslip, a person's payroll history). 'summary' shows only the
   * adjustments total, because the caller (RunDetail) already renders an editable itemized
   * list of its own directly below this component.
   */
  adjustmentDisplay?: 'itemized' | 'summary';
}

function adjustmentKindLabel(kind: AdjustmentKind): string {
  switch (kind) {
    case 'BONUS': return 'Bonus';
    case 'DEDUCTION': return 'Deduction';
    case 'ADVANCE': return 'Advance already taken';
    default: return 'Correction';
  }
}

export default function PayslipBreakdown({
  stepsSnapshot,
  rulesSnapshotSpans,
  adjustments,
  adjustmentsTotal,
  grossAmount,
  netAmount,
  anomalies,
  adjustmentDisplay = 'itemized',
}: PayslipBreakdownProps) {
  const anom = anomalies ?? {};
  const unmatched = anom.unmatched_count ?? 0;
  const gapDays = anom.rule_gap?.gap_days ?? 0;
  const hasWorthKnowing =
    Number(anom.line_discount_total) > 0
    || Number(anom.bill_discount_share_total) > 0
    || Number(anom.tax_total) > 0
    || Number(anom.no_rate_card_lines) > 0
    || (anom.price_deviations?.length ?? 0) > 0;

  return (
    <>
      <Group label="How this was worked out">
        {stepsSnapshot.map((s, i) => (
          <Row
            key={i}
            label={s.kind === 'flat_base' ? 'Base' : s.label}
            hint={
              // The span is shown when the period was split, because two "Base" rows otherwise
              // look like a duplicate rather than like a mid-period raise.
              rulesSnapshotSpans > 1 && s.segment_from
                ? `${s.formula} · ${s.segment_from} to ${s.segment_to}`
                : s.formula
            }
            value={rupees(s.amount)}
          />
        ))}
        <Row label="Gross" value={rupees(grossAmount)} />
        {adjustmentDisplay === 'itemized'
          ? adjustments.map((a, i) => (
              <Row
                key={`adj-${i}`}
                label={a.label || adjustmentKindLabel(a.kind)}
                hint={adjustmentKindLabel(a.kind)}
                value={`${a.kind === 'DEDUCTION' || a.kind === 'ADVANCE' ? '−' : ''}${rupees(Math.abs(a.amount))}`}
              />
            ))
          : Number(adjustmentsTotal) !== 0 && (
              <Row label="Adjustments" value={rupees(adjustmentsTotal)} />
            )}
        <Row label="Net to pay" value={rupees(netAmount)} />
      </Group>
      {rulesSnapshotSpans > 1 && (
        <p className="set-caption">
          Their pay rule changed during this period, so it was worked out in {rulesSnapshotSpans}{' '}
          parts — each at the rate in force at the time.
        </p>
      )}

      {/* ── Work no rule covered: the one anomaly that changes what somebody is paid ── */}
      {unmatched > 0 && (
        <Group>
          <Notice
            icon={<AlertTriangle size={17} />}
            title={`${unmatched} service${unmatched === 1 ? '' : 's'} earned nothing`}
          >
            {rupees(anom.unmatched_value)} of recorded work matched no pay rule:{' '}
            {(anom.unmatched_lines ?? []).slice(0, 6)
              .map(l => `${l.quantity}× ${l.item_name}`).join(', ')}.
            That may be right — or the rule may be missing a service.
          </Notice>
        </Group>
      )}

      {/* ── Dates with no salary rule on file at all (migration 039) ─────────────── */}
      {gapDays > 0 && (
        <Group>
          <Notice
            icon={<AlertTriangle size={17} />}
            title={`${gapDays} day${gapDays === 1 ? '' : 's'} had no pay rule on file`}
          >
            {rupees(anom.rule_gap?.gap_value)} of recorded work fell inside
            {anom.rule_gap?.gap_periods?.length
              ? ` ${anom.rule_gap.gap_periods.map(p => `${p.gap_from} to ${p.gap_to}`).join(', ')}`
              : ' this period'}
            , when nobody had set how this person is paid. Either backdate a rule to cover it, or
            confirm that is correct.
          </Notice>
        </Group>
      )}

      {/* ── Everything else that affected the figure ───────────────────────────── */}
      {hasWorthKnowing && (
        <Group label="Worth knowing">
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
            <Row
              label="Tax carved out"
              hint="Pay is worked out before tax — that part was never the salon's"
              value={rupees(anom.tax_total)}
            />
          )}
          {Number(anom.no_rate_card_lines) > 0 && (
            <Row
              label="Typed-in services"
              hint="No price-list entry, so counted at the price on the bill"
              value={String(anom.no_rate_card_lines)}
            />
          )}
          {(anom.price_deviations ?? []).slice(0, 5).map((d, i) => (
            <Row
              key={i}
              label={d.item_name}
              hint={`Billed at ${rupees(d.billed_at)}, price list says ${rupees(d.rate_card)}`}
              value="check"
            />
          ))}
        </Group>
      )}
    </>
  );
}
