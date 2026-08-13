import { useEffect, useState } from 'react';
import { Info, Plus, Wallet } from 'lucide-react';
import { supabase } from '../../../lib/supabase';
import { describeRules, type PayCycleType, type SalaryRule } from '../../../lib/salary';
import { Group, Row, Notice, Empty, SkeletonRows } from '../../settings/primitives';
import type { StaffMember } from '../SalaryRulesScreen';

/** One row from `staff_salary_rules` (migration 039) — a closed, non-overlapping interval. */
export interface RuleRow {
  id: string;
  rules: SalaryRule[];
  effective_from: string;
  effective_to: string | null;
  pay_cycle_type: PayCycleType;
  pay_cycle_days: number | null;
  note: string | null;
}

const RULE_FIELDS = 'id, rules, effective_from, effective_to, pay_cycle_type, pay_cycle_days, note';

function rangeLabel(row: RuleRow): string {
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

/** This person's rule history — every period, newest first, each one openable. Under the old
 *  open-chain model there was only ever "the current rule"; migration 039 makes every past
 *  period its own row, which is what this list is actually showing. */
export default function RulesTab({
  member, reloadKey, onPick,
}: {
  member: StaffMember;
  reloadKey: number;
  onPick: (r: RuleRow | 'new') => void;
}) {
  const [rows, setRows] = useState<RuleRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      const { data } = await supabase
        .from('staff_salary_rules')
        .select(RULE_FIELDS)
        .eq('user_id', member.userId)
        .order('effective_from', { ascending: false });
      if (cancelled) return;
      setRows((data ?? []) as unknown as RuleRow[]);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [member.userId, reloadKey]);

  return (
    <>
      {loading ? (
        <Group label="Pay rules"><SkeletonRows count={3} /></Group>
      ) : rows.length === 0 ? (
        <Empty
          title="No rule set yet"
          text="Add a base salary, a rate per service, or a share of the bill."
        />
      ) : (
        <Group label="Pay rules, newest first">
          {rows.map(r => (
            <Row
              key={r.id}
              icon={<Wallet size={19} />}
              label={rangeLabel(r)}
              hint={describeRules(r.rules)}
              onClick={() => onPick(r)}
            />
          ))}
        </Group>
      )}

      <div className="sal-actions">
        <button type="button" className="sal-add" onClick={() => onPick('new')}>
          <Plus size={16} /> Add new rule
        </button>
      </div>

      <div style={{ marginTop: '1.25rem' }}>
        <Notice icon={<Info size={17} />} title="Once a payslip is published, that period locks">
          A rule can be edited freely until part of its date range has been paid out — after that
          it's frozen, so a figure someone has already been told about can't move. Add a new rule
          starting after the locked one to change what happens next.
        </Notice>
      </div>
    </>
  );
}
