import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { Scissors } from 'lucide-react';
import { useAuth } from './contexts/AuthContext';
import LoginPage from './pages/auth/LoginPage';
import NamePage from './pages/auth/NamePage';
import OrgSetupPage from './pages/auth/OrgSetupPage';
import WorkspaceSelectorPage from './pages/auth/WorkspaceSelectorPage';
import Dashboard from './pages/Dashboard';
import NewWalkInPage from './pages/NewWalkInPage';
import AIPage from './pages/AIPage';
import PricingPage from './pages/public/PricingPage';
import TermsPage from './pages/public/TermsPage';
import PrivacyPage from './pages/public/PrivacyPage';
import RefundsPage from './pages/public/RefundsPage';
import ContactPage from './pages/public/ContactPage';
import PWAInstallPrompt from './components/PWAInstallPrompt';
import './App.css';

const PUBLIC_PATHS = ['/pricing', '/terms', '/privacy', '/refunds', '/contact'];

function LoadingScreen() {
  return (
    <div className="auth-loading">
      <div className="auth-loading-pulse">
        <Scissors size={24} />
      </div>
    </div>
  );
}

export default function App() {
  const { workspaceState, workspace } = useAuth();
  const location = useLocation();

  const isPublicPath = PUBLIC_PATHS.includes(location.pathname);

  // Show loading screen only if we don't have cached workspace data
  if (!isPublicPath && (workspaceState === 'loading' || workspaceState === 'resolving') && !workspace) {
    return <LoadingScreen />;
  }

  return (
    <>
      <Routes>
        {/* Public pages — accessible without authentication */}
        <Route path="/pricing" element={<PricingPage />} />
        <Route path="/terms" element={<TermsPage />} />
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/refunds" element={<RefundsPage />} />
        <Route path="/contact" element={<ContactPage />} />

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
