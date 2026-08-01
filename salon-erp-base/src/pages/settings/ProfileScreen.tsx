import { useState, useEffect } from 'react';
import { Loader2, Lock, Check } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { DetailScreen } from './primitives';

/**
 * Your own name, email and phone.
 *
 * Phone stays read-only — it's the login identity (Firebase OTP), so changing it here
 * would desync the auth account from the users row.
 */
export default function ProfileScreen({ onBack }: { onBack: () => void }) {
  const { user } = useAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  const phone = user?.user_metadata?.phone_number || user?.phone || '';

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!user?.id) { setLoading(false); return; }
      const { data } = await supabase
        .from('users')
        .select('full_name, email')
        .eq('id', user.id)
        .single();
      if (cancelled) return;
      if (data) {
        setName(data.full_name || '');
        setEmail(data.email || '');
      }
      setLoading(false);
    }
    load();
    return () => { cancelled = true; };
  }, [user?.id]);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    if (trimmedName.length < 2) { setError('Enter your name — at least 2 characters'); return; }

    const trimmedEmail = email.trim();
    if (trimmedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setError('That email address doesn’t look right');
      return;
    }

    setSaving(true);
    setError('');
    setSaved(false);

    const updates: Record<string, string> = { full_name: trimmedName };
    if (trimmedEmail) updates.email = trimmedEmail;

    const { error: saveError } = await supabase
      .from('users')
      .update(updates)
      .eq('id', user!.id);

    setSaving(false);
    if (saveError) { setError(saveError.message); return; }

    setSaved(true);
  }

  // Clear the "Saved" confirmation on a timer that's cancelled on unmount, so navigating
  // back inside the window doesn't set state on an unmounted component.
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(false), 2200);
    return () => clearTimeout(t);
  }, [saved]);

  return (
    <DetailScreen title="Your profile" onBack={onBack}>
      {loading ? (
        <div className="page-loader"><Loader2 size={24} className="auth-spinner" /></div>
      ) : (
        <form className="modal-form" onSubmit={handleSave} noValidate style={{ padding: '1.25rem' }}>
          {error && <div className="auth-error"><span>{error}</span></div>}

          <div className="auth-field">
            <label className="auth-label" htmlFor="profile-name">Your name</label>
            <input
              id="profile-name"
              type="text"
              className="auth-input"
              placeholder="Your name"
              value={name}
              onChange={(e) => { setName(e.target.value); setError(''); }}
              disabled={saving}
              maxLength={100}
            />
            <span className="auth-hint">This is what your team sees next to bills you create</span>
          </div>

          <div className="auth-field">
            <label className="auth-label" htmlFor="profile-email">Email</label>
            <input
              id="profile-email"
              type="email"
              className="auth-input"
              placeholder="Optional"
              value={email}
              onChange={(e) => { setEmail(e.target.value); setError(''); }}
              disabled={saving}
              maxLength={200}
            />
          </div>

          <div className="auth-field">
            <label className="auth-label" htmlFor="profile-phone">Phone number</label>
            <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
              <input
                id="profile-phone"
                type="tel"
                className="auth-input"
                value={phone}
                disabled
                readOnly
                style={{ opacity: 0.6, cursor: 'not-allowed' }}
              />
              <Lock size={14} style={{ position: 'absolute', right: '12px', color: 'var(--text-tertiary)' }} />
            </div>
            <span className="auth-hint">You sign in with this number, so it can’t be changed here</span>
          </div>

          <button
            type="submit"
            className="btn btn-primary auth-btn"
            disabled={saving || !name.trim()}
          >
            {saving ? (
              <Loader2 size={20} className="auth-spinner" />
            ) : saved ? (
              <><Check size={18} /> Saved</>
            ) : (
              'Save changes'
            )}
          </button>
        </form>
      )}
    </DetailScreen>
  );
}
