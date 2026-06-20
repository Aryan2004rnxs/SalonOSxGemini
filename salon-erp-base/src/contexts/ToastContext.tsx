import { createContext, useCallback, useContext, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle, XCircle, AlertCircle, X } from 'lucide-react';

type ToastType = 'success' | 'error' | 'info';

interface Toast {
  id: number;
  message: string;
  type: ToastType;
}

interface ToastContextType {
  showToast: (message: string, type?: ToastType) => void;
}

const ToastContext = createContext<ToastContextType | undefined>(undefined);

let counter = 0;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const showToast = useCallback((message: string, type: ToastType = 'success') => {
    const id = ++counter;
    setToasts(prev => [...prev, { id, message, type }]);
    setTimeout(() => setToasts(prev => prev.filter(t => t.id !== id)), 3500);
  }, []);

  const dismiss = (id: number) => setToasts(prev => prev.filter(t => t.id !== id));

  const icons: Record<ToastType, ReactNode> = {
    success: <CheckCircle size={17} />,
    error: <XCircle size={17} />,
    info: <AlertCircle size={17} />,
  };

  const colors: Record<ToastType, string> = {
    success: '#16a34a',
    error: '#ef4444',
    info: 'var(--accent-primary)',
  };

  return (
    <ToastContext.Provider value={{ showToast }}>
      {children}
      {createPortal(
        <div style={{
          position: 'fixed', bottom: '5.5rem', left: '50%', transform: 'translateX(-50%)',
          display: 'flex', flexDirection: 'column', gap: '0.5rem',
          zIndex: 99999, pointerEvents: 'none', alignItems: 'center', width: '100%', maxWidth: '400px', padding: '0 1rem',
        }}>
          {toasts.map(t => (
            <div
              key={t.id}
              style={{
                display: 'flex', alignItems: 'center', gap: '0.625rem',
                padding: '0.75rem 1rem', borderRadius: '0.875rem',
                background: 'var(--bg-primary)', border: '1px solid var(--border-color)',
                boxShadow: '0 8px 32px rgba(0,0,0,0.16)', pointerEvents: 'auto',
                animation: 'slideUpSheet 0.3s cubic-bezier(0.16, 1, 0.3, 1) forwards',
                fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-primary)',
                minWidth: '240px', maxWidth: '100%',
              }}
            >
              <span style={{ color: colors[t.type], flexShrink: 0 }}>{icons[t.type]}</span>
              <span style={{ flex: 1 }}>{t.message}</span>
              <button
                onClick={() => dismiss(t.id)}
                style={{ background: 'none', border: 'none', color: 'var(--text-tertiary)', cursor: 'pointer', padding: '0.125rem', display: 'flex', alignItems: 'center' }}
              >
                <X size={14} />
              </button>
            </div>
          ))}
        </div>,
        document.body,
      )}
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used within ToastProvider');
  return ctx;
}
