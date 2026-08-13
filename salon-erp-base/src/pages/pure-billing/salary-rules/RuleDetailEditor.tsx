import { useEffect, useState } from 'react';
import { Lock } from 'lucide-react';
import { supabase } from '../../../lib/supabase';
import { DetailScreen, Notice, SkeletonRows } from '../../settings/primitives';
import type { StaffMember } from '../SalaryRulesScreen';
import type { RuleRow } from './RulesTab';
import RuleContentEditor from './RuleContentEditor';

/**
 * A full sibling screen — its own DetailScreen, its own back arrow returning to the Rules tab —
 * for either adding a new rule (`rule === null`) or opening an existing one.
 *
 * An existing rule is checked against `salary_rule_is_locked()` (migration 039) before the form
 * renders, so the owner finds out it's frozen up front rather than filling it in and only
 * hearing about it at save time.
 */
export default function RuleDetailEditor({
  member,
  branchId,
  rule,
  onDone,
}: {
  member: StaffMember;
  branchId: string;
  rule: RuleRow | null;
  onDone: () => void;
}) {
  const [checking, setChecking] = useState(!!rule);
  const [locked, setLocked] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // Every setState call lives inside the async callback, including the "nothing to check"
    // branch — a direct call in the effect body itself risks a cascading render.
    (async () => {
      if (!rule) {
        if (!cancelled) setChecking(false);
        return;
      }
      const { data } = await supabase.rpc('salary_rule_is_locked', { p_rule_id: rule.id });
      if (!cancelled) {
        setLocked(!!data);
        setChecking(false);
      }
    })();
    return () => { cancelled = true; };
  }, [rule]);

  if (checking) {
    return (
      <DetailScreen title={member.name} onBack={onDone}>
        <div className="set-group"><div className="set-list"><SkeletonRows count={3} /></div></div>
      </DetailScreen>
    );
  }

  return (
    <DetailScreen title={member.name} onBack={onDone}>
      {locked && (
        <div style={{ marginBottom: '1.25rem' }}>
          <Notice icon={<Lock size={17} />} title="Locked">
            Payroll has already been published for part of this period, so this rule can't be
            changed. To pay {member.name} differently from now on, add a new rule starting after
            it instead.
          </Notice>
        </div>
      )}
      <RuleContentEditor
        member={member}
        branchId={branchId}
        rule={rule}
        readOnly={locked}
        onDone={onDone}
      />
    </DetailScreen>
  );
}
