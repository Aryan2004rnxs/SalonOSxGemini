import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowLeft, Sparkles, Send, CheckCircle2, Loader2, ChevronDown, ChevronUp,
  Trash2, Gift, Clock, AlertTriangle, IndianRupee, RefreshCw, SendHorizontal, Edit3, ShieldAlert
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import { getWhatsAppPermissions } from '../services/whatsappService';
import './test-demo-page.css';

// 15 Execution Steps for the Agent Reasoning Stream
const THINKING_STEPS = [
  'Checking available AI agents...',
  'Invoking Opportunity & Growth Agent...',
  'Checking available analysis tools...',
  '5 analysis tools identified',
  'Executing Birthday & Milestone Finder tool...',
  'Checking upcoming local festivals & events...',
  'Executing Festival Campaign Synthesizer...',
  'Aggregating tool execution signals...',
  'Executing Overdue Customer Retention Finder...',
  'Executing Customer Scoring Engine...',
  'Customer shortlist generated (5 candidates)',
  'Generating personalized offer recommendations...',
  'Checking margin & offer constraint rules...',
  'Creating campaign draft package...',
  'Finalizing campaign recommendations...'
];

const CUSTOMER_POOL = [
  'Priya Sharma', 'Rahul Verma', 'Ananya Patel', 'Vikram Singh', 'Neha Kapoor',
  'Amit Roy', 'Divya Kumar', 'Rohan Gupta', 'Pooja Joshi', 'Siddharth Malhotra',
  'Kavya Nair', 'Deepak Verma', 'Sneha Reddy', 'Aditya Iyer', 'Meera Rajput',
  'Tarun Mehta', 'Ritu Saxena', 'Karan Khanna', 'Ishita Bannerjee', 'Manish Pandey'
];

interface Customer {
  id: string;
  name: string;
  phone: string;
  groupId: 'bday' | 'overdue' | 'inactive';
  lastVisitDays: number;
  reason: string;
  estimatedRevenue: number;
}

interface Group {
  id: 'bday' | 'overdue' | 'inactive';
  title: string;
  icon: any;
  color: string;
  defaultOffer: string;
}

const GROUPS: Group[] = [
  {
    id: 'bday',
    title: 'Upcoming Birthday Offers',
    icon: Gift,
    color: '#ec4899',
    defaultOffer: 'Birthday Offer: 10% OFF on all styling services'
  },
  {
    id: 'overdue',
    title: 'Overdue Visit Reminders',
    icon: Clock,
    color: '#f59e0b',
    defaultOffer: 'Hook Offer: Free complimentary Head Massage with any Haircut/Color'
  },
  {
    id: 'inactive',
    title: 'Inactive Clients (2+ Months Past Due)',
    icon: AlertTriangle,
    color: '#ef4444',
    defaultOffer: 'Winback Offer: 15% OFF on next service package'
  }
];

function getRandomName(usedNames: Set<string>): string {
  const available = CUSTOMER_POOL.filter(n => !usedNames.has(n));
  const chosen = available[Math.floor(Math.random() * available.length)];
  usedNames.add(chosen);
  return chosen;
}

function getRandomPhone(): string {
  const second = Math.floor(Math.random() * 90000) + 10000;
  const third = Math.floor(Math.random() * 90000) + 10000;
  return `9${second}${third}`;
}

function generateDemoCustomers(): Customer[] {
  const usedNames = new Set<string>();

  return [
    {
      id: `cust-bday-${Date.now()}-1`,
      name: getRandomName(usedNames),
      phone: getRandomPhone(),
      groupId: 'bday',
      lastVisitDays: 18,
      reason: 'Birthday is in 4 days (Aug 12). High probability of hair styling & pampering package.',
      estimatedRevenue: 1000
    },
    ...[1, 2, 3].map(i => ({
      id: `cust-overdue-${Date.now()}-${i}`,
      name: getRandomName(usedNames),
      phone: getRandomPhone(),
      groupId: 'overdue' as const,
      lastVisitDays: 32 + i * 3,
      reason: `Regular client (cycle ~21 days). Overdue by ${10 + i * 4} days. Free head massage serves as a high-margin hook.`,
      estimatedRevenue: 1000
    })),
    {
      id: `cust-inactive-${Date.now()}-1`,
      name: getRandomName(usedNames),
      phone: getRandomPhone(),
      groupId: 'inactive',
      lastVisitDays: 68,
      reason: 'Has not visited in 68 days (2+ months past normal cycle). 15% off targets high-risk churn score (88%).',
      estimatedRevenue: 1000
    }
  ];
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content?: string;
  thinkingStatus?: 'thinking' | 'done';
  currentStepIndex?: number;
  totalThinkingTimeSec?: number;
  customers?: Customer[];
  offers?: Record<string, string>;
}

export default function TestDemoPage() {
  const navigate = useNavigate();
  const { workspace } = useAuth();
  const { showToast } = useToast();
  const scrollRef = useRef<HTMLDivElement>(null);

  // Feature Flag State
  const [checkingPerms, setCheckingPerms] = useState(true);
  const [isTestAccountEnabled, setIsTestAccountEnabled] = useState(false);

  const [inputPrompt, setInputPrompt] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);

  // Accordion state per AI message (false by default so steps remain collapsed)
  const [expandedReasoning, setExpandedReasoning] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({
    bday: true,
    overdue: true,
    inactive: true
  });

  const [sentSuccessModal, setSentSuccessModal] = useState(false);
  const [lastSentCount, setLastSentCount] = useState(0);

  // Check feature flag in database
  useEffect(() => {
    async function checkFeatureFlag() {
      if (!workspace?.branchId) {
        setCheckingPerms(false);
        setIsTestAccountEnabled(false);
        return;
      }
      try {
        const perms = await getWhatsAppPermissions(workspace.branchId);
        setIsTestAccountEnabled(Boolean(perms?.is_test_account));
      } catch {
        setIsTestAccountEnabled(false);
      } finally {
        setCheckingPerms(false);
      }
    }
    checkFeatureFlag();
  }, [workspace?.branchId]);

  const activeAiMsg = messages.find(m => m.role === 'assistant' && m.thinkingStatus === 'thinking');

  // Auto scroll to bottom when messages update
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages, activeAiMsg?.currentStepIndex]);

  // Paced Thinking Loop Stepper Timer (1.3s per step so user can read smoothly)
  useEffect(() => {
    if (!activeAiMsg) return;

    const currentIdx = activeAiMsg.currentStepIndex ?? 0;
    if (currentIdx < THINKING_STEPS.length - 1) {
      const timer = setTimeout(() => {
        setMessages(prev =>
          prev.map(m =>
            m.id === activeAiMsg.id ? { ...m, currentStepIndex: currentIdx + 1 } : m
          )
        );
      }, 1300); // 1.3 seconds per step for comfortable reading pace
      return () => clearTimeout(timer);
    } else {
      const finishTimer = setTimeout(() => {
        setMessages(prev =>
          prev.map(m =>
            m.id === activeAiMsg.id
              ? { ...m, thinkingStatus: 'done', totalThinkingTimeSec: Number(((THINKING_STEPS.length * 1.3)).toFixed(1)) }
              : m
          )
        );
      }, 600);
      return () => clearTimeout(finishTimer);
    }
  }, [activeAiMsg]);

  const handleSendPrompt = (textToSend?: string) => {
    const text = (textToSend || inputPrompt).trim();
    if (!text || activeAiMsg) return;

    const userMsgId = `user-${Date.now()}`;
    const aiMsgId = `ai-${Date.now()}`;

    const newUserMsg: ChatMessage = {
      id: userMsgId,
      role: 'user',
      content: text
    };

    const newAiMsg: ChatMessage = {
      id: aiMsgId,
      role: 'assistant',
      thinkingStatus: 'thinking',
      currentStepIndex: 0,
      customers: generateDemoCustomers(),
      offers: {
        bday: GROUPS[0].defaultOffer,
        overdue: GROUPS[1].defaultOffer,
        inactive: GROUPS[2].defaultOffer
      }
    };

    setMessages(prev => [...prev, newUserMsg, newAiMsg]);
    // Steps collapsed by default as requested!
    setExpandedReasoning(prev => ({ ...prev, [aiMsgId]: false }));
    setInputPrompt('');
  };

  const handleOfferChange = (msgId: string, groupId: string, newOffer: string) => {
    setMessages(prev =>
      prev.map(m => {
        if (m.id !== msgId || !m.offers) return m;
        return {
          ...m,
          offers: { ...m.offers, [groupId]: newOffer }
        };
      })
    );
  };

  const handleRemoveCustomer = (msgId: string, custId: string) => {
    setMessages(prev =>
      prev.map(m => {
        if (m.id !== msgId || !m.customers) return m;
        return {
          ...m,
          customers: m.customers.filter(c => c.id !== custId)
        };
      })
    );
    showToast('Customer removed from campaign queue', 'info');
  };

  const handleSendMessages = (custCount: number) => {
    if (custCount === 0) {
      showToast('No customers in queue.', 'error');
      return;
    }
    setLastSentCount(custCount);
    setSentSuccessModal(true);
    showToast(`🚀 ${custCount} campaign messages queued for WhatsApp delivery!`, 'success');
  };

  const handleResetChat = () => {
    setMessages([]);
    setInputPrompt('');
  };

  // If loading permissions
  if (checkingPerms) {
    return (
      <div className="test-demo-page" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <Loader2 size={32} className="auth-spinner" style={{ color: '#a855f7' }} />
      </div>
    );
  }

  // Strict Feature Flag Guard: If feature flag is off in database, block access
  if (!isTestAccountEnabled) {
    return (
      <div className="test-demo-page">
        <nav className="test-demo-nav">
          <button className="test-demo-back-btn" onClick={() => navigate('/')} aria-label="Back to dashboard">
            <ArrowLeft size={18} />
          </button>
          <span style={{ fontWeight: 700, fontSize: '1rem' }}>Demo Feature Restricted</span>
        </nav>

        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '2rem', textAlign: 'center', gap: '1.25rem' }}>
          <div style={{ width: 64, height: 64, borderRadius: '50%', background: 'rgba(239, 68, 68, 0.12)', color: '#ef4444', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <ShieldAlert size={32} />
          </div>
          <h2 style={{ margin: 0, fontSize: '1.5rem', fontWeight: 800 }}>Demo Mode Not Enabled</h2>
          <p style={{ margin: 0, fontSize: '0.9375rem', color: 'var(--text-secondary)', maxWidth: '480px', lineHeight: 1.6 }}>
            This salon branch does not have the <code>is_test_account</code> feature flag enabled in database table <code>admin_whatsapp_permissions</code>.
          </p>
          <button className="btn btn-primary" onClick={() => navigate('/')} style={{ marginTop: '0.5rem', padding: '0.625rem 1.5rem', borderRadius: 'var(--radius-md)' }}>
            Return to Dashboard
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="test-demo-page">
      {/* Top Navbar */}
      <nav className="test-demo-nav">
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
          <button className="test-demo-back-btn" onClick={() => navigate('/')} aria-label="Back to dashboard">
            <ArrowLeft size={18} />
          </button>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <h1 style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>Gemini AI Copilot</h1>
              <span className="demo-beta-badge">DEMO MODE</span>
            </div>
            <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>
              Autonomous Salon Opportunity Agent
            </span>
          </div>
        </div>

        {messages.length > 0 && (
          <button
            className="btn btn-secondary btn-sm"
            onClick={handleResetChat}
            style={{ borderRadius: 'var(--radius-full)', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '0.35rem' }}
          >
            <RefreshCw size={14} /> New Chat
          </button>
        )}
      </nav>

      {/* Main Chat Scroll Container */}
      <div className="chat-viewport">
        <div className="chat-messages-scroll" ref={scrollRef}>
          {/* Welcome Screen when Chat is Empty */}
          {messages.length === 0 && (
            <div className="ai-welcome-container">
              <div className="ai-welcome-sparkle-icon">
                <Sparkles size={34} />
              </div>
              <h2 className="ai-welcome-title">What opportunity shall we uncover today?</h2>
              <p className="ai-welcome-subtitle">
                Ask Gemini to analyze your customer database, find upcoming birthdays, identify overdue clients, and draft instant WhatsApp campaign offers.
              </p>

              {/* Suggestion Cards */}
              <div className="suggestion-cards-grid">
                <div
                  className="suggestion-card"
                  onClick={() => handleSendPrompt('Find me new opportunities')}
                >
                  <div className="suggestion-card-icon" style={{ background: 'rgba(168, 85, 247, 0.12)', color: '#a855f7' }}>
                    <Sparkles size={20} />
                  </div>
                  <strong style={{ fontSize: '0.9375rem', color: 'var(--text-primary)' }}>Find new opportunities</strong>
                  <span style={{ fontSize: '0.78125rem', color: 'var(--text-secondary)' }}>Scan birthdays, overdue clients & churn risk</span>
                </div>

                <div
                  className="suggestion-card"
                  onClick={() => handleSendPrompt('Identify birthday offers for next week')}
                >
                  <div className="suggestion-card-icon" style={{ background: 'rgba(236, 72, 153, 0.12)', color: '#ec4899' }}>
                    <Gift size={20} />
                  </div>
                  <strong style={{ fontSize: '0.9375rem', color: 'var(--text-primary)' }}>Identify birthday offers</strong>
                  <span style={{ fontSize: '0.78125rem', color: 'var(--text-secondary)' }}>Draft special discounts for upcoming birthdays</span>
                </div>

                <div
                  className="suggestion-card"
                  onClick={() => handleSendPrompt('Winback overdue clients past 30 days')}
                >
                  <div className="suggestion-card-icon" style={{ background: 'rgba(245, 158, 11, 0.12)', color: '#f59e0b' }}>
                    <Clock size={20} />
                  </div>
                  <strong style={{ fontSize: '0.9375rem', color: 'var(--text-primary)' }}>Winback overdue clients</strong>
                  <span style={{ fontSize: '0.78125rem', color: 'var(--text-secondary)' }}>Send complimentary addon hooks to inactive clients</span>
                </div>
              </div>
            </div>
          )}

          {/* Active Chat Message Stream */}
          {messages.map(msg => {
            if (msg.role === 'user') {
              return (
                <div key={msg.id} className="chat-msg-row user-msg">
                  <div className="user-bubble">{msg.content}</div>
                </div>
              );
            }

            // AI Assistant Response Message
            const isThinking = msg.thinkingStatus === 'thinking';
            const stepIdx = msg.currentStepIndex ?? 0;
            const isReasoningExpanded = expandedReasoning[msg.id] ?? false;
            const customers = msg.customers || [];
            const offers = msg.offers || {};

            const totalRevenue = customers.reduce((sum, c) => sum + c.estimatedRevenue, 0);
            const activeStepText = THINKING_STEPS[stepIdx] || THINKING_STEPS[THINKING_STEPS.length - 1];

            return (
              <div key={msg.id} className="chat-msg-row ai-msg">
                <div className="ai-msg-container">
                  <div className="ai-avatar">
                    <Sparkles size={20} />
                  </div>

                  <div className="ai-content-body">
                    {/* Single-Line Animated Thinking Box with Downward Arrow */}
                    <div className="reasoning-single-line-box">
                      <div className="reasoning-single-line-head">
                        <div className="reasoning-text-active">
                          {isThinking ? (
                            <>
                              <Loader2 size={16} className="auth-spinner" style={{ color: '#a855f7', flexShrink: 0 }} />
                              <span>Thinking...</span>
                              <span className="reasoning-text-step" key={stepIdx}>
                                {activeStepText}
                              </span>
                            </>
                          ) : (
                            <>
                              <CheckCircle2 size={16} style={{ color: '#10b981', flexShrink: 0 }} />
                              <span>Thought for {msg.totalThinkingTimeSec || 19.5}s</span>
                            </>
                          )}
                        </div>

                        {/* Downward pointing arrow toggle button */}
                        <button
                          className="arrow-toggle-btn"
                          onClick={() => setExpandedReasoning(prev => ({ ...prev, [msg.id]: !isReasoningExpanded }))}
                          title={isReasoningExpanded ? 'Collapse thinking steps' : 'Expand full thinking steps'}
                          aria-label="Toggle thinking steps"
                        >
                          {isReasoningExpanded ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
                        </button>
                      </div>

                      {/* Expanded Full Step History Trace (Only visible when Arrow is clicked) */}
                      {isReasoningExpanded && (
                        <div className="reasoning-step-list">
                          {THINKING_STEPS.map((stepText, idx) => {
                            const isCurrent = isThinking && idx === stepIdx;
                            const isDone = idx < stepIdx || !isThinking;
                            let itemClass = 'reasoning-step-item pending';
                            if (isCurrent) itemClass = 'reasoning-step-item active';
                            else if (isDone) itemClass = 'reasoning-step-item completed';

                            return (
                              <div key={idx} className={itemClass}>
                                {isDone ? (
                                  <CheckCircle2 size={13} style={{ color: '#10b981', flexShrink: 0 }} />
                                ) : isCurrent ? (
                                  <Loader2 size={13} className="auth-spinner" style={{ color: '#a855f7', flexShrink: 0 }} />
                                ) : (
                                  <div style={{ width: 13, height: 13, borderRadius: '50%', border: '1px solid var(--border-color)', flexShrink: 0 }} />
                                )}
                                <span>{stepText}</span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {/* AI Output Card (shows when thinking finishes) */}
                    {!isThinking && (
                      <div className="ai-output-card animate-slide-up">
                        {/* Global Head Summary Banner */}
                        <div className="summary-banner">
                          <div>
                            <p className="summary-text">
                              Found <strong style={{ color: '#a855f7' }}>{customers.length} actionable customers</strong> total.
                            </p>
                          </div>
                          <div className="revenue-badge">
                            <IndianRupee size={15} />
                            <span>Possible Revenue: ₹{totalRevenue.toLocaleString('en-IN')}</span>
                          </div>
                        </div>

                        {/* Grouped Categories */}
                        {GROUPS.map(group => {
                          const groupCusts = customers.filter(c => c.groupId === group.id);
                          if (groupCusts.length === 0) return null;

                          const isGroupExpanded = expandedGroups[group.id] ?? true;
                          const IconComp = group.icon;

                          return (
                            <div key={group.id} className="cat-group-card">
                              <div
                                className="cat-group-header"
                                onClick={() => setExpandedGroups(prev => ({ ...prev, [group.id]: !isGroupExpanded }))}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                                  <div style={{ width: 32, height: 32, borderRadius: 8, background: `${group.color}15`, color: group.color, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                    <IconComp size={18} />
                                  </div>
                                  <div>
                                    <strong style={{ fontSize: '0.875rem', color: 'var(--text-primary)' }}>
                                      {group.title} ({groupCusts.length})
                                    </strong>
                                  </div>
                                </div>

                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.625rem' }}>
                                  <span style={{ fontSize: '0.75rem', fontWeight: 600, color: group.color }}>
                                    ₹{groupCusts.length * 1000} potential
                                  </span>
                                  {isGroupExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                                </div>
                              </div>

                              {isGroupExpanded && (
                                <div className="cat-group-body">
                                  {/* Editable Offer Title */}
                                  <div className="offer-input-container">
                                    <label style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                                      <Edit3 size={13} /> Edit Campaign Offer:
                                    </label>
                                    <input
                                      type="text"
                                      className="offer-input-field"
                                      value={offers[group.id] || group.defaultOffer}
                                      onChange={e => handleOfferChange(msg.id, group.id, e.target.value)}
                                    />
                                  </div>

                                  {/* Customer Items */}
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                                    {groupCusts.map(cust => (
                                      <div key={cust.id} className="cust-card">
                                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                          <div>
                                            <strong style={{ fontSize: '0.875rem', color: 'var(--text-primary)' }}>{cust.name}</strong>
                                            <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginLeft: '0.5rem' }}>
                                              +91 {cust.phone} • Last visit {cust.lastVisitDays} days ago
                                            </span>
                                          </div>

                                          <button
                                            className="btn-remove-cust"
                                            onClick={() => handleRemoveCustomer(msg.id, cust.id)}
                                          >
                                            <Trash2 size={13} /> Remove
                                          </button>
                                        </div>

                                        <div className="cust-reason-badge">
                                          <strong>AI Reasoning:</strong> {cust.reason}
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}

                        {/* Bottom Actions Footer */}
                        <div className="ai-actions-footer">
                          <button className="btn btn-secondary btn-sm" onClick={handleResetChat}>
                            Cancel
                          </button>
                          <button
                            className="btn btn-primary btn-sm"
                            onClick={() => handleSendMessages(customers.length)}
                            disabled={customers.length === 0}
                            style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}
                          >
                            <SendHorizontal size={15} /> Send Messages ({customers.length})
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Fixed Prominent Query Input Bar */}
        <div className="chat-bottom-bar">
          <div className="chat-input-box">
            <Sparkles size={20} style={{ color: '#a855f7', flexShrink: 0 }} />
            <input
              type="text"
              className="chat-input-field"
              placeholder="Ask Gemini to find opportunities or draft campaigns..."
              value={inputPrompt}
              onChange={e => setInputPrompt(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && inputPrompt.trim() && !activeAiMsg) {
                  handleSendPrompt();
                }
              }}
              disabled={Boolean(activeAiMsg)}
            />
            <button
              className="chat-send-btn"
              onClick={() => handleSendPrompt()}
              disabled={!inputPrompt.trim() || Boolean(activeAiMsg)}
              aria-label="Send message"
            >
              {activeAiMsg ? <Loader2 size={18} className="auth-spinner" /> : <Send size={18} />}
            </button>
          </div>
        </div>
      </div>

      {/* Confirmation Modal */}
      {sentSuccessModal && (
        <div style={{
          position: 'fixed', inset: 0, background: 'var(--overlay-bg, rgba(0,0,0,0.5))', backdropFilter: 'blur(6px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100, padding: '1rem'
        }}>
          <div style={{
            background: 'var(--bg-primary, #ffffff)', border: '1px solid var(--border-color, #e4e4e7)',
            borderRadius: 'var(--radius-lg, 16px)', padding: '1.75rem', maxWidth: '400px', width: '100%', textAlign: 'center',
            display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1rem', boxShadow: 'var(--shadow-lg)'
          }}>
            <div style={{ width: 48, height: 48, borderRadius: '50%', background: 'rgba(16, 185, 129, 0.15)', color: '#10b981', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <CheckCircle2 size={28} />
            </div>
            <h3 style={{ margin: 0, fontSize: '1.125rem', fontWeight: 700, color: 'var(--text-primary)' }}>
              Campaign Messages Queued!
            </h3>
            <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              Successfully queued <strong>{lastSentCount} campaign messages</strong> to Hivance WhatsApp gateway.
            </p>
            <button
              className="btn btn-primary"
              onClick={() => {
                setSentSuccessModal(false);
                handleResetChat();
              }}
              style={{ width: '100%', padding: '0.625rem', borderRadius: 'var(--radius-md)', marginTop: '0.5rem' }}
            >
              Done & Return to Chat
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
