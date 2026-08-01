import { useState, useEffect } from 'react';
import { Clock } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { DetailScreen, Row, Empty, SkeletonRows } from './primitives';

interface PendingInvite {
  full_name: string;
  role: string;
  expires_at: string;
}

/**
 * Invites you've handed out that nobody has used yet.
 *
 * The codes themselves are deliberately not shown — `pending_staff_invites` stores a
 * digest, not the code (see migration 006), so the plaintext only exists at the moment
 * it's generated on the Team screen. Showing an empty code column, as the old modal did,
 * just looked broken.
 */
export default function InvitesScreen({ onBack }: { onBack: () => void }) {
  const { workspace } = useAuth();
  const [invites, setInvites] = useState<PendingInvite[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!workspace?.orgId) { setLoading(false); return; }
      const { data } = await supabase
        .from('pending_staff_invites')
        .select('full_name, role, expires_at')
        .eq('org_id', workspace.orgId)
        .eq('is_used', false)
        .gt('expires_at', new Date().toISOString())
        .order('expires_at', { ascending: false })
        .limit(20);
      if (cancelled) return;
      setInvites((data as PendingInvite[]) ?? []);
      setLoading(false);
    }
    load();
    return () => { cancelled = true; };
  }, [workspace?.orgId]);

  return (
    <DetailScreen
      title="Unused invites"
      onBack={onBack}
      intro="Codes you’ve given out that nobody has used yet. Each one works for an hour, then disappears from this list."
    >
      <div className="set-group">
        <div className="set-list">
          {loading ? (
            <SkeletonRows count={2} />
          ) : invites.length === 0 ? (
            <Empty
              title="Nothing waiting"
              text="Every code you’ve handed out has been used or has expired."
            />
          ) : (
            invites.map((invite, i) => (
              <Row
                key={i}
                icon={<Clock size={19} />}
                label={invite.full_name}
                hint={invite.role.toLowerCase()}
                value={`until ${new Date(invite.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}
              />
            ))
          )}
        </div>
      </div>
    </DetailScreen>
  );
}
