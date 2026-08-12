import { useEffect, useRef } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import { Sparkles, Send, ImagePlus, X, LoaderCircle, AlertTriangle } from 'lucide-react';
import clsx from 'clsx';
import MessageRenderer from './messages/MessageRenderer';
import MessagePartBoundary from './messages/MessagePartBoundary';
import { ACCEPTED_IMAGE_TYPES } from '../../services/mediaService';
import type { UseAttachments } from './useAttachments';
import type { ChatMessage } from './types';

interface ChatWindowProps {
  messages: ChatMessage[];
  isTyping: boolean;
  loading: boolean;
  input: string;
  onInputChange: (value: string) => void;
  onSend: (text: string) => void;
  suggestions: string[];
  attachments: UseAttachments;
}

/** Active messaging window: scrollable message list + typing indicator + composer (text + images). */
export default function ChatWindow({
  messages,
  isTyping,
  loading,
  input,
  onInputChange,
  onSend,
  suggestions,
  attachments,
}: ChatWindowProps) {
  const endRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isTyping, attachments.staged.length]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSend(input);
  };

  const onPickFiles = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) attachments.add(e.target.files);
    // Reset so re-picking the same file fires onChange again.
    e.target.value = '';
  };

  const showEmpty = !loading && messages.length === 0;
  const hasStaged = attachments.staged.length > 0;
  // Something to send (text or a ready image) and nothing still uploading.
  // hasReady is derived from state (re-renders correctly); readyMedia() is a ref read.
  const canSend = (input.trim().length > 0 || attachments.hasReady)
    && !isTyping && !attachments.hasPending;

  return (
    <section className="chat-window">
      <div className="chat-window-scroll">
        {loading ? (
          <div className="chat-window-loading">
            <div className="skeleton-pulse skeleton-text medium" />
            <div className="skeleton-pulse skeleton-text long" />
            <div className="skeleton-pulse skeleton-text short" />
          </div>
        ) : showEmpty ? (
          <div className="chat-empty-state animate-fade-in">
            <div className="ai-avatar-circle chat-empty-avatar"><Sparkles size={20} /></div>
            <h3 className="h3">How can I help with your salon?</h3>
            <p className="text-small">
              Ask about today&apos;s numbers, stylist performance, or staff commissions. Attach a photo to
              create marketing posters. I read live data scoped to your salon only.
            </p>
          </div>
        ) : (
          messages.map(msg => (
            <div
              key={msg.id}
              className={clsx('ai-message-bubble-wrapper', msg.role === 'user' ? 'user-sent' : 'assistant-sent')}
            >
              {msg.role === 'assistant' && (
                <div className="ai-avatar-circle"><Sparkles size={14} /></div>
              )}
              <div className={clsx('ai-message-bubble', msg.error && 'is-error')}>
                <MessagePartBoundary key={`${msg.id}-body`}>
                  <MessageRenderer message={msg} onAction={onSend} />
                </MessagePartBoundary>
                <span className="ai-message-time">
                  {new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
              </div>
            </div>
          ))
        )}

        {isTyping && (
          <div className="ai-message-bubble-wrapper assistant-sent">
            <div className="ai-avatar-circle"><Sparkles size={14} /></div>
            <div className="ai-message-bubble ai-typing-bubble">
              <div className="ai-typing-indicator"><span /><span /><span /></div>
            </div>
          </div>
        )}
        <div ref={endRef} />
      </div>

      {showEmpty && suggestions.length > 0 && (
        <div className="ai-chips-container">
          {suggestions.map((s, i) => (
            <button key={i} type="button" className="ai-chip" disabled={isTyping} onClick={() => onSend(s)}>
              {s}
            </button>
          ))}
        </div>
      )}

      {hasStaged && (
        <div className="ai-attachment-strip">
          {attachments.staged.map(a => (
            <div key={a.localId} className={clsx('ai-attachment-thumb', a.status === 'error' && 'is-error')}>
              <img src={a.previewUrl} alt={a.fileName} />
              {a.status === 'uploading' && (
                <div className="ai-attachment-overlay"><LoaderCircle size={18} className="ai-spin" /></div>
              )}
              {a.status === 'error' && (
                <div className="ai-attachment-overlay ai-attachment-overlay-error" title={a.errorMessage}>
                  <AlertTriangle size={18} />
                </div>
              )}
              <button
                type="button"
                className="ai-attachment-remove"
                onClick={() => attachments.remove(a.localId)}
                aria-label={`Remove ${a.fileName}`}
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      <form className="ai-input-form" onSubmit={submit}>
        <input
          ref={fileInputRef}
          type="file"
          accept={ACCEPTED_IMAGE_TYPES.join(',')}
          multiple
          hidden
          onChange={onPickFiles}
        />
        <button
          type="button"
          className="ai-attach-btn"
          onClick={() => fileInputRef.current?.click()}
          disabled={isTyping || !attachments.canAttachMore}
          aria-label="Attach image"
          title={attachments.canAttachMore ? 'Attach image' : 'Attachment limit reached'}
        >
          <ImagePlus size={18} />
        </button>
        <input
          type="text"
          className="ai-chat-input"
          value={input}
          onChange={e => onInputChange(e.target.value)}
          placeholder={hasStaged ? 'Describe what to do with your image…' : 'Ask anything about your salon…'}
          disabled={isTyping}
        />
        <button
          type="submit"
          className="btn btn-primary ai-chat-send-btn"
          disabled={!canSend}
          aria-label="Send message"
        >
          <Send size={16} />
        </button>
      </form>
    </section>
  );
}
