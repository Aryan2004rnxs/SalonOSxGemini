import { useState, useEffect, useMemo, useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Hexagon, Scissors, Users, IndianRupee, ChevronRight, Settings, Plus, Building2, User, BarChart2, Bell, Sparkles, Calendar, Clock } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import StaffPage from './StaffPage';
import FinancePage from './FinancePage';
import SettingsPage from './SettingsPage';
import CustomersPage from './CustomersPage';
import WhatsAppInboxPage from './WhatsAppInboxPage';
import AppointmentsPage from './AppointmentsPage';


import NotificationCentre from '../components/NotificationCentre';
import ArrivalPrompt from '../components/ArrivalPrompt';
import BookingDetailSheet from '../components/BookingDetailSheet';
import { fetchAppointmentById, type QueuedAppointment } from '../services/bookingService';
import { getWhatsAppPermissions } from '../services/whatsappService';
import { subscribeToNotifications } from '../services/invoiceEditService';
import { useArrivalPrompts } from '../hooks/useArrivalPrompts';
import { nowTimeString, todayString } from '../lib/dates';
import './dashboard.css';

interface RecentTransaction {
  id: string;
  total_amount: number | string;
  created_at: string;
  customers: {
    full_name: string | null;
  } | null;
  invoice_line_items: {
    item_name: string;
  }[] | null;
}

interface DraftInvoice {
  id: string;
  created_at: string;
  total_amount: number | string;
  customers: {
    id: string;
    full_name: string | null;
    phone_number: string;
  } | null;
}

function getDynamicGreeting() {
  const hour = new Date().getHours();
  const day = new Date().getDay();
  
  const timeGreetings = 
    hour < 12 ? ["Rise and shine!", "Morning hustle starts now.", "Let's make this morning beautiful."] :
    hour < 17 ? ["Afternoon rush!", "Keep the momentum going.", "Styling through the afternoon."] :
    ["Evening wrap up.", "Great work today.", "Finishing strong."];

  const weekendGreetings = ["Weekend vibes! Let's crush it.", "Busy weekend ahead, let's go!"];
  const greetings = (day === 0 || day === 6) ? [...timeGreetings, ...weekendGreetings] : timeGreetings;

  return greetings[Math.floor(Math.random() * greetings.length)];
}

export default function Dashboard() {
  const navigate = useNavigate();
  const location = useLocation();
  /**
   * The tabs are component state, not URL segments, so leaving Dashboard for a real route and
   * coming back would always land on Home. A screen that navigates here can name the tab it
   * wants restored — `navigate('/', { state: { tab: 'staff' } })` — which is what the Back
   * button on the staff access page uses. Read once, as the initial value: this must not fight
   * the user for control of the tab on every render.
   */
  const [activeTab, setActiveTab] = useState<string>(
    () => (location.state as { tab?: string } | null)?.tab ?? 'home',
  );
  const [todaysRevenue, setTodaysRevenue] = useState(0);
  const [todaysWalkins, setTodaysWalkins] = useState(0);
  const [recentTx, setRecentTx] = useState<RecentTransaction[]>([]);
  const [loadingStats, setLoadingStats] = useState(true);
  const [drafts, setDrafts] = useState<DraftInvoice[]>([]);
  const [loadingDrafts, setLoadingDrafts] = useState(true);
  const [showNamePrompt, setShowNamePrompt] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [nameSaving, setNameSaving] = useState(false);
  const { user, workspace } = useAuth();
  const { showToast } = useToast();

  const isOwnerOrManager = workspace?.role === 'OWNER' || workspace?.role === 'MANAGER';

  /**
   * A front desk should never reach this screen — App.tsx routes RECEPTIONIST to
   * PureBillingShell on both plans. This guard exists anyway, because of what the stat below
   * actually is.
   *
   * "Today's Revenue" is an UNFILTERED `sum(total_amount)` over invoices, scoped entirely by
   * Invoices_Select. For a stylist that policy narrows to `created_by_user_id = auth.uid()`,
   * so "My Revenue" is honest. A desk raises EVERY bill in the shop, so the identical query
   * silently becomes the shop's whole day — under a label that says "My". Migration 043's
   * horizon keeps it to today but does nothing about the total, because a day total IS the
   * thing finance_scope withholds.
   *
   * So: one route change away from a shared counter screen showing the takings, with no error
   * and nothing to notice. Cheap to prevent here rather than depend on routing staying put.
   */
  const isDesk = workspace?.role === 'RECEPTIONIST';
  const [displayName, setDisplayName] = useState('there');
  const greeting = useMemo(() => getDynamicGreeting(), []);
  const [isTestAccount, setIsTestAccount] = useState<boolean>(false);

  useEffect(() => {
    if (!workspace?.branchId) return;
    getWhatsAppPermissions(workspace.branchId)
      .then((perms) => {
        setIsTestAccount(Boolean(perms?.is_test_account));
      })
      .catch(() => setIsTestAccount(false));
  }, [workspace?.branchId]);

  useEffect(() => {
    if (!user) return;
    supabase
      .from('users')
      .select('full_name')
      .eq('id', user.id)
      .single()
      .then(({ data }) => {
        if (data?.full_name && data.full_name !== 'New User') {
          setDisplayName(data.full_name.split(' ')[0]);
        } else {
          setShowNamePrompt(true);
        }
      });
  }, [user]);

  async function handleSaveName() {
    const name = nameInput.trim();
    if (!name || name.length < 2 || !user) return;
    setNameSaving(true);
    await supabase.from('users').update({ full_name: name }).eq('id', user.id);
    setDisplayName(name.split(' ')[0]);
    setShowNamePrompt(false);
    setNameSaving(false);
  }

  const [showNotifications, setShowNotifications] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);

  /**
   * Overdue bookings awaiting a human answer.
   *
   * Lives at the Dashboard level rather than inside AppointmentsPage because `activeTab`
   * defaults to 'home' — a prompt on the Bookings tab would only be seen by someone who had
   * already navigated to the screen that was going to tell them to look. It comes to them
   * instead, on whichever tab they're on.
   *
   * /walk-in and /ai are separate routes outside this component, so billing is never
   * interrupted. That exclusion is structural, not a conditional that could be missed.
   */
  const { prompts, defer, clearSnooze, refresh: refreshPrompts } = useArrivalPrompts();
  const activePrompt = prompts[0] ?? null;
  const [promptDetail, setPromptDetail] = useState<QueuedAppointment | null>(null);

  /**
   * Open a booking from a notification.
   *
   * Fetches the row rather than searching the prompt queue: a notification can be about a
   * booking outside the queue's window entirely (a cancellation of next week's appointment,
   * or something already resolved), and finding nothing would make the notification a dead
   * end again — the exact problem this is fixing.
   */
  const handleOpenAppointmentFromNotification = useCallback(async (appointmentId: string) => {
    try {
      const app = await fetchAppointmentById(appointmentId);
      if (!app) {
        showToast('That booking no longer exists.', 'error');
        return;
      }
      setActiveTab('appointments');
      setPromptDetail(app);
    } catch {
      showToast('Could not open that booking.', 'error');
    }
  }, [showToast]);

  const handleUnreadChange = useCallback((count: number) => setUnreadCount(count), []);

  // Bootstrap unread count on mount. Every unread notification counts here, including
  // "New Appointment Booked" — it used to be excluded on the theory that the Bookings
  // nav badge already covers it, but that badge counts remaining SCHEDULED appointments
  // today, not "you have an unread alert". They're different questions; a new booking
  // deserves the bell regardless of what the Bookings tab's own count is doing.
  useEffect(() => {
    if (!user) return;
    supabase
      .from('app_notifications')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .eq('is_read', false)
      .then(({ count }) => setUnreadCount(count ?? 0));
  }, [user]);

  // Real-time badge increment + an actual toast. The badge alone is easy to miss —
  // it's a passive dot in the header, not something that grabs attention the moment a
  // new booking lands. The toast is the "this needs a look" signal; the badge is just
  // the running count for whenever you next glance at the bell.
  useEffect(() => {
    if (!user) return;
    const unsub = subscribeToNotifications(user.id, (notif: any) => {
      setUnreadCount(c => c + 1);
      if (!showNotifications) {
        showToast(notif?.title || 'New notification', 'info');
      }
    }, 'badge');
    return unsub;
  }, [user, showNotifications, showToast]);

  // ─── Booking badge (Bookings nav tab) ─────────────────────────────
  // Deliberately "scheduled appointments still ahead of me today", not "all future
  // bookings" — the old query (status=SCHEDULED, date>=today) is true for basically
  // every operating salon at all times, so the badge never cleared. This version
  // ticks down through the day and can actually reach zero.
  const [upcomingBookingCount, setUpcomingBookingCount] = useState(0);

  const fetchUpcomingBookingCount = useCallback(async () => {
    if (!workspace?.branchId) return;
    // Local calendar parts, not toISOString(): in IST the UTC form rolls back a day for
    // any local time before 05:30, so between midnight and dawn this badge counted
    // YESTERDAY's remaining bookings. See lib/dates.ts.
    const todayStr = todayString();
    const nowTimeStr = nowTimeString();
    const { count } = await supabase
      .from('appointments')
      .select('id', { count: 'exact', head: true })
      .eq('branch_id', workspace.branchId)
      .eq('status', 'SCHEDULED')
      .eq('appointment_date', todayStr)
      .gte('start_time', nowTimeStr);
    setUpcomingBookingCount(count ?? 0);
  }, [workspace?.branchId]);

  useEffect(() => { fetchUpcomingBookingCount(); }, [fetchUpcomingBookingCount]);

  useEffect(() => {
    if (!workspace?.branchId) return;
    const sub = supabase
      .channel(`dashboard-booking-badge-${workspace.branchId}`)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'appointments',
        filter: `branch_id=eq.${workspace.branchId}`
      }, () => { fetchUpcomingBookingCount(); })
      .subscribe();
    return () => { supabase.removeChannel(sub); };
  }, [workspace?.branchId, fetchUpcomingBookingCount]);

  // No DB row changes when the clock simply passes a start_time, so the realtime
  // subscription alone never ticks this down — re-check on a timer too.
  useEffect(() => {
    const t = setInterval(fetchUpcomingBookingCount, 60_000);
    return () => clearInterval(t);
  }, [fetchUpcomingBookingCount]);

  useEffect(() => {
    async function fetchStats() {
      if (!workspace?.orgId || !workspace?.branchId) return;
      setLoadingStats(true);
      setLoadingDrafts(true);

      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);

      // Fetch completed invoices stats (exclude drafts, voided, and refunded)
      const { data, count, error } = await supabase
        .from('invoices')
        .select('total_amount', { count: 'exact' })
        .not('status', 'in', '(DRAFT,CANCELLED,REFUNDED)')
        .gte('created_at', startOfToday.toISOString());

      if (!error && data) {
        setTodaysWalkins(count || data.length);
        // Bill COUNT is a workload number and fine to show anybody. The MONEY total is not —
        // see `isDesk` above for why this one line is the whole shop's takings for a counter.
        const revenue = data.reduce((sum, inv) => sum + Number(inv.total_amount), 0);
        setTodaysRevenue(isDesk ? 0 : revenue);
      }

      // Fetch recent completed transactions (exclude drafts, voided, and refunded)
      const { data: recent } = await supabase
        .from('invoices')
        .select(`
          id, total_amount, created_at,
          customers ( full_name ),
          invoice_line_items ( item_name )
        `)
        .not('status', 'in', '(DRAFT,CANCELLED,REFUNDED)')
        .order('created_at', { ascending: false })
        .limit(5);
        
      if (recent) setRecentTx(recent as unknown as RecentTransaction[]);
      setLoadingStats(false);

      // Fetch drafts
      try {
        const { data: draftData } = await supabase
          .from('invoices')
          .select(`
            id, created_at, total_amount,
            customers ( id, full_name, phone_number )
          `)
          .eq('status', 'DRAFT')
          .eq('branch_id', workspace.branchId)
          .order('created_at', { ascending: false });

        if (draftData) {
          setDrafts(draftData as unknown as DraftInvoice[]);
        }
      } catch (err) {
        console.error('Failed to fetch drafts:', err);
      } finally {
        setLoadingDrafts(false);
      }
    }

    if (activeTab === 'home') {
      fetchStats();
    }
  }, [workspace?.orgId, workspace?.branchId, activeTab, isDesk]);

  return (
    <div className="app-container">
      <header className="header">
        <div className="header-title">
          <Hexagon className="text-gradient" size={24} />
          <h1 className="h2 text-gradient" style={{ margin: 0 }}>Hivance</h1>
        </div>
        <div className="header-actions">
          {isOwnerOrManager && (
            <button
              className="theme-toggle ai-header-btn"
              onClick={() => navigate('/ai')}
              aria-label="Hivance AI"
              style={{ position: 'relative' }}
            >
              <Sparkles size={18} />
            </button>
          )}
          <button
            className="theme-toggle"
            onClick={() => navigate('/attendance')}
            aria-label="Staff Attendance"
            title="Staff Attendance & Floor Roster"
            style={{ position: 'relative' }}
          >
            <Clock size={18} />
          </button>
          <button
            className="theme-toggle"
            onClick={() => setShowNotifications(true)}
            aria-label="Notifications"
            style={{ position: 'relative' }}
          >

            <Bell size={18} />
            {unreadCount > 0 && (
              <span style={{
                position: 'absolute', top: '2px', right: '2px',
                width: '8px', height: '8px', borderRadius: '50%',
                background: '#ef4444', border: '1.5px solid var(--bg-primary)',
              }} />
            )}
          </button>
          {isOwnerOrManager && isTestAccount && (
            <button
              className="theme-toggle demo-header-btn"
              onClick={() => navigate('/test')}
              aria-label="AI Demo"
              title="AI Demo Mode"
              style={{
                position: 'relative',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.35rem',
                padding: '0.35rem 0.65rem',
                borderRadius: 'var(--radius-full)',
                background: 'linear-gradient(135deg, rgba(168, 85, 247, 0.25), rgba(236, 72, 153, 0.25))',
                border: '1px solid rgba(236, 72, 153, 0.4)',
                color: '#f472b6',
                fontWeight: 600,
                fontSize: '0.75rem',
                cursor: 'pointer',
              }}
            >
              <Sparkles size={15} />
              <span>Demo</span>
            </button>
          )}
          {isOwnerOrManager && (
            <button
              className="theme-toggle"
              onClick={() => setActiveTab('settings')}
              aria-label="Settings"
            >
              <Settings size={18} />
            </button>
          )}
        </div>
      </header>

      {workspace && (
        <div className="workspace-bar">
          <Building2 size={12} />
          <span className="workspace-bar-name">
            {workspace.orgName}
            {workspace.branchName ? ` [${workspace.branchName}]` : ''}
          </span>
          <span className="workspace-bar-role">{workspace.role}</span>
        </div>
      )}

      <main className="main-content animate-slide-up">
        {activeTab === 'home' && (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: '1.25rem' }}>
              <div>
                <h2 className="h2">Hi, {displayName}</h2>
                <p className="text-body" style={{ marginTop: '0.125rem' }}>{greeting}</p>
              </div>
              <button 
                className="btn btn-secondary btn-sm" 
                onClick={() => setActiveTab('finance')} 
                style={{ borderRadius: 'var(--radius-full)', padding: '0.375rem 0.75rem', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '0.375rem', height: 'fit-content', background: 'var(--bg-tertiary)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}
              >
                <BarChart2 size={14} /> Analytics
              </button>
            </div>

            {showNamePrompt && (
              <div className="glass-panel" style={{ padding: '1rem 1.25rem', marginBottom: '1.25rem', border: '1px solid var(--accent-primary)', borderRadius: 'var(--radius-md)', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                <span style={{ fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-primary)' }}>What should we call you?</span>
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <input
                    type="text"
                    placeholder="Your name"
                    value={nameInput}
                    onChange={e => setNameInput(e.target.value)}
                    style={{ flex: 1, padding: '0.5rem 0.75rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-color)', background: 'var(--bg-tertiary)', color: 'var(--text-primary)', fontSize: '0.875rem' }}
                    disabled={nameSaving}
                    onKeyDown={e => { if (e.key === 'Enter') handleSaveName(); }}
                  />
                  <button
                    onClick={handleSaveName}
                    disabled={nameSaving || nameInput.trim().length < 2}
                    className="btn btn-primary"
                    style={{ padding: '0.5rem 1rem', borderRadius: 'var(--radius-sm)', fontSize: '0.8125rem' }}
                  >
                    {nameSaving ? '...' : 'Save'}
                  </button>
                </div>
              </div>
            )}

            {loadingStats ? (
              <div className="skeleton-metrics-grid">
                <div className="skeleton-metric-card">
                  <span className="skeleton-pulse skeleton-text short" style={{ height: '0.625rem', marginBottom: '0.5rem' }}></span>
                  <span className="skeleton-pulse skeleton-title" style={{ width: '80%', height: '1.75rem' }}></span>
                </div>
                <div className="skeleton-metric-card">
                  <span className="skeleton-pulse skeleton-text short" style={{ height: '0.625rem', marginBottom: '0.5rem' }}></span>
                  <span className="skeleton-pulse skeleton-title" style={{ width: '60%', height: '1.75rem' }}></span>
                </div>
              </div>
            ) : (
              <div className="dashboard-grid">
                {!isDesk && (
                  <div className="glass-panel stat-card">
                    <span className="stat-label">{isOwnerOrManager ? "Today's Revenue" : "My Revenue"}</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                      <IndianRupee size={18} style={{ color: 'var(--text-tertiary)' }} />
                      <span className="stat-value">{todaysRevenue.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</span>
                    </div>
                  </div>
                )}
                <div className="glass-panel stat-card">
                  <span className="stat-label">{isOwnerOrManager ? "Walk-ins" : isDesk ? "Bills today" : "My Walk-ins"}</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                    <Users size={18} style={{ color: 'var(--text-tertiary)' }} />
                    <span className="stat-value">{todaysWalkins}</span>
                  </div>
                </div>
              </div>
            )}

            <div className="quick-actions">
              <h3 className="h3" style={{ marginBottom: '0.25rem' }}>Quick Actions</h3>
              <div className="glass-panel action-card" onClick={() => navigate('/walk-in')} style={{ cursor: 'pointer', marginBottom: '0.5rem' }}>
                <div className="action-icon">
                  <Plus size={20} />
                </div>
                <div className="action-content" style={{ flex: 1 }}>
                  <h3 className="h3">New Walk-in</h3>
                  <p className="text-small">Add a customer and service</p>
                </div>
                <ChevronRight size={18} style={{ color: 'var(--text-tertiary)' }} />
              </div>

              <div className="glass-panel action-card" onClick={() => navigate('/attendance')} style={{ cursor: 'pointer', marginBottom: '0.5rem' }}>
                <div className="action-icon" style={{ background: 'rgba(16, 185, 129, 0.15)', color: '#10b981' }}>
                  <Clock size={20} />
                </div>
                <div className="action-content" style={{ flex: 1 }}>
                  <h3 className="h3">Staff Attendance & Floor Roster</h3>
                  <p className="text-small">Check-in, proxy mark, view live floor status & leave</p>
                </div>
                <ChevronRight size={18} style={{ color: 'var(--text-tertiary)' }} />
              </div>


              {isOwnerOrManager && (
                <div
                  className="glass-panel action-card ai-home-action-card"
                  onClick={() => navigate('/ai')}
                  style={{ cursor: 'pointer' }}
                >
                  <div className="action-icon" style={{ background: 'var(--ai-primary-glow)', color: '#fff' }}>
                    <Sparkles size={20} />
                  </div>
                  <div className="action-content" style={{ flex: 1 }}>
                    <h3 className="h3" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      Ask AI Copilot
                      <span className="ai-badge-beta">BETA</span>
                    </h3>
                    <p className="text-small">Draft campaigns & analyze metrics</p>
                  </div>
                  <ChevronRight size={18} style={{ color: 'var(--text-tertiary)' }} />
                  <Sparkles className="ai-home-action-card-sparkles" size={60} />
                </div>
              )}
            </div>

            {/* Active Drafts Queue */}
            {(drafts.length > 0 || workspace?.workflowMode === 'CUSTOMER_FIRST') && (
              <div style={{ marginTop: '1.75rem' }}>
                <h3 className="h3" style={{ marginBottom: '0.75rem', display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1rem' }}>
                  <span style={{ 
                    width: '8px', 
                    height: '8px', 
                    borderRadius: '50%', 
                    background: drafts.length > 0 ? '#f59e0b' : 'var(--text-tertiary)', 
                    display: 'inline-block',
                    boxShadow: drafts.length > 0 ? '0 0 8px #f59e0b' : 'none'
                  }}></span>
                  Active Drafts {drafts.length > 0 ? `(${drafts.length})` : ''}
                </h3>
                
                {loadingDrafts ? (
                  <div className="glass-panel" style={{ padding: '1rem', border: '1px solid var(--border-color)', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    <span className="skeleton-pulse skeleton-text" style={{ width: '50%', height: '0.875rem' }}></span>
                    <span className="skeleton-pulse skeleton-text short" style={{ width: '30%', height: '0.75rem' }}></span>
                  </div>
                ) : drafts.length === 0 ? (
                  <div className="glass-panel" style={{ padding: '1.25rem', border: '1px solid var(--border-color)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '0.5rem', opacity: 0.85, textAlign: 'center' }}>
                    <span style={{ fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-secondary)' }}>Queue is empty</span>
                    <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>Checked-in customer drafts will appear here.</span>
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    {drafts.map(draft => {
                      const cName = draft.customers?.full_name || 'Walk-in Customer';
                      const phone = draft.customers?.phone_number ? `+91 ${draft.customers.phone_number}` : 'No phone number';
                      const time = new Date(draft.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                      return (
                        <div 
                          key={draft.id} 
                          onClick={() => navigate(`/walk-in?draftId=${draft.id}`)}
                          className="glass-panel action-card"
                          style={{ 
                            display: 'flex', justifyContent: 'space-between', alignItems: 'center', 
                            padding: '0.875rem 1rem', cursor: 'pointer',
                            border: '1px solid var(--border-color)', margin: 0
                          }}
                        >
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                            <span style={{ fontSize: '0.9375rem', fontWeight: 600, color: 'var(--text-primary)' }}>{cName}</span>
                            <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>{phone} • Started {time}</span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                            {Number(draft.total_amount) > 0 && (
                              <span style={{ fontSize: '0.875rem', fontWeight: 700, color: 'var(--accent-primary)', marginRight: '0.25rem' }}>
                                ₹{draft.total_amount}
                              </span>
                            )}
                            <ChevronRight size={16} style={{ color: 'var(--text-tertiary)' }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Silent Recent Transactions */}
            <div style={{ marginTop: '2rem', paddingBottom: '1rem' }}>
              <h4 style={{ fontSize: '0.6875rem', fontWeight: 700, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.75rem', marginLeft: '0.25rem' }}>Recent Transactions</h4>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.375rem' }}>
                {loadingStats ? (
                  [...Array(3)].map((_, i) => (
                    <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.625rem 0.75rem', borderRadius: 'var(--radius-md)', background: 'var(--bg-primary)', border: '1px solid var(--border-color)', opacity: 0.85 }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.375rem', width: '100%' }}>
                        <span className="skeleton-pulse skeleton-text" style={{ width: '40%', height: '0.75rem' }}></span>
                        <span className="skeleton-pulse skeleton-text short" style={{ width: '25%', height: '0.625rem' }}></span>
                      </div>
                      <span className="skeleton-pulse skeleton-text" style={{ width: '40px', height: '0.75rem' }}></span>
                    </div>
                  ))
                ) : recentTx.length === 0 ? (
                  <span style={{ fontSize: '0.8125rem', color: 'var(--text-tertiary)', marginLeft: '0.25rem' }}>No recent activity.</span>
                ) : (
                  recentTx.map(tx => {
                    const cName = tx.customers?.full_name || 'Walk-in Customer';
                    const items = tx.invoice_line_items || [];
                    const sName = items.length > 0 ? items[0].item_name : 'Service';
                    const extra = items.length > 1 ? ` +${items.length - 1}` : '';
                    return (
                      <div key={tx.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.625rem 0.75rem', borderRadius: 'var(--radius-md)', background: 'var(--bg-primary)', border: '1px solid var(--border-color)', opacity: 0.85 }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.125rem' }}>
                          <span style={{ fontSize: '0.8125rem', fontWeight: 600, color: 'var(--text-secondary)' }}>{cName}</span>
                          <span style={{ fontSize: '0.6875rem', color: 'var(--text-tertiary)' }}>{sName}{extra}</span>
                        </div>
                        <span style={{ fontSize: '0.8125rem', fontWeight: 700, color: 'var(--text-secondary)' }}>₹{tx.total_amount}</span>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </>
        )}

        {activeTab === 'staff' && <StaffPage />}
        {activeTab === 'finance' && (
          <FinancePage />
        )}
        {activeTab === 'customers' && isOwnerOrManager && (
          <CustomersPage />
        )}
        {activeTab === 'whatsapp' && isOwnerOrManager && (
          <WhatsAppInboxPage />
        )}
        {activeTab === 'appointments' && <AppointmentsPage />}
        {activeTab === 'settings' && <SettingsPage setActiveTab={setActiveTab} />}
      </main>

      {showNotifications && (
        <NotificationCentre
          onClose={() => setShowNotifications(false)}
          onUnreadChange={handleUnreadChange}
          onOpenAppointment={handleOpenAppointmentFromNotification}
        />
      )}

      {/* One at a time, longest-waiting first. A stack of these would be a wall of cards
          covering the app — and if three customers are unaccounted for, answering the
          40-minutes-late one first is the right order anyway. The next surfaces as soon as
          this one is answered or deferred. Suppressed while a sheet is open so it can't sit
          on top of the booking detail it links to. */}
      {activePrompt && !showNotifications && !promptDetail && (
        <ArrivalPrompt
          prompt={activePrompt}
          onDefer={defer}
          onResolved={clearSnooze}
          onOpenDetail={setPromptDetail}
        />
      )}

      {promptDetail && (
        <BookingDetailSheet
          appointment={promptDetail}
          urgency={promptDetail.urgency}
          onClose={() => setPromptDetail(null)}
          onChanged={() => {
            clearSnooze(promptDetail.id);
            setPromptDetail(null);
            // Re-read rather than trusting the realtime event: a reschedule moves the booking
            // out of the overdue window, and the prompt must stop asking about it immediately
            // rather than on the next 60s poll.
            refreshPrompts();
          }}
        />
      )}

      <nav className="bottom-nav">
        <div className="bottom-nav-group">
          <div
            className={`nav-item ${activeTab === 'home' ? 'active' : ''}`}
            onClick={() => setActiveTab('home')}
          >
            <Scissors size={22} />
            <span>Home</span>
          </div>
          <div
            className={`nav-item ${activeTab === 'appointments' ? 'active' : ''}`}
            onClick={() => setActiveTab('appointments')}
            style={{ position: 'relative' }}
          >
            <span style={{ position: 'relative' }}>
              <Calendar size={22} />
              {upcomingBookingCount > 0 && (
                <span className="nav-item-badge">
                  {upcomingBookingCount > 9 ? '9+' : upcomingBookingCount}
                </span>
              )}
            </span>
            <span>Bookings</span>
          </div>
        </div>

        <div className="nav-item-center-container">
          <div
            className="nav-item-circle-plus"
            onClick={() => navigate('/walk-in')}
            aria-label="New Walk-in"
          >
            <Plus size={26} />
          </div>
        </div>

        <div className="bottom-nav-group">
          <div
            className={`nav-item ${activeTab === 'finance' ? 'active' : ''}`}
            onClick={() => setActiveTab('finance')}
          >
            <IndianRupee size={22} />
            <span>Finance</span>
          </div>
          {isOwnerOrManager ? (
            <div
              className={`nav-item ${activeTab === 'customers' ? 'active' : ''}`}
              onClick={() => setActiveTab('customers')}
            >
              <User size={22} />
              <span>Customers</span>
            </div>
          ) : (
            <div
              className={`nav-item ${activeTab === 'settings' ? 'active' : ''}`}
              onClick={() => setActiveTab('settings')}
            >
              <Settings size={22} />
              <span>Settings</span>
            </div>
          )}
        </div>
      </nav>
    </div>
  );
}
