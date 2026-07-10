import { MessageSquare, MessageSquarePlus, Trash2, X } from 'lucide-react';
import clsx from 'clsx';
import type { ChatThread } from './types';

interface ChatSidebarProps {
  threads: ChatThread[];
  activeThreadId: string | null;
  loading: boolean;
  /** Mobile drawer open state (ignored on desktop where the sidebar is static). */
  open: boolean;
  onClose: () => void;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
}

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const mins = Math.round((Date.now() - then) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

/** Persistent thread list. A slide-in drawer on mobile, a static column on desktop. */
export default function ChatSidebar({
  threads,
  activeThreadId,
  loading,
  open,
  onClose,
  onSelect,
  onNew,
  onDelete,
}: ChatSidebarProps) {
  return (
    <>
      <div
        className={clsx('chat-sidebar-overlay', open && 'is-open')}
        onClick={onClose}
        aria-hidden="true"
      />
      <aside className={clsx('chat-sidebar', open && 'is-open')} aria-label="Chat history">
        <div className="chat-sidebar-head">
          <span className="ai-section-title" style={{ margin: 0 }}>Chats</span>
          <button type="button" className="chat-sidebar-icon-btn chat-sidebar-close" onClick={onClose} aria-label="Close history">
            <X size={18} />
          </button>
        </div>

        <button type="button" className="btn btn-secondary chat-new-btn" onClick={onNew}>
          <MessageSquarePlus size={16} /> New chat
        </button>

        <div className="chat-thread-list">
          {loading ? (
            [0, 1, 2].map(i => (
              <div key={i} className="skeleton-pulse" style={{ height: 40, borderRadius: 8 }} />
            ))
          ) : threads.length === 0 ? (
            <p className="chat-empty-hint text-small">
              No conversations yet. Start a new chat to ask about revenue, staff, or commissions.
            </p>
          ) : (
            threads.map(thread => (
              <div
                key={thread.id}
                className={clsx('chat-thread-item', thread.id === activeThreadId && 'is-active')}
              >
                <button type="button" className="chat-thread-select" onClick={() => onSelect(thread.id)}>
                  <MessageSquare size={15} className="chat-thread-icon" />
                  <span className="chat-thread-body">
                    <span className="chat-thread-title">{thread.title}</span>
                    <span className="chat-thread-time">{relativeTime(thread.updatedAt)}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="chat-thread-delete"
                  onClick={() => onDelete(thread.id)}
                  aria-label={`Delete ${thread.title}`}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))
          )}
        </div>
      </aside>
    </>
  );
}
