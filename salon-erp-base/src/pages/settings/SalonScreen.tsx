import { Info } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { DetailScreen, Row, Notice } from './primitives';
import { SUPPORT_URL } from './support';

const SALON_TYPE_LABELS: Record<string, string> = {
  UNISEX: 'Unisex',
  MENS: 'Men only',
  WOMENS: 'Women only',
};

/**
 * Salon details — read-only today.
 *
 * The old screen rendered these as three disabled text inputs, each with its own "contact
 * support" caption. Disabled inputs invite you to try typing in them; plain rows don't.
 * One notice at the bottom explains the whole screen instead of three separate captions.
 */
export default function SalonScreen({ onBack }: { onBack: () => void }) {
  const { workspace } = useAuth();
  const salonType = workspace?.salonType || 'UNISEX';

  return (
    <DetailScreen title="Salon details" onBack={onBack}>
      <div className="set-group">
        <div className="set-list">
          <Row label="Salon name" value={workspace?.orgName ?? '—'} />
          <Row label="Serves" value={SALON_TYPE_LABELS[salonType] ?? salonType} />
          <Row label="Plan" value="Free trial" />
        </div>
      </div>

      <div className="set-group">
        <Notice icon={<Info size={17} />}>
          Changing your salon name, type or plan needs our help — it affects your bills and
          your public booking page.{' '}
          <a href={SUPPORT_URL} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent-primary)', fontWeight: 600 }}>
            Contact us
          </a>
          .
        </Notice>
      </div>
    </DetailScreen>
  );
}
