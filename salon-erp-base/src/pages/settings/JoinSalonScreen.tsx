import { useState } from 'react';
import { Loader2, CheckCircle2, ArrowRight } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { DetailScreen } from './primitives';

/**
 * Join a salon with an invite code.
 *
 * Kept as its own screen rather than a modal because it's the one thing a brand-new
 * staff member does here, and it ends in a workspace switch — a modal that changes the
 * whole app underneath it is disorienting.
 */
export default function JoinSalonScreen({ onBack }: { onBack: () => void }) {
  const { selectWorkspace, refreshSession } = useAuth();
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [joined, setJoined] = useState(false);

  async function handleJoin(e: React.FormEvent) {
    e.preventDefault();
    const value = code.trim().toUpperCase();
    if (!value) { setError('Enter the code your salon gave you'); return; }

    setLoading(true);
    setError('');

    const { data, error: joinError } = await supabase.rpc('verify_and_accept_invite', {
      p_invite_code: value,
    });

    if (joinError) {
      setError(joinError.message);
      setLoading(false);
      return;
    }

    setJoined(true);
    setLoading(false);

    const orgId = (data as { org_id?: string } | null)?.org_id;
    if (orgId) {
      await selectWorkspace(orgId);
    } else {
      await refreshSession();
    }
  }

  return (
    <DetailScreen title="Join a salon" onBack={onBack}>
      {joined ? (
        <div className="set-empty" style={{ paddingTop: '3rem' }}>
          <div
            style={{
              width: '64px', height: '64px', borderRadius: 'var(--radius-full)',
              background: 'var(--accent-secondary-light)', color: 'var(--accent-secondary)',
              display: 'grid', placeItems: 'center', marginBottom: '0.5rem',
            }}
          >
            <CheckCircle2 size={30} />
          </div>
          <div className="set-empty-title">You’re in</div>
          <div className="set-empty-text">You’re now working in this salon. Everything you see is theirs.</div>
          <button type="button" className="btn btn-primary" style={{ marginTop: '1rem' }} onClick={onBack}>
            Done
          </button>
        </div>
      ) : (
        <form className="modal-form" onSubmit={handleJoin} noValidate style={{ padding: '1.25rem' }}>
          {error && <div className="auth-error"><span>{error}</span></div>}

          <div className="auth-field">
            <label className="auth-label" htmlFor="join-code">Invite code</label>
            <input
              id="join-code"
              type="text"
              className="auth-input"
              placeholder="A3K9X2"
              value={code}
              onChange={(e) => { setCode(e.target.value.toUpperCase()); setError(''); }}
              autoFocus
              disabled={loading}
              autoComplete="off"
              autoCapitalize="characters"
              maxLength={10}
              style={{ letterSpacing: '0.15em', fontWeight: 600 }}
            />
            <span className="auth-hint">
              6 characters, from the salon owner or manager. Codes stop working after an hour.
            </span>
          </div>

          <button type="submit" className="btn btn-primary auth-btn" disabled={loading || !code.trim()}>
            {loading ? <Loader2 size={20} className="auth-spinner" /> : <>Join salon <ArrowRight size={18} /></>}
          </button>
        </form>
      )}
    </DetailScreen>
  );
}
