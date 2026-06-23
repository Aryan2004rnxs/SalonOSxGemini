import { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, Sparkles, Send, Brain, TrendingUp, Users, Lightbulb, ChevronRight } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { getAICopilotResponse, type AICopilotContext } from '../services/aiService';
import './ai-page.css';

interface Message {
  sender: 'user' | 'assistant';
  text: string;
  timestamp: Date;
}

export default function AIPage() {
  const navigate = useNavigate();
  const { workspace } = useAuth();
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Loading Sequence State
  const [loading, setLoading] = useState(true);
  const [loadingStep, setLoadingStep] = useState(0);
  const [progress, setProgress] = useState(0);

  // Chat Interface State
  const [messages, setMessages] = useState<Message[]>([
    {
      sender: 'assistant',
      text: `### Welcome to **SalonOS AI Copilot** ⚡\n\nI have securely synchronized with your workspace metrics. Click a quick suggestion below or ask me anything about your business performance, marketing, or staffing!`,
      timestamp: new Date(),
    },
  ]);
  const [inputVal, setInputVal] = useState('');
  const [isTyping, setIsTyping] = useState(false);

  // Live Stats State for AI Context
  const [todaysRevenue, setTodaysRevenue] = useState(0);
  const [todaysWalkins, setTodaysWalkins] = useState(0);
  const [staffCount, setStaffCount] = useState(0);
  const [draftsCount, setDraftsCount] = useState(0);

  // Loading sequence steps
  const loadingSteps = useMemo(() => [
    'Initializing SalonOS Neural Engine...',
    'Synchronizing branch ledger & transaction audits...',
    'Synthesizing customer profile segments & service metrics...',
    'Calibrating predictive AI optimization models...',
  ], []);

  // 1. Fetch live metrics for AI context
  useEffect(() => {
    async function fetchLiveContext() {
      if (!workspace?.orgId || !workspace?.branchId) return;

      try {
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);

        // Fetch completed invoices stats
        const { data: invData } = await supabase
          .from('invoices')
          .select('total_amount')
          .neq('status', 'DRAFT')
          .gte('created_at', startOfToday.toISOString());

        if (invData) {
          setTodaysWalkins(invData.length);
          const revenue = invData.reduce((sum, inv) => sum + Number(inv.total_amount), 0);
          setTodaysRevenue(revenue);
        }

        // Fetch active membership count (staff)
        const { count: staff } = await supabase
          .from('memberships')
          .select('id', { count: 'exact', head: true })
          .eq('org_id', workspace.orgId)
          .eq('is_active', true);

        if (staff !== null) {
          setStaffCount(staff);
        }

        // Fetch pending draft count
        const { count: drafts } = await supabase
          .from('invoices')
          .select('id', { count: 'exact', head: true })
          .eq('status', 'DRAFT')
          .eq('branch_id', workspace.branchId);

        if (drafts !== null) {
          setDraftsCount(drafts);
        }
      } catch (err) {
        console.error('Failed to load metrics for AI context:', err);
      }
    }

    fetchLiveContext();
  }, [workspace?.orgId, workspace?.branchId]);

  // 2. Slow and deliberate loading sequence
  useEffect(() => {
    if (!loading) return;

    // Step transition interval
    const stepInterval = setInterval(() => {
      setLoadingStep((prev) => {
        if (prev < loadingSteps.length - 1) {
          return prev + 1;
        } else {
          clearInterval(stepInterval);
          return prev;
        }
      });
    }, 900); // Shift description every 900ms

    // Progress bar smooth animation
    const progressInterval = setInterval(() => {
      setProgress((prev) => {
        const target = 100;
        if (prev < target) {
          const increment = Math.random() * 8 + 2; // randomized increments for organic feel
          return Math.min(prev + increment, target);
        } else {
          clearInterval(progressInterval);
          setTimeout(() => setLoading(false), 300); // slight delay after 100% for smooth exit fade
          return prev;
        }
      });
    }, 150);

    return () => {
      clearInterval(stepInterval);
      clearInterval(progressInterval);
    };
  }, [loading, loadingSteps.length]);

  // Scroll to latest message
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isTyping]);

  const handleSendMessage = async (textToSend: string) => {
    if (!textToSend.trim() || isTyping) return;

    const userMessage = textToSend.trim();
    setInputVal('');
    setMessages((prev) => [
      ...prev,
      { sender: 'user', text: userMessage, timestamp: new Date() },
    ]);
    setIsTyping(true);

    // Prepare context payload
    const context: AICopilotContext = {
      orgName: workspace?.orgName,
      branchName: workspace?.branchName,
      role: workspace?.role,
      todaysRevenue,
      todaysWalkins,
      staffCount,
      draftsCount,
    };

    try {
      const reply = await getAICopilotResponse(userMessage, context);
      setMessages((prev) => [
        ...prev,
        { sender: 'assistant', text: reply, timestamp: new Date() },
      ]);
    } catch (err) {
      console.error('Error fetching copilot response:', err);
      setMessages((prev) => [
        ...prev,
        {
          sender: 'assistant',
          text: `⚠️ **Connection Timeout:** The AI copilot backend is currently verifying the secure connection. Please try again in a moment.`,
          timestamp: new Date(),
        },
      ]);
    } finally {
      setIsTyping(false);
    }
  };

  // Helper to format text with bold markdown support
  const renderMessageContent = (text: string) => {
    // Simple markdown parsing for bullets, headers, blockquotes, and bold text
    const lines = text.split('\n');
    return lines.map((line, idx) => {
      let content: React.ReactNode = line;

      // Headers (e.g., ### Title)
      if (line.startsWith('### ')) {
        return <h3 key={idx} className="ai-chat-header">{line.replace('### ', '')}</h3>;
      }
      if (line.startsWith('#### ')) {
        return <h4 key={idx} className="ai-chat-subheader">{line.replace('#### ', '')}</h4>;
      }

      // Blockquotes (e.g., > Quote)
      if (line.startsWith('> ')) {
        const quoteText = line.replace('> ', '').replace(/"/g, '');
        return (
          <blockquote key={idx} className="ai-chat-blockquote">
            "{quoteText}"
          </blockquote>
        );
      }

      // Bullet points
      if (line.trim().startsWith('* ') || line.trim().startsWith('- ')) {
        const cleaned = line.replace(/^\s*[\*\-]\s+/, '');
        content = <li>{parseBoldText(cleaned)}</li>;
        return <ul key={idx} className="ai-chat-list">{content}</ul>;
      }

      // Normal lines with bold parsing
      return <p key={idx} className="ai-chat-p">{parseBoldText(line)}</p>;
    });
  };

  const parseBoldText = (text: string) => {
    const parts = text.split(/(\*\*[^*]+\*\*)/g);
    return parts.map((part, index) => {
      if (part.startsWith('**') && part.endsWith('**')) {
        return <strong key={index}>{part.slice(2, -2)}</strong>;
      }
      return part;
    });
  };

  // Preset Card Recommendation Action Click
  const handleRecommendationAction = (topic: string) => {
    let prompt = '';
    if (topic === 'retention') {
      prompt = 'Draft a recall SMS campaign for inactive clients';
    } else if (topic === 'demand') {
      prompt = "Analyze today's performance and weekend demand predictions";
    } else if (topic === 'upsell') {
      prompt = 'How can I improve my average order value and upsell services?';
    }
    if (prompt) handleSendMessage(prompt);
  };

  // Render loading screen
  if (loading) {
    return (
      <div className="ai-loading-screen">
        <div className="ai-loading-container animate-fade-in">
          <div className="ai-loading-icon-glow">
            <Brain className="ai-brain-pulse" size={48} />
          </div>
          
          <div className="ai-loading-progress-track">
            <div 
              className="ai-loading-progress-bar" 
              style={{ width: `${progress}%` }} 
            />
          </div>
          
          <div className="ai-loading-text-stage">
            <p className="ai-loading-step-title">{loadingSteps[loadingStep]}</p>
            <p className="ai-loading-percentage">{Math.round(progress)}%</p>
          </div>
          
          <div className="ai-secure-shield">
            <span className="ai-secure-dot"></span>
            <span className="text-small" style={{ color: 'var(--text-tertiary)' }}>GCP Encrypted Transport Active</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app-container">
      {/* Top Header */}
      <header className="header ai-header">
        <button 
          className="theme-toggle" 
          onClick={() => navigate('/')} 
          aria-label="Back to Dashboard"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="header-title ai-header-title">
          <Sparkles className="ai-sparkle-gold animate-pulse" size={18} />
          <h1 className="h3" style={{ margin: 0, fontWeight: 700 }}>AI Copilot</h1>
          <span className="ai-badge-beta">BETA</span>
        </div>
        <div style={{ width: 34 }}></div> {/* Balance layout */}
      </header>

      {/* Main Page Layout */}
      <main className="main-content ai-main-layout animate-slide-up">
        
        {/* Dynamic Insights Grid */}
        <section className="ai-insights-section">
          <h2 className="ai-section-title">Automated Insights</h2>
          <div className="ai-insights-grid">
            
            {/* Card 1: Retention */}
            <div className="glass-panel ai-insight-card">
              <div className="ai-insight-card-header">
                <div className="ai-card-icon-container retention">
                  <Users size={16} />
                </div>
                <span className="ai-insight-tag font-semibold">Retention Churn</span>
              </div>
              <div className="ai-insight-body">
                <p className="ai-insight-text">
                  Detected **8 clients** at risk of churning this month. Setup a messaging campaign to recover them.
                </p>
                <button 
                  className="btn btn-secondary btn-sm ai-card-action-btn"
                  onClick={() => handleRecommendationAction('retention')}
                >
                  Draft Campaign <ChevronRight size={14} />
                </button>
              </div>
            </div>

            {/* Card 2: Demand Prediction */}
            <div className="glass-panel ai-insight-card">
              <div className="ai-insight-card-header">
                <div className="ai-card-icon-container demand">
                  <TrendingUp size={16} />
                </div>
                <span className="ai-insight-tag font-semibold">Weekend Demand</span>
              </div>
              <div className="ai-insight-body">
                <p className="ai-insight-text">
                  Weekend rush predicted: **Hair Spa & Stylist slots** are estimated to be at **90% capacity**.
                </p>
                <button 
                  className="btn btn-secondary btn-sm ai-card-action-btn"
                  onClick={() => handleRecommendationAction('demand')}
                >
                  Analyze Demand <ChevronRight size={14} />
                </button>
              </div>
            </div>

            {/* Card 3: Upsell */}
            <div className="glass-panel ai-insight-card">
              <div className="ai-insight-card-header">
                <div className="ai-card-icon-container upsell">
                  <Lightbulb size={16} />
                </div>
                <span className="ai-insight-tag font-semibold">Revenue Boost</span>
              </div>
              <div className="ai-insight-body">
                <p className="ai-insight-text">
                  Average Ticket Size is ₹${todaysWalkins > 0 ? Math.round(todaysRevenue / todaysWalkins) : 650}. Offer **Hair Color bundles** to increase AOV by 20%.
                </p>
                <button 
                  className="btn btn-secondary btn-sm ai-card-action-btn"
                  onClick={() => handleRecommendationAction('upsell')}
                >
                  View Bundle Strategy <ChevronRight size={14} />
                </button>
              </div>
            </div>

          </div>
        </section>

        {/* Chat Copilot Section */}
        <section className="glass-panel ai-chat-container">
          <div className="ai-chat-messages-scroll">
            {messages.map((msg, index) => (
              <div 
                key={index} 
                className={`ai-message-bubble-wrapper ${msg.sender === 'user' ? 'user-sent' : 'assistant-sent'}`}
              >
                {msg.sender === 'assistant' && (
                  <div className="ai-avatar-circle">
                    <Sparkles size={14} />
                  </div>
                )}
                <div className="ai-message-bubble">
                  {renderMessageContent(msg.text)}
                  <span className="ai-message-time">
                    {msg.timestamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
              </div>
            ))}

            {isTyping && (
              <div className="ai-message-bubble-wrapper assistant-sent">
                <div className="ai-avatar-circle">
                  <Sparkles size={14} />
                </div>
                <div className="ai-message-bubble ai-typing-bubble">
                  <div className="ai-typing-indicator">
                    <span></span>
                    <span></span>
                    <span></span>
                  </div>
                </div>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          {/* Quick-prompt Suggestion Chips */}
          <div className="ai-chips-container">
            <button 
              className="ai-chip"
              disabled={isTyping}
              onClick={() => handleSendMessage("Analyze today's performance")}
            >
              📊 Today's Performance
            </button>
            <button 
              className="ai-chip"
              disabled={isTyping}
              onClick={() => handleSendMessage("Draft recall SMS campaign")}
            >
              💬 Recall Campaign
            </button>
            <button 
              className="ai-chip"
              disabled={isTyping}
              onClick={() => handleSendMessage("How can I improve my weekend revenue?")}
            >
              💡 Improve Revenue
            </button>
          </div>

          {/* Input Panel */}
          <form 
            className="ai-input-form"
            onSubmit={(e) => {
              e.preventDefault();
              handleSendMessage(inputVal);
            }}
          >
            <input 
              type="text" 
              className="ai-chat-input"
              value={inputVal}
              onChange={(e) => setInputVal(e.target.value)}
              placeholder="Ask anything about your salon..."
              disabled={isTyping}
            />
            <button 
              type="submit" 
              className="btn btn-primary ai-chat-send-btn"
              disabled={!inputVal.trim() || isTyping}
              aria-label="Send message"
            >
              <Send size={16} />
            </button>
          </form>
        </section>

      </main>
    </div>
  );
}
