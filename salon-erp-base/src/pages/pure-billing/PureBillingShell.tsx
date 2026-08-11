import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Hexagon, Building2, Plus, IndianRupee, Sparkles, Users, MoreHorizontal } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { capabilitiesFor } from '../../lib/capabilities';
import FinancePage from '../FinancePage';
import StaffPage from '../StaffPage';
import PureMoreScreen from './PureMoreScreen';
import './pure-billing.css';

type CounterTab = 'today' | 'staff' | 'more';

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

  const caps = capabilitiesFor(workspace?.planCode, workspace?.role);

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

      {workspace && (
        <div className="workspace-bar">
          <Building2 size={12} />
          <span className="workspace-bar-name">
            {workspace.orgName}
            {workspace.branchName ? ` [${workspace.branchName}]` : ''}
          </span>
          <span className="workspace-bar-role">{workspace.role}</span>
        </div>
      )}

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
        {tab === 'more' && <PureMoreScreen />}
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

        <div className="bottom-nav-group">
          {/* Full-screen, like every other chat surface in the app — hence a route rather than a
              tab. Owner/manager only: see capabilities.canUseAI for why that changed.

              Omitted rather than disabled for a stylist. A greyed-out tab invites a tap and
              then explains itself; the thing they actually want is "My pay", which is already
              its own tab to the left. */}
          {caps.canUseAI && (
            <div className="nav-item" onClick={() => navigate('/ai')}>
              <Sparkles size={22} />
              <span>Ask AI</span>
            </div>
          )}
          <div
            className={`nav-item ${tab === 'more' ? 'active' : ''}`}
            onClick={() => setTab('more')}
          >
            <MoreHorizontal size={22} />
            <span>More</span>
          </div>
        </div>
      </nav>
    </div>
  );
}
