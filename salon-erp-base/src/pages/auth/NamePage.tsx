import { useState } from 'react';
import { User, ArrowRight, Loader2, LogOut } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import './auth.css';

export default function NamePage() {
  const { completeProfile, signOut } = useAuth();
  const [fullName, setFullName] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const name = fullName.trim();
    if (!name) { setError('Name is required'); return; }
    if (name.length < 2) { setError('Name must be at least 2 characters'); return; }

    setLoading(true);
    setError('');

    const { error: submitError } = await completeProfile(name);
    if (submitError) {
      setError(submitError);
      setLoading(false);
    }
  }

  return (
    <div className="auth-container">
      <div className="auth-bg-gradient" />

      <div className="auth-content animate-slide-up">
        <div className="auth-logo">
          <div className="auth-logo-icon">
            <User size={32} />
          </div>
          <h1 className="auth-title">What's your name?</h1>
          <p className="auth-subtitle">Tell us what to call you</p>
        </div>

        {error && (
          <div className="auth-error animate-slide-up">
            <span>{error}</span>
          </div>
        )}

        <form className="auth-form" onSubmit={handleSubmit} noValidate>
          <div className="auth-field">
            <label htmlFor="fullName" className="auth-label">Full Name</label>
            <input
              id="fullName"
              type="text"
              className="auth-input"
              placeholder="Amit Sharma"
              value={fullName}
              onChange={e => { setFullName(e.target.value); setError(''); }}
              autoComplete="name"
              autoFocus
              disabled={loading}
            />
          </div>

          <button type="submit" className="btn btn-primary auth-btn" disabled={loading || !fullName.trim()}>
            {loading ? (
              <Loader2 size={20} className="auth-spinner" />
            ) : (
              <>
                Continue
                <ArrowRight size={18} />
              </>
            )}
          </button>

          <button
            type="button"
            className="auth-link-btn auth-signout-link"
            onClick={signOut}
          >
            <LogOut size={14} />
            Sign out
          </button>
        </form>
      </div>
    </div>
  );
}
