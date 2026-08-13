import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, PanelLeft, Sparkles } from 'lucide-react';
import ChatSidebar from '../components/chat/ChatSidebar';
import ChatWindow from '../components/chat/ChatWindow';
import { useChat } from '../components/chat/useChat';
import { useAttachments } from '../components/chat/useAttachments';
import { useToast } from '../contexts/ToastContext';
import VoiceBar from '../components/voice/VoiceBar';
import CardMessage from '../components/chat/messages/CardMessage';
import type { CardRow } from '../components/chat/types';
import './ai-page.css';
import '../components/chat/chat.css';

// The third suggestion used to be 'Commissions at ₹20 per haircut' — phrased for the old
// calculate_commissions tool (a flat team-wide monthly rate), which is off the chat router now
// (superseded by get_staff_salary's rules_override, which also handles a base and a percentage
// and shows the derivation). It also required the model to guess who "per haircut" was for.
// 'What do I owe the team this month?' is name-free, team-wide, and literally the master
// prompt's own example phrasing for get_staff_salary — guaranteed to exercise a real,
// already-supported path.
const SUGGESTIONS = [
  "Analyze today's performance",
  'What is my salary this month?',
  'What do I owe the team this month?',
];

/**
 * Voice is off unless the build says otherwise.
 *
 * The server refuses without AI_LIVE_ENABLED and returns a clear message, so the mic would
 * "work" and then apologise — but an affordance that always fails is worse than no affordance,
 * and Live audio bills per second, so both ends have to be switched on deliberately.
 */
const VOICE_ENABLED = (import.meta.env.VITE_AI_LIVE_ENABLED as string | undefined) === 'true';

/** A card built from a voice tool payload. Rendered from the payload, never from speech. */
interface VoiceCard {
  id: string;
  title: string;
  rows: CardRow[];
  footer?: string;
}

export default function AIPage() {
  const navigate = useNavigate();
  const {
    threads,
    activeThreadId,
    messages,
    isTyping,
    threadsLoading,
    messagesLoading,
    send,
    selectThread,
    startNewThread,
    removeThread,
  } = useChat();

  const { showToast } = useToast();
  const attachments = useAttachments((msg) => showToast(msg, 'error'));

  const [input, setInput] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [voiceCards, setVoiceCards] = useState<VoiceCard[]>([]);

  /**
   * A voice tool returned. Render its `ui_card` verbatim.
   *
   * This is the authoritative copy of the numbers: it comes from the tool payload, not from
   * anything the model said, which is what keeps invariant I1 intact once audio is involved.
   * Tools that carry no card (a refusal, a "no rule set") are skipped — the spoken reply
   * already relays those, and an empty card would just add noise.
   */
  const handleVoiceToolResult = (_name: string, result: Record<string, unknown>) => {
    const card = result?.ui_card as { title?: string; rows?: CardRow[]; footer?: string } | undefined;
    if (!card?.rows?.length) return;
    setVoiceCards(prev => [
      ...prev,
      {
        id: crypto.randomUUID(),
        title: card.title ?? 'Result',
        rows: card.rows ?? [],
        footer: card.footer,
      },
    ]);
  };

  const handleSend = (text: string) => {
    const trimmed = text.trim();
    const ready = attachments.readyMedia();
    // Nothing to send, or images still uploading — ignore.
    if ((!trimmed && ready.length === 0) || attachments.hasPending) return;
    setInput('');
    attachments.clear();
    void send(trimmed, ready);
  };

  const handleSelect = (id: string) => {
    void selectThread(id);
    setSidebarOpen(false);
  };

  const handleNew = () => {
    startNewThread();
    setSidebarOpen(false);
  };

  return (
    <div className="app-container">
      <header className="header ai-header">
        <button className="theme-toggle" onClick={() => navigate('/')} aria-label="Back to dashboard">
          <ArrowLeft size={18} />
        </button>
        <div className="header-title ai-header-title">
          <Sparkles className="ai-sparkle-gold animate-pulse" size={18} />
          <h1 className="h3" style={{ margin: 0, fontWeight: 700 }}>AI Copilot</h1>
          <span className="ai-badge-beta">BETA</span>
        </div>
        <button
          className="theme-toggle chat-history-toggle"
          onClick={() => setSidebarOpen(true)}
          aria-label="Chat history"
        >
          <PanelLeft size={18} />
        </button>
      </header>

      <div className="chat-layout">
        <ChatSidebar
          threads={threads}
          activeThreadId={activeThreadId}
          loading={threadsLoading}
          open={sidebarOpen}
          onClose={() => setSidebarOpen(false)}
          onSelect={handleSelect}
          onNew={handleNew}
          onDelete={(id) => void removeThread(id)}
        />
        <div className="ai-main-column">
          <ChatWindow
            messages={messages}
            isTyping={isTyping}
            loading={messagesLoading}
            input={input}
            onInputChange={setInput}
            onSend={handleSend}
            suggestions={SUGGESTIONS}
            attachments={attachments}
          />

          {VOICE_ENABLED && (
            <>
              {/* On screen while it is being spoken — the two happen together, and where they
                  disagree this is the one to believe. */}
              {voiceCards.length > 0 && (
                <div className="ai-voice-cards">
                  {voiceCards.map(card => (
                    <div key={card.id}>
                      <CardMessage title={card.title} rows={card.rows} />
                      {card.footer && <div className="ai-voice-card-footer">{card.footer}</div>}
                    </div>
                  ))}
                </div>
              )}
              <VoiceBar onToolResult={handleVoiceToolResult} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
