import { useState } from 'react';
import { Building2, ChevronRight, Loader2, LogOut } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import './auth.css';

export default function WorkspaceSelectorPage() {
  const { memberships, selectWorkspace, signOut } = useAuth();
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState('');

  async function handleSelect(orgId: string) {
    setLoading(orgId);
    setError('');

    const { error: err } = await selectWorkspace(orgId);
    if (err) {
      setError(err);
      setLoading(null);
    }
  }

  return (
    <div className="auth-container">
      <div className="auth-bg-gradient" />

      <div className="auth-content animate-slide-up">
        <div className="auth-logo">
          <div className="auth-logo-icon">
            <Building2 size={32} />
          </div>
          <h1 className="auth-title">Choose Your Salon</h1>
          <p className="auth-subtitle">Select which workspace to enter</p>
        </div>

        {error && (
          <div className="auth-error animate-slide-up">
            <span>{error}</span>
          </div>
        )}

        <div className="auth-workspace-list">
          {memberships.map(m => (
            <button
              key={m.id}
              type="button"
              className="auth-workspace-card"
              onClick={() => handleSelect(m.org_id)}
              disabled={loading !== null}
            >
              <div className="auth-workspace-info">
                <strong>{m.org_name}</strong>
                <span className="auth-workspace-role">{m.role}</span>
              </div>
              {loading === m.org_id ? (
                <Loader2 size={18} className="auth-spinner" />
              ) : (
                <ChevronRight size={18} />
              )}
            </button>
          ))}
        </div>

        <button
          type="button"
          className="auth-link-btn auth-signout-link"
          onClick={signOut}
        >
          <LogOut size={14} />
          Sign out
        </button>
      </div>
    </div>
  );
}
