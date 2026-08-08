import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { Hexagon } from 'lucide-react';
import { useAuth } from './contexts/AuthContext';
import LoginPage from './pages/auth/LoginPage';
import NamePage from './pages/auth/NamePage';
import OrgSetupPage from './pages/auth/OrgSetupPage';
import WorkspaceSelectorPage from './pages/auth/WorkspaceSelectorPage';
import Dashboard from './pages/Dashboard';
import NewWalkInPage from './pages/NewWalkInPage';
import AIPage from './pages/AIPage';
import TestDemoPage from './pages/TestDemoPage';
import ExternalRedirect from './pages/public/ExternalRedirect';
import PWAInstallPrompt from './components/PWAInstallPrompt';
import BookingPortalRedirect from './pages/public/BookingPortalRedirect';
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
            <Route path="/walk-in" element={<NewWalkInPage />} />
            <Route path="/ai" element={<AIPage />} />
            <Route path="/test" element={<TestDemoPage />} />
            <Route path="/*" element={<Dashboard />} />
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
