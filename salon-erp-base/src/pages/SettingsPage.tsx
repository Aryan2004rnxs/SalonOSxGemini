import { useState, useEffect, useCallback } from 'react';
import {
  Scissors, IndianRupee, Globe, MessageCircle, Users, Ticket, MapPin,
  Store, Moon, Sun, LogOut, ChevronRight, LifeBuoy, Percent, Wallet, CalendarCheck,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useTheme } from '../contexts/ThemeContext';
import BookingSetupPage from './BookingSetupPage';
import { Group, Row, Pill, Switch } from './settings/primitives';
import { useSettingsSummary } from './settings/useSettingsSummary';
import ServicesScreen from './settings/ServicesScreen';
import BillingStyleScreen from './settings/BillingStyleScreen';
import TaxAndDiscountScreen from './settings/TaxAndDiscountScreen';
import SalaryRulesScreen from './pure-billing/SalaryRulesScreen';
import PayrollScreen from './settings/PayrollScreen';
import WhatsAppScreen from './settings/WhatsAppScreen';
import BranchesScreen from './settings/BranchesScreen';
import ProfileScreen from './settings/ProfileScreen';
import SalonScreen from './settings/SalonScreen';
import InvitesScreen from './settings/InvitesScreen';
import JoinSalonScreen from './settings/JoinSalonScreen';
import { SUPPORT_URL } from './settings/support';
import './settings.css';
import './auth/auth.css';

/**
 * Settings hub.
 *
 * Structured after the settings screen every Indian smartphone user already knows —
 * WhatsApp: an identity block, then a flat list of destinations, then configuration one
 * level deeper. The previous version put six expanded cards, four inline toggles, a
 * segmented control and two nested modals on one screen, which meant you had to study it
 * before you could use it.
 *
 * Two rules hold this together:
 *   1. A hub row is a destination, not a control — except theme and sign out, which are
 *      genuinely one tap and belong where you can reach them without hunting.
 *   2. A row shows its live value, never a description. Explanations live once at the top
 *      of the screen they belong to.
 *
 * Every screen below is the same feature, same table, same RLS path as before. Nothing
 * about what this page can do changed — only how much of it you have to look at.
 */

type Screen =
  | 'hub'
  | 'profile'
  | 'salon'
  | 'services'
  | 'billing-style'
  | 'tax-discounts'
  | 'salary'
  | 'payroll'
  | 'booking'
  | 'whatsapp'
  | 'invites'
  | 'join'
  | 'branches';

interface SettingsPageProps {
  setActiveTab?: (tab: string) => void;
}

export default function SettingsPage({ setActiveTab }: SettingsPageProps = {}) {
  const { workspace, user, signOut } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [screen, setScreen] = useState<Screen>('hub');

  const isOwner = workspace?.role === 'OWNER';
  const isOwnerOrManager = isOwner || workspace?.role === 'MANAGER';

  // Only fetched while the hub is on screen. Returning to the hub re-runs it, so a count
  // changed on a detail screen is fresh without any explicit invalidation here.
  const { summary, setSummary } = useSettingsSummary(screen === 'hub');

  const back = useCallback(() => setScreen('hub'), []);

  // Hub and detail screens swap inside the same scroll container (.main-content), which
  // keeps its scrollTop across the swap — tap a row from the bottom of a long hub and the
  // detail screen would open already scrolled past its own header.
  useEffect(() => {
    document.querySelector('.main-content')?.scrollTo({ top: 0 });
  }, [screen]);

  const handleServiceCount = useCallback(
    (activeServices: number) => setSummary((prev) => ({ ...prev, activeServices })),
    [setSummary]
  );

  switch (screen) {
    case 'profile':
      return <ProfileScreen onBack={back} />;
    case 'salon':
      return <SalonScreen onBack={back} />;
    case 'services':
      return <ServicesScreen onBack={back} onCountChange={handleServiceCount} />;
    case 'billing-style':
      return <BillingStyleScreen onBack={back} />;
    case 'tax-discounts':
      return <TaxAndDiscountScreen onBack={back} />;
    // Both of these were previously reachable ONLY under the Counter plan — SalaryRulesScreen was
    // imported by exactly one file, pure-billing/PureMoreScreen. So a FULL-plan owner, paying
    // more, could not set a salary rule or see a pay derivation at all. That was never a plan
    // gate: canSetSalaryRules has no plan term and the tables are plan-agnostic. It was a missing
    // link, and this is the link.
    case 'salary':
      return <SalaryRulesScreen onBack={back} onOpenPayroll={() => setScreen('payroll')} />;
    case 'payroll':
      return <PayrollScreen onBack={back} />;
    case 'booking':
      return <BookingSetupPage onBack={back} />;
    case 'whatsapp':
      return <WhatsAppScreen onBack={back} />;
    case 'invites':
      return <InvitesScreen onBack={back} />;
    case 'join':
      return <JoinSalonScreen onBack={back} />;
    case 'branches':
      return <BranchesScreen onBack={back} />;
  }

  const userName = (user?.user_metadata?.full_name as string | undefined) ?? '';
  const initial = (workspace?.orgName || userName || 'S').charAt(0).toUpperCase();

  return (
    <div className="set animate-fade-in">
      {/* Identity — who you are and where you're working, the way WhatsApp opens with
          your own card. Tapping it goes to your profile, matching that expectation.

          The heading wraps the button rather than sitting inside it: a heading nested in a
          button is invalid HTML, and this way the salon name is both the page's h2 and the
          button's accessible name. */}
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
          The things a salon owner touches often, in the order a day touches them:
          the price list, then how the till behaves.

          The Services row is open to every role, but the SCREEN behind it is read-only unless
          you are the owner. That narrowing did eventually happen, in migration 037: the
          catalog_items policy this comment used to cite as having "no role predicate" was
          letting any stylist rewrite every price in the salon. Reading stays open because
          billing needs the price; see capabilities.canEditServices. */}
      <Group label="Your counter">
        <Row
          icon={<Scissors size={19} />}
          label="Services & prices"
          value={summary.activeServices !== undefined ? String(summary.activeServices) : undefined}
          onClick={() => setScreen('services')}
        />
        {isOwner && (
          <Row
            icon={<IndianRupee size={19} />}
            label="How billing works"
            value={
              workspace?.workflowMode === 'CUSTOMER_FIRST' ? 'Check in first' : 'Straight to the bill'
            }
            onClick={() => setScreen('billing-style')}
          />
        )}
        {/* Managers can open it read-only — a stylist's commission basis is the terms of their
            pay, not a secret. Writing is OWNER-only, in RLS and in the screen. */}
        {isOwnerOrManager && (
          <Row
            icon={<Percent size={19} />}
            label="Tax & discounts"
            value={summary.taxEnabled === undefined
              ? undefined
              : summary.taxEnabled ? 'GST on' : 'No GST'}
            onClick={() => setScreen('tax-discounts')}
          />
        )}
      </Group>

      {/* ── Customers ──
          Both rows are outward-facing: what customers see, and what reaches their phone.
          Grouping them by who they affect is truer than grouping them by which table they
          write to. */}
      {isOwnerOrManager && (
        <Group label="Customers">
          <Row
            icon={<Globe size={19} />}
            label="Online booking page"
            value={
              summary.bookingPublished === undefined ? undefined : summary.bookingPublished ? (
                <Pill tone="live">Live</Pill>
              ) : (
                <Pill tone="off">Draft</Pill>
              )
            }
            onClick={() => setScreen('booking')}
          />
          {isOwner && (
            <Row
              icon={<MessageCircle size={19} />}
              label="WhatsApp messages"
              value={
                summary.whatsappAvailable === false
                  ? 'Not on your plan'
                  : summary.whatsappOn === undefined
                    ? undefined
                    : summary.whatsappOn
                      ? 'On'
                      : 'Off'
              }
              onClick={() => setScreen('whatsapp')}
            />
          )}
        </Group>
      )}

      {/* ── Your team ── */}
      <Group label="Your team">
        {isOwnerOrManager && setActiveTab && (
          <Row
            icon={<Users size={19} />}
            label="Staff"
            value={summary.teamSize !== undefined ? String(summary.teamSize) : undefined}
            onClick={() => setActiveTab('staff')}
          />
        )}
        {/* Everyone sees this — the owner authors rules, everyone else reads what theirs paid
            them. SalaryRulesScreen forks on canSetSalaryRules internally, so the label is the
            only thing that changes here. */}
        <Row
          icon={<Wallet size={19} />}
          label={isOwner ? 'Salaries & commission' : 'My pay'}
          hint={isOwner ? undefined : 'How your pay is worked out'}
          onClick={() => setScreen('salary')}
        />
        {isOwner && (
          <Row
            icon={<CalendarCheck size={19} />}
            label="Payroll"
            hint="Pay for any date range and see who is still owed"
            onClick={() => setScreen('payroll')}
          />
        )}
        {isOwnerOrManager && (
          <Row
            icon={<Ticket size={19} />}
            label="Unused invites"
            value={summary.pendingInvites ? String(summary.pendingInvites) : undefined}
            onClick={() => setScreen('invites')}
          />
        )}
        <Row
          icon={<Ticket size={19} />}
          label="Join another salon"
          hint="If someone gave you an invite code"
          onClick={() => setScreen('join')}
        />
      </Group>

      {/* ── Salon ── */}
      <Group label="Salon">
        <Row
          icon={<MapPin size={19} />}
          label="Branches"
          value={workspace?.branchName || undefined}
          onClick={() => setScreen('branches')}
        />
        {isOwner && (
          <Row
            icon={<Store size={19} />}
            label="Salon details"
            onClick={() => setScreen('salon')}
          />
        )}
      </Group>

      {/* ── App ──
          Dark mode is a switch, not a destination — it's a boolean, and flipping it in
          place is one tap instead of three. Sign out sits last and alone, where nobody
          reaches it by accident. */}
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
