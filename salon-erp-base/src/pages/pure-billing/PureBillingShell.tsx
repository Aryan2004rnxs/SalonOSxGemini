import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Hexagon, Building2, ChevronsUpDown, Plus, IndianRupee, Sparkles, Users, Scissors, Settings } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { capabilitiesFor } from '../../lib/capabilities';
import FinancePage from '../FinancePage';
import StaffPage from '../StaffPage';
import CustomersPage from '../CustomersPage';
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
  const { workspace } = useAuth();
  const [tab, setTab] = useState<CounterTab>('today');
  const [switcherOpen, setSwitcherOpen] = useState(false);

  const caps = capabilitiesFor(workspace?.planCode, workspace?.role, {
    financeScope: workspace?.financeScope,
    customerScope: workspace?.customerScope,
  });

  /**
   * What the second tab actually is, because there are now four possible answers and the old
   * two-way `canManageStaff ? roster : salary` had no correct one for a front desk.
   *
   * A receptionist manages nobody, so the roster is wrong, and performs no services, so
   * `canSeeOwnSalary` is false and the pay screen would be a blank with an explanation. The
   * front-desk equivalent of "what am I owed" is "who is this customer" — so on a Full branch
   * with any customer access at all, that slot becomes Customers.
   *
   * `null` when there is genuinely nothing, and the nav item then disappears rather than
   * becoming a spacer or a disabled tab — see the note further down about what happened when
   * a role lost this slot and the right half of the bar collapsed to one item. A desk with no
   * customer access still has Today, Bill, Services and Settings, which is not collapsed.
   */
  const secondTab: 'roster' | 'salary' | 'customers' | null =
    caps.canManageStaff ? 'roster'
    : workspace?.role === 'RECEPTIONIST' ? (caps.canSearchCustomers ? 'customers' : null)
    : caps.canSeeOwnSalary ? 'salary'
    : null;

  /*
   * The workspace bar is ALWAYS a control. This is a reversal, and the reason is worth keeping.
   *
   * It first shipped self-hiding: two HEAD counts on mount, and the bar only became a button when
   * there was more than one branch or more than one membership. That followed BranchesScreen's
   * line ("a single-salon owner never sees a switcher for something they can't switch") and it
   * was wrong here, for two reasons:
   *
   *   1. It is undiscoverable at exactly the moment it matters. The day you accept an invite to a
   *      second salon is the day you need this control, and until that day you have never seen
   *      it, so you do not know the app can do it. A switcher nobody has ever seen is a switcher
   *      nobody looks for.
   *   2. Silence is indistinguishable from a missing feature. A single-branch owner tapping the
   *      bar and getting nothing reads as broken; the honest answer — "you work at one branch of
   *      one salon" — can only be given by a sheet that opens.
   *
   * So the sheet always opens and always answers, and the "nothing to switch to" case is a real
   * explanatory state inside it (WorkspaceSwitcher's ws-switcher-empty) with a way onward, not an
   * absent affordance. That also removes two Postgres round trips from every Counter mount.
   */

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

      {/* The bar was a static div, which is why there was no way to change branch on this plan at
          all. It is now always a button. The label is unchanged — it is also how someone confirms
          which shop's till they are about to bill into — and the chevron is what says "tappable"
          on a bar people have been reading as a caption for months. */}
      {workspace && (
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
      )}

      {switcherOpen && (
        <WorkspaceSwitcher
          onClose={() => setSwitcherOpen(false)}
          // The one useful thing to offer someone with nowhere to switch: the hub that holds
          // "Join another salon". Closing first, then moving, so the sheet is not animating out
          // over a screen change.
          onGoToSettings={() => { setSwitcherOpen(false); setTab('settings'); }}
        />
      )}

      <main className="main-content animate-slide-up">
        {/* Finance IS the home screen here. There is no separate dashboard to build: on a
            billing-only plan the only thing worth seeing on open is what has been taken
            today, and FinancePage already leads with exactly that. */}
        {tab === 'today' && <FinancePage />}
        {tab === 'staff' && secondTab === 'roster' && <StaffPage />}
        {/* A stylist tapping Staff gets their own pay rather than a roster they cannot edit.
            Sending them to the roster and disabling everything on it would answer a question
            nobody asked; "what am I owed" is the question they actually have. */}
        {tab === 'staff' && secondTab === 'salary' && <PureMoreScreen initialScreen="salary" />}
        {/* And a front desk gets the customer it is about to bill. Reads are scoped by
            customer_scope: SEARCH finds one person with the phone number masked, FULL unmasks
            and allows browsing — enforced in search_salon_customers and the customers policy
            (migrations 043/044), not here. */}
        {tab === 'staff' && secondTab === 'customers' && <CustomersPage />}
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
          {secondTab && (
            <div
              className={`nav-item ${tab === 'staff' ? 'active' : ''}`}
              onClick={() => setTab('staff')}
            >
              <Users size={22} />
              <span>
                {secondTab === 'roster' ? 'Staff'
                  : secondTab === 'customers' ? 'Customers'
                  : 'My pay'}
              </span>
            </div>
          )}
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
          prices is the right one: on a plan whose only configuration IS what you charge for, it
          is the most-used row in the hub, and looking up what something costs is a question a
          stylist has mid-bill. An owner keeps Ask AI in that slot and reaches Services through
          Settings.

          The tab stays for every role even though writing is now OWNER-only (migration 037 —
          this used to cite `canEditServices` being true for everyone, which was the price-list
          hole, not a feature). What a stylist gets here is the rate card, read-only: the add
          button, the pencil and the show/hide toggle are not rendered for them. Removing the
          tab instead would take away the lookup and leave that half of the nav bar with one
          item again, which is the layout bug this slot was added to fix.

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
