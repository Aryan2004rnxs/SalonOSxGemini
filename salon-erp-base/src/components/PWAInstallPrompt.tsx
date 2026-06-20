import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X, Share, PlusSquare, Download } from 'lucide-react';
import './PWAInstallPrompt.css';

interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{
    outcome: 'accepted' | 'dismissed';
    platform: string;
  }>;
  prompt(): Promise<void>;
}

export default function PWAInstallPrompt() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [platform, setPlatform] = useState<'ios' | 'android' | null>(null);
  const [showPrompt, setShowPrompt] = useState(false);

  useEffect(() => {
    // 1. Check if the app is already running in standalone mode (already installed)
    const isStandalone = 
      window.matchMedia('(display-mode: standalone)').matches || 
      (window.navigator as any).standalone === true;

    if (isStandalone) {
      return;
    }

    // 2. Check if the prompt was dismissed recently (throttled for 7 days)
    const dismissedUntil = localStorage.getItem('pwa-prompt-dismissed-until');
    if (dismissedUntil && Date.now() < parseInt(dismissedUntil, 10)) {
      return;
    }

    // 3. Platform detection
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !(window as any).MSStream;

    if (isIOS) {
      setPlatform('ios');
      // Show prompt after a premium 3-second delay
      const timer = setTimeout(() => {
        setShowPrompt(true);
      }, 3000);
      return () => clearTimeout(timer);
    }

    // Android / Chrome desktop: Listen for native beforeinstallprompt
    const handleBeforeInstallPrompt = (e: Event) => {
      // Prevent Chrome 67 and earlier from automatically showing the prompt
      e.preventDefault();
      // Stash the event so it can be triggered later.
      setDeferredPrompt(e as BeforeInstallPromptEvent);
      setPlatform('android');

      // Show prompt after a premium 3-second delay
      const timer = setTimeout(() => {
        setShowPrompt(true);
      }, 3000);
      return () => clearTimeout(timer);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    };
  }, []);

  const handleInstallClick = async () => {
    if (!deferredPrompt) return;

    // Show the native browser install prompt
    await deferredPrompt.prompt();

    // Wait for the user to respond to the prompt
    const { outcome } = await deferredPrompt.userChoice;
    
    // Clear deferred prompt variable
    setDeferredPrompt(null);
    setShowPrompt(false);

    if (outcome === 'accepted') {
      console.log('User accepted the PWA install prompt');
    } else {
      console.log('User dismissed the PWA install prompt');
      // Silence prompt for 7 days if they reject/dismiss the native prompt
      const nextShowTime = Date.now() + 7 * 24 * 60 * 60 * 1000;
      localStorage.setItem('pwa-prompt-dismissed-until', nextShowTime.toString());
    }
  };

  const handleDismiss = () => {
    setShowPrompt(false);
    // Silence prompt for 7 days
    const nextShowTime = Date.now() + 7 * 24 * 60 * 60 * 1000;
    localStorage.setItem('pwa-prompt-dismissed-until', nextShowTime.toString());
  };

  if (!showPrompt || !platform) return null;

  return createPortal(
    <div className="pwa-prompt-overlay" onClick={(e) => { if (e.target === e.currentTarget) handleDismiss(); }}>
      <div className="pwa-prompt-card" onClick={(e) => e.stopPropagation()}>
        
        {/* Header */}
        <div className="pwa-prompt-header">
          <img src="/pwa-192x192.png" alt="SalonOS Icon" className="pwa-prompt-icon" />
          <div className="pwa-prompt-title-container">
            <span className="pwa-prompt-appname">SalonOS</span>
            <span className="pwa-prompt-tagline">Salon Management</span>
          </div>
          <button className="pwa-prompt-close-btn" onClick={handleDismiss} aria-label="Close prompt">
            <X size={18} />
          </button>
        </div>

        {/* Body Content */}
        <div className="pwa-prompt-body">
          {platform === 'android' ? (
            <p>Install SalonOS on your home screen for quick offline access, push notifications, and a full-screen experience.</p>
          ) : (
            <p>Install SalonOS on your iPhone/iPad for quick access, offline reliability, and a native app experience.</p>
          )}
        </div>

        {/* Platform Specific Action UI */}
        {platform === 'ios' ? (
          <div className="pwa-prompt-ios-instructions">
            <div className="pwa-prompt-ios-step">
              <div className="pwa-prompt-ios-icon-wrapper">
                <Share size={15} />
              </div>
              <span>1. Tap the <strong>Share</strong> button in Safari.</span>
            </div>
            <div className="pwa-prompt-ios-step">
              <div className="pwa-prompt-ios-icon-wrapper">
                <PlusSquare size={15} />
              </div>
              <span>2. Scroll down and select <strong>Add to Home Screen</strong>.</span>
            </div>
          </div>
        ) : null}

        {/* Buttons */}
        <div className="pwa-prompt-actions">
          {platform === 'android' ? (
            <>
              <button className="btn btn-secondary pwa-prompt-btn-later" onClick={handleDismiss}>
                Later
              </button>
              <button className="btn btn-primary pwa-prompt-btn-install" onClick={handleInstallClick}>
                <Download size={16} />
                Install
              </button>
            </>
          ) : (
            <button className="btn btn-primary pwa-prompt-btn-install" style={{ width: '100%' }} onClick={handleDismiss}>
              Got It
            </button>
          )}
        </div>

      </div>
    </div>,
    document.body
  );
}
