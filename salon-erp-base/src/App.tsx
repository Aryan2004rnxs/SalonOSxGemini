import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { Hexagon } from 'lucide-react';
import { useAuth } from './contexts/AuthContext';
import LoginPage from './pages/auth/LoginPage';
import NamePage from './pages/auth/NamePage';
import OrgSetupPage from './pages/auth/OrgSetupPage';
import WorkspaceSelectorPage from './pages/auth/WorkspaceSelectorPage';
import Dashboard from './pages/Dashboard';
import NewWalkInPage from './pages/NewWalkInPage';
import PureBillingShell from './pages/pure-billing/PureBillingShell';
import PureBillPage from './pages/pure-billing/PureBillPage';
import { isCounterPlan, usesCounterShell, capabilitiesFor } from './lib/capabilities';
import AIPage from './pages/AIPage';
import TestDemoPage from './pages/TestDemoPage';
import ExternalRedirect from './pages/public/ExternalRedirect';
import PWAInstallPrompt from './components/PWAInstallPrompt';
import BookingPortalRedirect from './pages/public/BookingPortalRedirect';
import AttendancePage from './pages/Attendance/AttendancePage';
import StaffAccessPage from './pages/StaffAccessPage';
import './App.css';


// Public paths that do not require authentication
const PUBLIC_PATHS = ['/pricing', '/terms', '/privacy', '/refunds', '/contact', '/booking'];

function LoadingScreen() {
  return (
    <div className="auth-loading">
      <div className="auth-loading-pulse">
        <Hexagon size={24} />
      </div>
    </div>
  );
}

export default function App() {
  const { workspaceState, workspace } = useAuth();
  const location = useLocation();

  const isPublicPath = PUBLIC_PATHS.includes(location.pathname) || location.pathname.startsWith('/book/');

  // Show loading screen only if we don't have cached workspace data
  if (!isPublicPath && (workspaceState === 'loading' || workspaceState === 'resolving') && !workspace) {
    return <LoadingScreen />;
  }

  return (
    <>
      <Routes>
        {/* Public pages — redirect to hivance.app landing site */}
        <Route path="/pricing" element={<ExternalRedirect />} />
        <Route path="/terms" element={<ExternalRedirect />} />
        <Route path="/privacy" element={<ExternalRedirect />} />
        <Route path="/refunds" element={<ExternalRedirect />} />
        <Route path="/contact" element={<ExternalRedirect />} />

        {/* Customer booking moved to booking.hivance.app (separate Next.js app).
            These routes only redirect legacy links that are already in the wild —
            WhatsApp messages sent by services/whatsapp-bridge pointed here. */}
        <Route path="/booking" element={<BookingPortalRedirect />} />
        <Route path="/book/:branchId" element={<BookingPortalRedirect />} />

        {workspaceState === 'no_session' && (
          <>
            <Route path="/login" element={<LoginPage />} />
            <Route path="*" element={<Navigate to="/login" replace />} />
          </>
        )}

        {workspaceState === 'needs_name' && (
          <>
            <Route path="/name" element={<NamePage />} />
            <Route path="*" element={<Navigate to="/name" replace />} />
          </>
        )}

        {workspaceState === 'no_membership' && (
          <>
            <Route path="/setup" element={<OrgSetupPage />} />
            <Route path="*" element={<Navigate to="/setup" replace />} />
          </>
        )}

        {workspaceState === 'select_workspace' && (
          <>
            <Route path="/select" element={<WorkspaceSelectorPage />} />
            <Route path="*" element={<Navigate to="/select" replace />} />
          </>
        )}

        {(workspaceState === 'ready' || (workspace && (workspaceState === 'loading' || workspaceState === 'resolving'))) && (
          <>
            {/* The Counter plan (₹199) is a different product, not a variant of this one: no
                customers, no bookings, no marketing. Rather than thread a plan condition
                through Dashboard's 700-line tab switchboard and 5-slot nav, it gets its own
                shell and its own POS, chosen here.

                Both routes are switched, not just the shell — otherwise typing /walk-in
                directly would open the full walk-in screen with its customer-capture fields
                on a plan whose whole point is not having them. Reaching the underlying DATA
                is separately impossible: migration 027's RESTRICTIVE policies return zero
                rows from customers, appointments, campaigns and WhatsApp for these sessions,
                so this switch is about what makes sense to show, not about access. */}
            <Route
              path="/walk-in"
              element={isCounterPlan(workspace?.planCode) ? <PureBillPage /> : <NewWalkInPage />}
            />
            {/* The assistant is OWNER/MANAGER only. This route has been reachable by URL for
                any role since it was added, so a staff member could open the copilot even
                though the button was hidden from them — and two of its money tools had no role
                check, which meant the whole team's pay was one typed URL away.

                The server refuses independently (main.py `_require_ai_role`); this just stops
                showing a screen that would only apologise. Staff are sent home rather than to
                an error, and their own pay lives on a real screen instead. */}
            <Route
              path="/ai"
              element={
                capabilitiesFor(workspace?.planCode, workspace?.role).canUseAI
                  ? <AIPage />
                  : <Navigate to="/" replace />
              }
            />
            <Route path="/attendance/*" element={<AttendancePage />} />
            {/* One member's access controls, on their own page rather than inside the staff
                profile panel. The panel is where you look at what somebody DID; this is where
                you change what they MAY DO, and the two were sharing a surface — "Deactivate"
                sat in the profile hero behind nothing but two window.confirm() boxes.

                OWNER only, and gated here as well as in the component because this route is
                reachable by typing the URL. `set_membership_access` refuses a non-owner
                independently via is_current_org_owner(), so this only avoids rendering a form
                the server would reject — the same division of labour as /ai above. */}
            <Route
              path="/staff/:membershipId/access"
              element={
                workspace?.role === 'OWNER'
                  ? <StaffAccessPage />
                  : <Navigate to="/" replace />
              }
            />
            <Route path="/test" element={<TestDemoPage />} />
            {/* The SHELL follows the role as well as the plan; the billing SCREEN above
                follows the plan only. That split is deliberate.

                A receptionist on a FULL branch has no use for the owner Dashboard — no
                revenue headline, no campaigns, no WhatsApp — and PureBillingShell is already
                exactly the right shape for a counter: billing-first, finance as the home
                screen, a thumb-sized bill button dead centre. So the shell switches on role.

                But `/walk-in` keeps switching on PLAN, because on Full the desk may still be
                allowed to attach a customer to the bill (customer_scope), and PureBillPage is
                the screen with no customer capture at all. Sending a Full-plan desk to the
                Counter till would quietly remove a capability its owner had granted it. */}
            <Route
              path="/*"
              element={
                usesCounterShell(workspace?.planCode, workspace?.role)
                  ? <PureBillingShell />
                  : <Dashboard />
              }
            />
            <Route path="/login" element={<Navigate to="/" replace />} />
            <Route path="/setup" element={<Navigate to="/" replace />} />
            <Route path="/select" element={<Navigate to="/" replace />} />
          </>
        )}
      </Routes>
      <PWAInstallPrompt />
    </>
  );
}
