import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, PanelLeft, Sparkles } from 'lucide-react';
import ChatSidebar from '../components/chat/ChatSidebar';
import ChatWindow from '../components/chat/ChatWindow';
import { useChat } from '../components/chat/useChat';
import { useAttachments } from '../components/chat/useAttachments';
import { useToast } from '../contexts/ToastContext';
import './ai-page.css';
import '../components/chat/chat.css';

const SUGGESTIONS = [
  "Analyze today's performance",
  'Show stylist revenue this month',
  'Commissions at ₹20 per haircut',
];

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
      </div>
    </div>
  );
}
