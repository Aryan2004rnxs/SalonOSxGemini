import { useState, useEffect } from 'react';
import { Loader2, Lock, CheckCircle2, Info } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import {
  getWhatsAppSettings, updateWhatsAppSettings, getWhatsAppPermissions,
  type WhatsAppSettings, type WhatsAppPermissions,
} from '../../services/whatsappService';
import { DetailScreen, Row, Switch, Notice, SkeletonRows } from './primitives';
import { SUPPORT_URL } from './support';

/**
 * WhatsApp messages.
 *
 * Same four flags the old inline panel wrote, and the same gating: `is_enabled` is the
 * master switch the bridge checks first (services/whatsapp-bridge/services/dbService.js),
 * so the three message-type switches are disabled while it's off rather than silently
 * having no effect.
 */

const MESSAGE_TYPES: { key: keyof WhatsAppSettings; label: string; hint: string }[] = [
  {
    key: 'enable_billing_messages',
    label: 'Bill receipts',
    hint: 'Sent when you finish a customer’s bill',
  },
  {
    key: 'enable_booking_messages',
    label: 'Booking confirmations',
    hint: 'Sent when a customer books online',
  },
  {
    key: 'enable_campaign_messages',
    label: 'Offers and reminders',
    hint: 'Only sent when you run a campaign yourself',
  },
];

export default function WhatsAppScreen({ onBack }: { onBack: () => void }) {
  const { workspace } = useAuth();
  const [settings, setSettings] = useState<WhatsAppSettings | null>(null);
  const [perms, setPerms] = useState<WhatsAppPermissions | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!workspace?.branchId) { setLoading(false); return; }
      const [p, s] = await Promise.all([
        getWhatsAppPermissions(workspace.branchId),
        getWhatsAppSettings(workspace.branchId),
      ]);
      if (cancelled) return;
      setPerms(p);
      setSettings(s);
      setLoading(false);
    }
    load();
    return () => { cancelled = true; };
  }, [workspace?.branchId]);

  async function handleToggle(field: keyof WhatsAppSettings, value: boolean) {
    if (!workspace?.branchId || !settings) return;
    const previous = settings;
    setSettings({ ...settings, [field]: value });
    setFailed(null);
    try {
      await updateWhatsAppSettings(workspace.branchId, { [field]: value });
    } catch {
      setSettings(previous);
      setFailed('That change didn’t save. Check your connection and try again.');
    }
  }

  const masterOn = Boolean(settings?.is_enabled);

  return (
    <DetailScreen
      title="WhatsApp messages"
      onBack={onBack}
      intro="Hivance can message your customers on WhatsApp automatically — receipts after billing, and confirmations when they book online."
    >
      {loading ? (
        <div className="set-list" style={{ marginTop: '1.25rem' }}>
          <SkeletonRows count={4} />
        </div>
      ) : !perms?.is_premium_enabled ? (
        <>
          <div className="set-list" style={{ marginTop: '1.25rem' }}>
            <div className="set-locked">
              <div className="set-locked-icon"><Lock size={22} /></div>
              <div className="set-empty-title">Not on your plan yet</div>
              <div className="set-empty-text">
                WhatsApp messaging is a paid add-on. Talk to us and we’ll turn it on for your salon.
              </div>
            </div>
          </div>
          <div className="set-action">
            <a
              className="btn btn-primary"
              href={SUPPORT_URL}
              target="_blank"
              rel="noopener noreferrer"
              style={{ textDecoration: 'none' }}
            >
              Talk to us
            </a>
          </div>
        </>
      ) : perms.private_status === 'PENDING' ? (
        <div style={{ marginTop: '1.25rem' }}>
          <Notice icon={<Loader2 size={17} className="auth-spinner" />} title="Setting up your number">
            We’re getting {perms.private_number} approved for WhatsApp. This usually takes a couple of
            days — we’ll message you when it’s ready.
          </Notice>
        </div>
      ) : (
        <>
          {failed && (
            <div style={{ marginTop: '1.25rem' }}>
              <Notice icon={<Info size={17} />}>{failed}</Notice>
            </div>
          )}

          {/* No settings row for this branch means `updateWhatsAppSettings` (a bare
              UPDATE) would match zero rows and report success, so the switches would look
              live and silently do nothing. The original screen guarded the whole block on
              `waSettings` for this reason — keep that, and say what's wrong. */}
          {!settings ? (
            <div style={{ marginTop: '1.25rem' }}>
              <Notice icon={<Info size={17} />} title="Not set up yet">
                WhatsApp messaging hasn’t been switched on for this branch. Get in touch and
                we’ll finish setting it up.
              </Notice>
            </div>
          ) : (
            <>
              <div className="set-group">
                <div className="set-list">
                  <Row
                    label="Send WhatsApp messages"
                    hint={masterOn ? undefined : 'Everything below stays off until you turn this on'}
                    trailing={
                      <Switch
                        checked={masterOn}
                        onChange={(next) => handleToggle('is_enabled', next)}
                        label="Send WhatsApp messages"
                      />
                    }
                  />
                </div>
              </div>

              <div className="set-group">
                <div className="set-group-label">What gets sent</div>
                <div className="set-list">
                  {MESSAGE_TYPES.map(({ key, label, hint }) => (
                    <Row
                      key={key}
                      label={label}
                      hint={hint}
                      trailing={
                        <Switch
                          checked={Boolean(settings[key])}
                          onChange={(next) => handleToggle(key, next)}
                          label={label}
                        />
                      }
                    />
                  ))}
                </div>
              </div>
            </>
          )}

          <div className="set-group">
            <div className="set-group-label">Sending from</div>
            <div className="set-list">
              {perms.private_status === 'APPROVED' && perms.private_number ? (
                <Row
                  icon={<CheckCircle2 size={19} />}
                  label="Your own number"
                  value={perms.private_number}
                />
              ) : (
                <Row
                  label="The shared Hivance number"
                  hint="Your salon name appears in every message, so customers know it’s you"
                />
              )}
            </div>
            {perms.private_status === 'REJECTED' && (
              <div style={{ marginTop: '0.875rem' }}>
                <Notice icon={<Info size={17} />} title="Your number wasn’t approved">
                  WhatsApp turned down the request for {perms.private_number}. Messages still go out
                  from the shared Hivance number — talk to us to try again.
                </Notice>
              </div>
            )}
          </div>
        </>
      )}
    </DetailScreen>
  );
}
