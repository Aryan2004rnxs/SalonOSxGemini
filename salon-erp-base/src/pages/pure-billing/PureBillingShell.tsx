import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Hexagon, Building2, ChevronsUpDown, Plus, IndianRupee, Sparkles, Users, Scissors, Settings } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { capabilitiesFor } from '../../lib/capabilities';
import FinancePage from '../FinancePage';
import StaffPage from '../StaffPage';
import PureMoreScreen from './PureMoreScreen';
import WorkspaceSwitcher from './WorkspaceSwitcher';
import './pure-billing.css';

type CounterTab = 'today' | 'staff' | 'services' | 'settings';

/**
 * The whole app, for a branch on the Counter plan.
 *
 * ── WHY A SEPARATE SHELL RATHER THAN GATING Dashboard.tsx ─────────────────────────────────
 *
 * Dashboard.tsx is 700 lines whose body is a run of inline `activeTab === '...' &&` blocks and
 * whose bottom nav is five hardcoded slots with a role-conditional fifth. Making that
 * plan-aware would mean threading a second condition through every one of those sites, in a
 * file that is simultaneously the busiest screen in the product. Two shells that each render
 * one product is easier to reason about than one shell that renders two, and it means a change
 * to the Counter experience cannot break the full one.
 *
 * The cost is that the chrome is written twice. That cost is paid down by reusing the existing
 * CSS classes verbatim (`app-container`, `header`, `workspace-bar`, `bottom-nav`, `nav-item`,
 * `nav-item-circle-plus`) rather than restyling — so the two shells stay visually identical
 * without sharing a component, and a token change in index.css moves both.
 *
 * ── WHAT IS DELIBERATELY NOT HERE ────────────────────────────────────────────────────────
 *
 * No Customers, Bookings, WhatsApp, campaigns or wallets — that is the plan. No notification
 * bell either: app_notifications is almost entirely booking-driven (arrivals, overdue
 * appointments, reschedules), so on a plan with no bookings it would be a permanently empty
 * tray. No drafts queue, because this POS never opens one.
 *
 * Reaching any of those by URL is already handled: App.tsx routes `/*` here, and migration
 * 027's RESTRICTIVE policies return zero rows from those tables regardless of what renders.
 */
export default function PureBillingShell() {
  const navigate = useNavigate();
  const { workspace, user } = useAuth();
  const [tab, setTab] = useState<CounterTab>('today');
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [hasSomewhereToSwitch, setHasSomewhereToSwitch] = useState(false);

  const caps = capabilitiesFor(workspace?.planCode, workspace?.role);

  /*
   * Is there anywhere to switch TO?
   *
   * The workspace bar only becomes a control when the answer is yes — BranchesScreen holds the
   * same line twice ("a single-salon owner never sees a switcher for something they can't
   * switch"), and a button whose only outcome is "nothing here" is worse than no button.
   *
   * Two HEAD counts, no rows fetched. An owner may stand at any active branch of their org;
   * everyone else only at their assignments, which is the same rule WorkspaceSwitcher applies
   * when it lists them.
   */
  useEffect(() => {
    let cancelled = false;
    const orgId = workspace?.orgId;
    const userId = user?.id;
    if (!orgId || !userId) return;

    async function count() {
      const branchCount = workspace?.role === 'OWNER'
        ? supabase.from('branches').select('id', { count: 'exact', head: true })
            .eq('org_id', orgId!).eq('is_active', true)
        : supabase.from('staff_branch_assignments').select('branch_id', { count: 'exact', head: true })
            .eq('user_id', userId!);

      const [branches, orgs] = await Promise.all([
        branchCount,
        supabase.from('memberships').select('org_id', { count: 'exact', head: true })
          .eq('user_id', userId!).eq('is_active', true),
      ]);

      if (cancelled) return;
      setHasSomewhereToSwitch((branches.count ?? 0) > 1 || (orgs.count ?? 0) > 1);
    }

    count();
    return () => { cancelled = true; };
  }, [workspace?.orgId, workspace?.role, user?.id]);

  return (
    <div className="app-container">
      <header className="header">
        <div className="header-title">
          <Hexagon className="text-gradient" size={24} />
          <h1 className="h2 text-gradient" style={{ margin: 0 }}>Hivance</h1>
        </div>
        <div className="header-actions">
          <span className="counter-plan-chip">Counter</span>
        </div>
      </header>

      {/* The bar was a static div, which is why there was no way to change branch on this plan
          at all. It becomes a button only when there is somewhere to go — see the count effect
          above. The label is unchanged either way, because it is also how someone confirms which
          shop's till they are about to bill into. */}
      {workspace && (hasSomewhereToSwitch ? (
        <button
          type="button"
          className="workspace-bar workspace-bar-button"
          onClick={() => setSwitcherOpen(true)}
          aria-label="Switch branch or salon"
        >
          <Building2 size={12} />
          <span className="workspace-bar-name">
            {workspace.orgName}
            {workspace.branchName ? ` [${workspace.branchName}]` : ''}
          </span>
          <ChevronsUpDown size={12} className="workspace-bar-switch-icon" />
          <span className="workspace-bar-role">{workspace.role}</span>
        </button>
      ) : (
        <div className="workspace-bar">
          <Building2 size={12} />
          <span className="workspace-bar-name">
            {workspace.orgName}
            {workspace.branchName ? ` [${workspace.branchName}]` : ''}
          </span>
          <span className="workspace-bar-role">{workspace.role}</span>
        </div>
      ))}

      {switcherOpen && <WorkspaceSwitcher onClose={() => setSwitcherOpen(false)} />}

      <main className="main-content animate-slide-up">
        {/* Finance IS the home screen here. There is no separate dashboard to build: on a
            billing-only plan the only thing worth seeing on open is what has been taken
            today, and FinancePage already leads with exactly that. */}
        {tab === 'today' && <FinancePage />}
        {tab === 'staff' && caps.canManageStaff && <StaffPage />}
        {/* A stylist tapping Staff gets their own pay rather than a roster they cannot edit.
            Sending them to the roster and disabling everything on it would answer a question
            nobody asked; "what am I owed" is the question they actually have. */}
        {tab === 'staff' && !caps.canManageStaff && <PureMoreScreen initialScreen="salary" />}
        {/* Its own tab rather than a deep link into 'settings', so the highlighted tab and the
            screen on show never disagree. PureMoreScreen suppresses the back arrow when it is
            entered directly, the same way the "My pay" tab does. */}
        {tab === 'services' && <PureMoreScreen initialScreen="services" />}
        {tab === 'settings' && <PureMoreScreen />}
      </main>

      <nav className="bottom-nav">
        <div className="bottom-nav-group">
          <div
            className={`nav-item ${tab === 'today' ? 'active' : ''}`}
            onClick={() => setTab('today')}
          >
            <IndianRupee size={22} />
            <span>Today</span>
          </div>
          <div
            className={`nav-item ${tab === 'staff' ? 'active' : ''}`}
            onClick={() => setTab('staff')}
          >
            <Users size={22} />
            <span>{caps.canManageStaff ? 'Staff' : 'My pay'}</span>
          </div>
        </div>

        {/* The reason the plan exists. Biggest target on the screen, dead centre, reachable
            with a thumb on a phone held one-handed at a counter. */}
        <div className="nav-item-center-container">
          <div
            className="nav-item-circle-plus"
            onClick={() => navigate('/walk-in')}
            aria-label="New bill"
          >
            <Plus size={26} />
          </div>
        </div>

        {/*
          ── WHY THIS SIDE HAS TWO SLOTS AND NOT ONE ────────────────────────────────────────

          It used to render "Ask AI" then "More", and Ask AI is owner/manager only. So for a
          stylist the whole right half of the bar collapsed to a single item: two tabs left of
          the + and one to the right of it, with `.bottom-nav-group { flex: 1 }` stretching that
          one item across the entire half so it sat visually adrift of everything else.

          The fix is a real second destination, not a spacer and not a disabled tab. Services &
          prices is the right one: `canEditServices` is true for every role (catalog_items RLS
          has no role predicate, and a stylist correcting a price mid-bill is normal), and on a
          plan whose only configuration IS what you charge for, it is the most-used row in the
          hub. An owner keeps Ask AI in that slot and reaches Services through Settings.

          "More" is also gone. It named the mechanism ("there is additional content") instead of
          the destination, which is what made it uninformative — and the full shell already calls
          this exact screen "Settings" for a stylist (Dashboard.tsx:693), so the two shells now
          agree.
        */}
        <div className="bottom-nav-group">
          {caps.canUseAI ? (
            /* Full-screen, like every other chat surface in the app — hence a route rather than
               a tab. See capabilities.canUseAI for why it is owner/manager only. */
            <div className="nav-item" onClick={() => navigate('/ai')}>
              <Sparkles size={22} />
              <span>Ask AI</span>
            </div>
          ) : (
            <div
              className={`nav-item ${tab === 'services' ? 'active' : ''}`}
              onClick={() => setTab('services')}
            >
              <Scissors size={22} />
              <span>Services</span>
            </div>
          )}
          <div
            className={`nav-item ${tab === 'settings' ? 'active' : ''}`}
            onClick={() => setTab('settings')}
          >
            <Settings size={22} />
            <span>Settings</span>
          </div>
        </div>
      </nav>
    </div>
  );
}
