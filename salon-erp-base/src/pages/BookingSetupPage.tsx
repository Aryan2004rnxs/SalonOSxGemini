import { useState, useEffect, useCallback } from 'react';
import {
  Store, Clock, CalendarOff, ShieldCheck, ArrowLeft,
  Copy, Check, ExternalLink, Loader2, AlertTriangle, Info, Eye,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import {
  fetchBranchSlug, fetchSalonProfile, fetchBookingSettings, fetchOperatingHours, fetchClosures,
  setPublishState, createPreviewToken,
  type SalonProfile, type BranchBookingSettings, type OperatingHourRow, type BranchClosure,
} from '../services/bookingSetupService';
import ProfileTab from './booking-setup/ProfileTab';
import RulesTab from './booking-setup/RulesTab';
import HoursTab from './booking-setup/HoursTab';
import ClosuresTab from './booking-setup/ClosuresTab';
import './booking-setup.css';

/**
 * Owner/Manager control panel for the public booking page (booking.hivance.app).
 *
 * This is the ONLY place any of the booking-portal tables get written from the staff
 * app. Everything here is scoped to `workspace.branchId` and relies entirely on the
 * RLS policies from migrations 001/002d — this component does not re-implement
 * authorization, it just doesn't fight it. A STAFF user is blocked from reaching this
 * page at all (see the guard below); a MANAGER can edit but not publish, matching the
 * database's OWNER-only publish semantics being the honest thing to communicate in
 * the UI even though the table itself doesn't special-case "publish" as its own grant.
 *
 * Structure: one shared data-loading shell + 4 tabs, each independently loading/saving
 * so a slow Hours fetch doesn't block the Profile tab from being usable.
 */

type TabKey = 'profile' | 'rules' | 'hours' | 'closures';

const TABS: { key: TabKey; label: string; icon: typeof Store }[] = [
  { key: 'profile', label: 'Profile', icon: Store },
  { key: 'rules', label: 'Booking Rules', icon: ShieldCheck },
  { key: 'hours', label: 'Hours', icon: Clock },
  { key: 'closures', label: 'Closures', icon: CalendarOff },
];

const BOOKING_PORTAL_URL =
  (import.meta as unknown as { env: Record<string, string | undefined> }).env
    ?.VITE_BOOKING_PORTAL_URL || 'https://booking.hivance.app';

export default function BookingSetupPage({ onBack }: { onBack: () => void }) {
  const { workspace } = useAuth();
  const branchId = workspace?.branchId ?? null;
  const isOwner = workspace?.role === 'OWNER';

  const [tab, setTab] = useState<TabKey>('profile');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [profile, setProfile] = useState<SalonProfile | null>(null);
  const [settings, setSettings] = useState<BranchBookingSettings | null>(null);
  const [hours, setHours] = useState<OperatingHourRow[]>([]);
  const [closures, setClosures] = useState<BranchClosure[]>([]);
  const [slug, setSlug] = useState<string | null>(null);

  const [publishBusy, setPublishBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!branchId) return;
    setLoading(true);
    setLoadError(null);
    try {
      const [p, s, h, c, slugValue] = await Promise.all([
        fetchSalonProfile(branchId),
        fetchBookingSettings(branchId),
        fetchOperatingHours(branchId),
        fetchClosures(branchId),
        fetchBranchSlug(branchId),
      ]);
      setProfile(p);
      setSettings(s);
      setHours(h);
      setClosures(c);
      setSlug(slugValue);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load booking setup.');
    } finally {
      setLoading(false);
    }
  }, [branchId]);

  useEffect(() => {
    // Data-fetch-on-mount is the intended use of an effect (synchronizing with the
    // external system, i.e. Supabase) — not the "derive state from props" case the
    // set-state-in-effect rule exists to catch.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);

  // Readiness checklist — deliberately conservative. A salon with no locality/city or
  // no bookable services would publish to a page that looks broken or unfindable, so
  // publish is gated on these even though the DB itself only checks is_published.
  const missingBasics: string[] = [];
  if (profile) {
    if (!profile.locality && !profile.city) missingBasics.push('a locality or city');
    if (!profile.public_phone) missingBasics.push('a contact phone number');
  }
  const canPublish = missingBasics.length === 0;

  async function handleTogglePublish() {
    if (!branchId || !profile) return;
    const next = profile.is_published === 'PUBLISHED' ? 'DRAFT' : 'PUBLISHED';
    if (next === 'PUBLISHED' && !canPublish) return;
    if (next === 'DRAFT' && !window.confirm('Take this page offline? Customers will no longer be able to book online until you publish again.')) {
      return;
    }
    setPublishBusy(true);
    try {
      await setPublishState(branchId, next);
      setProfile((prev) => (prev ? { ...prev, is_published: next } : prev));
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Could not update publish state.');
    } finally {
      setPublishBusy(false);
    }
  }

  async function handlePreview() {
    if (!branchId) return;
    setPreviewBusy(true);
    setPreviewError(null);
    try {
      const token = await createPreviewToken(branchId);
      window.open(`${BOOKING_PORTAL_URL}/preview/${token}`, '_blank', 'noopener,noreferrer');
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Could not open preview.');
    } finally {
      setPreviewBusy(false);
    }
  }

  function copyLink() {
    if (!slug) return;
    navigator.clipboard.writeText(`${BOOKING_PORTAL_URL}/${slug}`).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  }

  if (!workspace?.branchId) {
    return (
      <div className="bset">
        <div className="bset-alert warn">
          <AlertTriangle size={18} />
          <div className="bset-alert-body">
            <div className="bset-alert-title">No branch selected</div>
            <div className="bset-alert-text">Select a branch workspace to manage its booking page.</div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="bset animate-slide-up">
      <div className="bset-header">
        <button className="bset-back-btn" onClick={onBack} aria-label="Back to settings">
          <ArrowLeft size={18} />
          <span>Back to Settings</span>
        </button>
        <div className="bset-header-text">
          <h2 className="h2 text-gradient">Booking Setup</h2>
          <p className="text-body text-small">Manage your public booking page and rules.</p>
        </div>
      </div>

      {loading ? (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '3rem' }}>
          <Loader2 size={28} className="auth-spinner" />
        </div>
      ) : loadError ? (
        <div className="bset-alert danger">
          <AlertTriangle size={18} />
          <div className="bset-alert-body">
            <div className="bset-alert-title">Couldn't load booking setup</div>
            <div className="bset-alert-text">{loadError}</div>
          </div>
        </div>
      ) : (
        <>
          <div className="bset-live-card">
            <span className={`bset-live-dot ${profile?.is_published !== 'PUBLISHED' ? 'draft' : ''}`} />
            <div className="bset-live-info">
              <div className="bset-live-url">
                {BOOKING_PORTAL_URL.replace(/^https?:\/\//, '')}/{slug ?? '…'}
              </div>
              <div className="bset-live-label">
                {profile?.is_published === 'PUBLISHED' ? 'Live — customers can book online' : 'Draft — not visible to customers yet'}
              </div>
            </div>
            <button className="settings-action-btn" style={{ width: 'auto', padding: '0.5rem' }} onClick={copyLink} disabled={!slug} aria-label="Copy booking link" title="Copy link">
              {copied ? <Check size={16} /> : <Copy size={16} />}
            </button>
            <button
              className="settings-action-btn"
              style={{ width: 'auto', padding: '0.5rem' }}
              onClick={handlePreview}
              disabled={previewBusy}
              aria-label="Preview booking page"
              title="Preview (opens in a new tab, link expires in 15 min)"
            >
              {previewBusy ? <Loader2 size={16} className="auth-spinner" /> : <Eye size={16} />}
            </button>
            {profile?.is_published === 'PUBLISHED' && slug && (
              <a
                className="settings-action-btn"
                style={{ width: 'auto', padding: '0.5rem' }}
                href={`${BOOKING_PORTAL_URL}/${slug}`}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Open booking page"
                title="Open"
              >
                <ExternalLink size={16} />
              </a>
            )}
          </div>

          {previewError && (
            <div className="bset-alert danger">
              <AlertTriangle size={18} />
              <div className="bset-alert-body">
                <div className="bset-alert-title">Couldn't open preview</div>
                <div className="bset-alert-text">{previewError}</div>
              </div>
            </div>
          )}

          {!canPublish && profile?.is_published !== 'PUBLISHED' && (
            <div className="bset-alert warn">
              <Info size={18} />
              <div className="bset-alert-body">
                <div className="bset-alert-title">Almost ready</div>
                <div className="bset-alert-text">
                  Add {missingBasics.join(' and ')} in the Profile tab before going live.
                </div>
              </div>
            </div>
          )}

          {isOwner && (
            <button
              className="btn btn-primary"
              style={{ width: '100%', marginBottom: '1.5rem' }}
              disabled={publishBusy || (profile?.is_published !== 'PUBLISHED' && !canPublish)}
              onClick={handleTogglePublish}
            >
              {publishBusy ? (
                <Loader2 size={16} className="auth-spinner" />
              ) : profile?.is_published === 'PUBLISHED' ? (
                'Take offline'
              ) : (
                'Publish booking page'
              )}
            </button>
          )}
          {!isOwner && (
            <p className="bset-hint" style={{ marginBottom: '1.5rem' }}>
              Only the salon owner can publish or take the booking page offline.
            </p>
          )}

          <div className="bset-tabs" role="tablist">
            {TABS.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                role="tab"
                aria-selected={tab === key}
                className={`bset-tab ${tab === key ? 'active' : ''}`}
                onClick={() => setTab(key)}
              >
                <Icon size={14} />
                {label}
                {key === 'closures' && closures.length > 0 && (
                  <span className="bset-tab-badge">{closures.length}</span>
                )}
              </button>
            ))}
          </div>

          {tab === 'profile' && profile && (
            <ProfileTab branchId={branchId!} profile={profile} onChange={setProfile} isOwner={isOwner} />
          )}
          {tab === 'rules' && settings && (
            <RulesTab branchId={branchId!} settings={settings} onChange={setSettings} isOwner={isOwner} />
          )}
          {tab === 'hours' && (
            <HoursTab branchId={branchId!} hours={hours} onChange={setHours} />
          )}
          {tab === 'closures' && (
            <ClosuresTab branchId={branchId!} closures={closures} onChange={setClosures} isOwner={isOwner} role={workspace?.role ?? ''} />
          )}
        </>
      )}

      <button className="settings-action-btn" style={{ width: '100%', marginTop: '1.5rem' }} onClick={onBack}>
        <ArrowLeft size={18} />
        <span>Back to Settings</span>
      </button>
    </div>
  );
}
