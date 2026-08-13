import { useState, useEffect, useCallback } from 'react';
import {
  Scissors, Users, Ticket, Store, Moon, Sun, LogOut, ChevronRight,
  LifeBuoy, MapPin, Wallet, ArrowUpCircle, CalendarCheck,
} from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { useTheme } from '../../contexts/ThemeContext';
import { capabilitiesFor } from '../../lib/capabilities';
import { planByCode, formatPrice } from '../../lib/plans';
import { Group, Row, Switch } from '../settings/primitives';
import ServicesScreen from '../settings/ServicesScreen';
import ProfileScreen from '../settings/ProfileScreen';
import SalonScreen from '../settings/SalonScreen';
import InvitesScreen from '../settings/InvitesScreen';
import JoinSalonScreen from '../settings/JoinSalonScreen';
import PayrollScreen from '../settings/PayrollScreen';
import { SUPPORT_URL } from '../settings/support';
import SalaryRulesScreen from './SalaryRulesScreen';
import UpgradeScreen from './UpgradeScreen';
import '../settings.css';

type Screen = 'hub' | 'profile' | 'services' | 'salary' | 'payroll' | 'invites' | 'join' | 'salon' | 'upgrade';

interface Props {
  /** Lets the shell deep-link straight to a screen — the Staff tab sends a stylist to 'salary'. */
  initialScreen?: Screen;
}

/**
 * "More", for the Counter plan.
 *
 * A separate hub rather than SettingsPage, because that file's `Screen` union hardwires the
 * booking page, WhatsApp, branches and the workflow-mode chooser — four destinations that must
 * not exist on this plan. Gating each of them there would leave the Counter experience one
 * forgotten `&&` away from linking somewhere the server then refuses to answer.
 *
 * Everything here that already existed is mounted unchanged: ServicesScreen, ProfileScreen,
 * SalonScreen, InvitesScreen, JoinSalonScreen, and the Group/Row/Switch primitives. Only the
 * hub itself and two screens (salary rules, upgrade) are new.
 *
 * Notably absent from the full settings hub, and why:
 *   • "How billing works" — workflow_mode has no effect under this plan (plan_code overrides
 *     it), so offering the choice would be a control that does nothing.
 *   • "Branches" — CREATING a second shop is a plan decision, and plan_code is not
 *     client-writable. MOVING to a branch you already belong to is not the same decision, and
 *     conflating the two is why this plan shipped with no way to change branch at all; that
 *     half now lives in the workspace bar (WorkspaceSwitcher), not here.
 *   • Online booking page, WhatsApp — not in the plan.
 */
export default function PureMoreScreen({ initialScreen = 'hub' }: Props) {
  const { workspace, user, signOut } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [screen, setScreen] = useState<Screen>(initialScreen);
  const [serviceCount, setServiceCount] = useState<number | undefined>();

  const caps = capabilitiesFor(workspace?.planCode, workspace?.role);
  const plan = planByCode(workspace?.planCode);

  const back = useCallback(() => setScreen('hub'), []);

  // Same reason as SettingsPage: hub and detail screens swap inside the same .main-content
  // scroll container, which keeps its scrollTop across the swap.
  useEffect(() => {
    document.querySelector('.main-content')?.scrollTo({ top: 0 });
  }, [screen]);

  const handleServiceCount = useCallback((activeServices: number) => setServiceCount(activeServices), []);

  switch (screen) {
    case 'profile':
      return <ProfileScreen onBack={back} />;
    case 'services':
      // Same rule as 'salary' below: entered straight from its own bottom-nav tab, there is no
      // hub behind it to go back to.
      return (
        <ServicesScreen
          onBack={initialScreen === 'services' ? undefined : back}
          onCountChange={handleServiceCount}
        />
      );
    case 'salary':
      // A staff member arriving from the "My pay" tab has nowhere to go back to, so the back
      // affordance is suppressed rather than pointing at a hub they didn't come from.
      return (
        <SalaryRulesScreen
          onBack={initialScreen === 'salary' ? undefined : back}
          onOpenPayroll={() => setScreen('payroll')}
        />
      );
    case 'payroll':
      return <PayrollScreen onBack={back} />;
    case 'invites':
      return <InvitesScreen onBack={back} />;
    case 'join':
      return <JoinSalonScreen onBack={back} />;
    case 'salon':
      return <SalonScreen onBack={back} />;
    case 'upgrade':
      return <UpgradeScreen onBack={back} />;
  }

  const userName = (user?.user_metadata?.full_name as string | undefined) ?? '';
  const initial = (workspace?.orgName || userName || 'S').charAt(0).toUpperCase();

  return (
    <div className="set animate-fade-in">
      <h2 className="set-identity-heading">
        <button type="button" className="set-identity" onClick={() => setScreen('profile')}>
          <span className="set-avatar">{initial}</span>
          <span className="set-identity-text">
            <span className="set-identity-name">{workspace?.orgName ?? 'My salon'}</span>
            <span className="set-identity-sub">
              <MapPin size={12} style={{ flexShrink: 0 }} />
              <span className="set-identity-branch">{workspace?.branchName || 'Main branch'}</span>
              <span className="set-pill set-pill-role">{workspace?.role ?? 'STAFF'}</span>
            </span>
          </span>
          <ChevronRight size={18} className="set-row-chevron" />
        </button>
      </h2>

      {/* ── Your counter ──
          One row, because on this plan there is exactly one thing to configure: what you
          charge for. The row is open to every role — a stylist needs to look up a price — but
          the screen only offers add/edit/hide to an owner, matching catalog_items' policies
          since migration 037. See capabilities.canEditServices. */}
      <Group label="Your counter">
        <Row
          icon={<Scissors size={19} />}
          label="Services & prices"
          value={serviceCount !== undefined ? String(serviceCount) : undefined}
          onClick={() => setScreen('services')}
        />
      </Group>

      {/* ── Your team ──
          The salary row is the one that changes meaning by role: an owner sets how pay is
          calculated for everyone, a stylist reads their own. Same screen, different scope —
          enforced in Postgres by staff_salary_rules' policies and get_staff_earnings(), not
          by which label is shown here. */}
      <Group label="Your team">
        <Row
          icon={<Wallet size={19} />}
          label={caps.canSetSalaryRules ? 'Salaries & commission' : 'My pay'}
          hint={
            caps.canSetSalaryRules
              ? 'Base, per-service rate, or a share of the bill'
              : 'How your pay is worked out'
          }
          onClick={() => setScreen('salary')}
        />
        {/* Payroll was written once (migration 033 + settings/PayrollScreen.tsx) and then wired
            only into SettingsPage — the FULL shell — so a Counter salon had no way to reach it.
            That was an oversight, not a plan boundary: migration 027's RESTRICTIVE gate covers
            customers, appointments, campaigns and WhatsApp, and payroll_runs is deliberately not
            among them, so every RPC this screen calls already answers a Counter owner. Paying
            wages is not a feature of a plan.

            OWNER only, matching SettingsPage and migration 033: create_payroll_draft,
            finalise_payroll_run and mark_payroll_paid each RAISE for any other role, so a
            manager would get a screen of buttons that all fail. */}
        {caps.canRunPayroll && (
          <Row
            icon={<CalendarCheck size={19} />}
            label="Payroll"
            hint="Pay for any date range and see who is still owed"
            onClick={() => setScreen('payroll')}
          />
        )}
        {caps.canManageStaff && (
          <Row
            icon={<Ticket size={19} />}
            label="Unused invites"
            onClick={() => setScreen('invites')}
          />
        )}
        <Row
          icon={<Users size={19} />}
          label="Join another salon"
          hint="If someone gave you an invite code"
          onClick={() => setScreen('join')}
        />
      </Group>

      {caps.canSetSalaryRules && (
        <Group label="Salon">
          <Row icon={<Store size={19} />} label="Salon details" onClick={() => setScreen('salon')} />
        </Group>
      )}

      {/* ── Plan ──
          Shown only to an owner on Counter (capabilities.canSeeUpgradeOffer). Dangling an
          upgrade in front of a stylist who cannot buy it is noise, and showing it on the Full
          plan would be an upsell to something they already have. */}
      {caps.canSeeUpgradeOffer && plan && (
        <Group label="Your plan">
          <Row
            icon={<ArrowUpCircle size={19} />}
            label={`${plan.name} · ${formatPrice(plan.priceMonthly)}/month`}
            hint="See what the Full plan adds"
            onClick={() => setScreen('upgrade')}
          />
        </Group>
      )}

      <Group label="App">
        <Row
          icon={theme === 'dark' ? <Moon size={19} /> : <Sun size={19} />}
          label="Dark mode"
          onClick={toggleTheme}
          switchState={theme === 'dark'}
          trailing={
            <Switch checked={theme === 'dark'} onChange={toggleTheme} label="Dark mode" presentational />
          }
        />
        <Row
          icon={<LifeBuoy size={19} />}
          label="Get help"
          onClick={() => window.open(SUPPORT_URL, '_blank', 'noopener,noreferrer')}
        />
      </Group>

      <Group>
        <Row icon={<LogOut size={19} />} label="Sign out" onClick={signOut} danger />
      </Group>

      <div className="set-footer">
        <div className="set-footer-brand">Hivance</div>
        <div>Made for Indian salons</div>
      </div>
    </div>
  );
}
