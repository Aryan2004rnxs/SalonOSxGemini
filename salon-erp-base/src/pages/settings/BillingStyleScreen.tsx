import { useState } from 'react';
import { Info } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { DetailScreen, Choice, ChoiceGroup, Notice } from './primitives';

export type WorkflowMode = 'BILLING_FIRST' | 'CUSTOMER_FIRST';

/**
 * How billing works — the branch's `workflow_mode`.
 *
 * Was a two-button segmented control with the explanation in a caption that changed as
 * you tapped, so you could only read about the mode you had already switched to. Both
 * options and both explanations are now visible at once, which is what a choice this
 * consequential needs: it changes the shape of the walk-in screen for every staff member.
 */
export default function BillingStyleScreen({ onBack }: { onBack: () => void }) {
  const { workspace, refreshSession } = useAuth();
  const [mode, setMode] = useState<WorkflowMode>(workspace?.workflowMode ?? 'BILLING_FIRST');
  const [problem, setProblem] = useState<'save' | 'refresh' | null>(null);

  async function handleSelect(next: WorkflowMode) {
    if (!workspace?.branchId || !workspace?.orgId || next === mode) return;
    const previous = mode;
    setMode(next);
    setProblem(null);

    // Two separate failure modes, deliberately not lumped together: if the row didn't
    // change, revert and say so. If the row DID change but the session didn't pick it up,
    // the setting is saved — reverting the UI there would tell the owner nothing happened
    // when in fact every stylist's walk-in screen is about to change shape.
    const { error: updateError } = await supabase
      .from('branches')
      .update({ workflow_mode: next })
      .eq('id', workspace.branchId);

    if (updateError) {
      console.error('Failed to update workflow mode:', updateError);
      setMode(previous);
      setProblem('save');
      return;
    }

    try {
      // The mode lives in the JWT claims too, so re-stamp the context and refresh —
      // otherwise this device keeps the old shape until the next sign-in.
      const { error: rpcError } = await supabase.rpc('set_user_context', {
        target_org_id: workspace.orgId,
        target_branch_id: workspace.branchId,
      });
      if (rpcError) throw rpcError;
      await refreshSession();
    } catch (err) {
      console.error('Workflow mode saved but session refresh failed:', err);
      setProblem('refresh');
    }
  }

  return (
    <DetailScreen
      title="How billing works"
      onBack={onBack}
      intro="This changes what your staff see when they tap the + button. Pick whichever matches how your counter actually runs."
    >
      {problem === 'save' && (
        <div style={{ marginTop: '1.25rem' }}>
          <Notice icon={<Info size={17} />}>That change didn’t save. Check your connection and try again.</Notice>
        </div>
      )}
      {problem === 'refresh' && (
        <div style={{ marginTop: '1.25rem' }}>
          <Notice icon={<Info size={17} />} title="Saved">
            Your choice is saved. Close and reopen Hivance on this phone to see the new billing
            screen.
          </Notice>
        </div>
      )}

      <div className="set-group">
        <div className="set-list">
          <ChoiceGroup label="How billing works">
            <Choice
              active={mode === 'BILLING_FIRST'}
              label="Straight to the bill"
              desc="One screen: pick services, pick the stylist, take payment. Fastest for a busy counter."
              onSelect={() => handleSelect('BILLING_FIRST')}
            />
            <Choice
              active={mode === 'CUSTOMER_FIRST'}
              label="Check in first, bill later"
              desc="Check the customer in, add services while they’re in the chair, then settle up. Use this if customers wait or run a tab."
              onSelect={() => handleSelect('CUSTOMER_FIRST')}
            />
          </ChoiceGroup>
        </div>
      </div>
    </DetailScreen>
  );
}
