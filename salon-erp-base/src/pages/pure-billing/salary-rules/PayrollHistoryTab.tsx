import { useEffect, useState } from 'react';
import { ExternalLink, Wallet } from 'lucide-react';
import { supabase } from '../../../lib/supabase';
import { formatRupees as rupees } from '../../../lib/salary';
import { Group, Row, SkeletonRows, Empty } from '../../settings/primitives';
import PayslipBreakdown, {
  type PayslipAdjustment, type PayslipAnomalies, type PayslipStep,
} from '../../settings/PayslipBreakdown';
import type { StaffMember } from '../SalaryRulesScreen';

interface RunRow {
  id: string;
  period_from: string;
  period_to: string;
  status: 'DRAFT' | 'FINALISED' | 'PAID';
  steps_snapshot: PayslipStep[];
  rules_snapshot: { segment_from: string; segment_to: string; rules: unknown[] }[];
  anomalies: PayslipAnomalies;
  adjustments: PayslipAdjustment[];
  gross_amount: number;
  adjustments_total: number;
  net_amount: number;
}

const RUN_FIELDS =
  'id, period_from, period_to, status, steps_snapshot, rules_snapshot, anomalies,' +
  ' adjustments, gross_amount, adjustments_total, net_amount';

function statusLabel(status: RunRow['status']): string {
  if (status === 'DRAFT') return 'Draft — not yet visible to them';
  if (status === 'PAID') return 'Paid';
  return 'Published';
}

/**
 * This person's past payroll runs — read-only, click to expand the full derivation.
 *
 * Deliberately not a second place to CREATE a run. The main Payroll screen's whole-team
 * coverage view (`payroll_coverage()`) is the one place that decides who's owed what for a
 * given date range; duplicating run-creation here would be a second code path that could drift
 * from it for the one thing that view exists to get right.
 */
export default function PayrollHistoryTab({
  member,
  onOpenPayroll,
}: {
  member: StaffMember;
  onOpenPayroll?: () => void;
}) {
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [openRun, setOpenRun] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      const { data } = await supabase
        .from('payroll_runs')
        .select(RUN_FIELDS)
        .eq('user_id', member.userId)
        .order('period_from', { ascending: false });
      if (cancelled) return;
      setRuns((data ?? []) as unknown as RunRow[]);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [member.userId]);

  return (
    <>
      {loading ? (
        <Group label="Payroll history"><SkeletonRows count={3} /></Group>
      ) : runs.length === 0 ? (
        <Empty
          title="No payroll run yet"
          text="Run payroll for them from the main Payroll screen."
        />
      ) : (
        <Group label="Payroll history, newest first">
          {runs.map(r => (
            <div key={r.id}>
              <Row
                icon={<Wallet size={19} />}
                label={`${r.period_from} to ${r.period_to}`}
                hint={statusLabel(r.status)}
                value={rupees(r.net_amount)}
                onClick={() => setOpenRun(openRun === r.id ? null : r.id)}
              />
              {openRun === r.id && (
                <PayslipBreakdown
                  stepsSnapshot={r.steps_snapshot ?? []}
                  rulesSnapshotSpans={r.rules_snapshot?.length ?? 0}
                  adjustments={r.adjustments ?? []}
                  adjustmentsTotal={r.adjustments_total}
                  grossAmount={r.gross_amount}
                  netAmount={r.net_amount}
                  anomalies={r.anomalies}
                />
              )}
            </div>
          ))}
        </Group>
      )}

      {onOpenPayroll && (
        <div className="sal-actions">
          <button type="button" className="sal-add" onClick={onOpenPayroll}>
            <ExternalLink size={16} /> Run or edit payroll for the whole team
          </button>
        </div>
      )}
    </>
  );
}
