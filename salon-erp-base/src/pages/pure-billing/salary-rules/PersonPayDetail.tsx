import { useState } from 'react';
import { DetailScreen } from '../../settings/primitives';
import type { StaffMember } from '../SalaryRulesScreen';
import RulesTab, { type RuleRow } from './RulesTab';
import PayrollHistoryTab from './PayrollHistoryTab';
import RuleDetailEditor from './RuleDetailEditor';
import { useAuth } from '../../../contexts/AuthContext';

/**
 * One staff member's pay, in two tabs: the rules that govern it, and the runs that have
 * actually been paid out under them.
 *
 * Follows this app's usual nested-screen idiom — local enum state plus a prop-drilled onBack,
 * no router. Opening a rule to edit is a full sibling-screen replacement (its own DetailScreen,
 * its own back arrow returning here) rather than nested content, the same way the old
 * StaffRuleList → RuleEditor handoff worked — nesting a second DetailScreen inside this one's
 * tab content would stack two header bars instead of one.
 */

type TabKey = 'rules' | 'history';

export default function PersonPayDetail({
  member,
  onBack,
  onOpenPayroll,
}: {
  member: StaffMember;
  onBack: () => void;
  /** Opens the main Payroll screen — the one place a run is actually created (see
   *  PayrollHistoryTab for why this tab doesn't do that itself). */
  onOpenPayroll?: () => void;
}) {
  const { workspace } = useAuth();
  const [tab, setTab] = useState<TabKey>('rules');
  const [editing, setEditing] = useState<RuleRow | 'new' | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  if (editing) {
    return (
      <RuleDetailEditor
        member={member}
        branchId={workspace?.branchId ?? ''}
        rule={editing === 'new' ? null : editing}
        onDone={() => { setEditing(null); setReloadKey(k => k + 1); }}
      />
    );
  }

  return (
    <DetailScreen title={member.name} onBack={onBack}>
      <div className="pay-presets" role="tablist" aria-label="Pay sections">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'rules'}
          className={`pb-cat ${tab === 'rules' ? 'pb-cat-on' : ''}`}
          onClick={() => setTab('rules')}
        >
          Rules
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'history'}
          className={`pb-cat ${tab === 'history' ? 'pb-cat-on' : ''}`}
          onClick={() => setTab('history')}
        >
          Payroll history
        </button>
      </div>

      {tab === 'rules' ? (
        <RulesTab member={member} reloadKey={reloadKey} onPick={setEditing} />
      ) : (
        <PayrollHistoryTab member={member} onOpenPayroll={onOpenPayroll} />
      )}
    </DetailScreen>
  );
}
