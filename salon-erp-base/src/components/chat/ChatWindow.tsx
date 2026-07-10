import { useEffect, useRef } from 'react';
import type { FormEvent } from 'react';
import { Sparkles, Send } from 'lucide-react';
import clsx from 'clsx';
import MessageRenderer from './messages/MessageRenderer';
import type { ChatMessage } from './types';

interface ChatWindowProps {
  messages: ChatMessage[];
  isTyping: boolean;
  loading: boolean;
  input: string;
  onInputChange: (value: string) => void;
  onSend: (text: string) => void;
  suggestions: string[];
}

/** Active messaging window: scrollable message list + typing indicator + input. */
export default function ChatWindow({
  messages,
  isTyping,
  loading,
  input,
  onInputChange,
  onSend,
  suggestions,
}: ChatWindowProps) {
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isTyping]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSend(input);
  };

  const showEmpty = !loading && messages.length === 0;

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
              Ask about today&apos;s numbers, stylist performance, or staff commissions. I read live data
              scoped to your salon only.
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
                <MessageRenderer message={msg} onAction={onSend} />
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

      <form className="ai-input-form" onSubmit={submit}>
        <input
          type="text"
          className="ai-chat-input"
          value={input}
          onChange={e => onInputChange(e.target.value)}
          placeholder="Ask anything about your salon…"
          disabled={isTyping}
        />
        <button
          type="submit"
          className="btn btn-primary ai-chat-send-btn"
          disabled={!input.trim() || isTyping}
          aria-label="Send message"
        >
          <Send size={16} />
        </button>
      </form>
    </section>
  );
}
