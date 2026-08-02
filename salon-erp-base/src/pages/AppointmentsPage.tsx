import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Calendar, ChevronLeft, ChevronRight, Search, Plus } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { fetchAppointmentsForDate, fetchAvailability, type Appointment, type AppointmentStatus } from '../services/bookingService';
import CreateBookingSheet from '../components/CreateBookingSheet';
import BookingDetailSheet from '../components/BookingDetailSheet';
import './appointments.css';

const PILL_LABEL: Record<AppointmentStatus, string> = {
  SCHEDULED: 'Scheduled',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  NO_SHOW: 'No-show',
};

const FILTERS: { key: AppointmentStatus | 'ALL'; label: string }[] = [
  { key: 'ALL', label: 'All' },
  { key: 'SCHEDULED', label: 'Scheduled' },
  { key: 'COMPLETED', label: 'Completed' },
  { key: 'CANCELLED', label: 'Cancelled' },
  { key: 'NO_SHOW', label: 'No-show' },
];

function formatTimeLabel(t: string) {
  return new Date(`2000-01-01T${t}`).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function todayIso() {
  return new Date().toISOString().split('T')[0];
}

function dateLabel(iso: string) {
  const today = todayIso();
  if (iso === today) return 'Today';
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (iso === tomorrow.toISOString().split('T')[0]) return 'Tomorrow';
  return new Date(iso).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
}

/** Every distinct slot_time from availability, each carrying the appointments that start there. */
interface TimelineSlot {
  time: string;
  capacity: number;
  bookedCount: number;
  appointments: Appointment[];
}

export default function AppointmentsPage() {
  const { workspace } = useAuth();
  const [date, setDate] = useState(todayIso());
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [slotGrid, setSlotGrid] = useState<{ slot_time: string; capacity: number; booked_count: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<AppointmentStatus | 'ALL'>('ALL');
  const [search, setSearch] = useState('');
  const [nowLabel, setNowLabel] = useState(() => new Date().toTimeString().slice(0, 8));

  const [creating, setCreating] = useState<{ time: string | null } | null>(null);
  const [selected, setSelected] = useState<Appointment | null>(null);

  const isToday = date === todayIso();
  // Whether the page should keep following the calendar's "today" as it advances.
  // Set to false the moment the staff member manually navigates to a specific date, so
  // rolling past midnight doesn't yank them back to a day they chose on purpose.
  const followingTodayRef = useRef(true);
  const slotRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  function scrollToSlot(time: string) {
    slotRefs.current.get(time)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  const load = useCallback(async () => {
    if (!workspace?.branchId) return;
    setLoading(true);
    try {
      const [apps, grid] = await Promise.all([
        fetchAppointmentsForDate(workspace.branchId, date),
        fetchAvailability(workspace.branchId, date, 30),
      ]);
      setAppointments(apps);
      setSlotGrid(grid.map(g => ({ slot_time: g.slot_time, capacity: g.capacity, booked_count: g.booked_count })));
    } finally {
      setLoading(false);
    }
  }, [workspace?.branchId, date]);

  useEffect(() => { load(); }, [load]);

  // Realtime: reflect cancellations/new bookings/status changes without a manual refresh.
  useEffect(() => {
    if (!workspace?.branchId) return;
    const sub = supabase
      .channel(`appointments-page-${workspace.branchId}`)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'appointments',
        filter: `branch_id=eq.${workspace.branchId}`,
      }, () => { load(); })
      .subscribe();
    return () => { supabase.removeChannel(sub); };
  }, [workspace?.branchId, load]);

  // The page's heartbeat. This used to only run `if (isToday)` — which meant the instant
  // midnight passed while viewing "today", isToday flipped to false and tore this timer
  // down, so nothing was left to ever notice the day had changed. A page can't detect
  // "it's now tomorrow" without something ticking regardless of what it's currently
  // showing — so this must run unconditionally, every day, forever.
  useEffect(() => {
    const t = setInterval(() => {
      setNowLabel(new Date().toTimeString().slice(0, 8));
      if (followingTodayRef.current) {
        const real = todayIso();
        setDate(prev => (prev === real ? prev : real));
      }
    }, 30_000);
    return () => clearInterval(t);
  }, []);

  function shiftDate(days: number) {
    const d = new Date(date);
    d.setDate(d.getDate() + days);
    const next = d.toISOString().split('T')[0];
    // Paging back onto today's actual date resumes auto-follow; paging anywhere else
    // (browsing tomorrow, or yesterday's history) turns it off until that happens.
    followingTodayRef.current = next === todayIso();
    setDate(next);
  }

  const filteredAppointments = useMemo(() => {
    const q = search.replace(/\D/g, '');
    return appointments.filter(a => {
      if (filter !== 'ALL' && a.status !== filter) return false;
      if (q && !a.customer_phone?.includes(q) && !a.customer_name?.toLowerCase().includes(search.toLowerCase())) return false;
      return true;
    });
  }, [appointments, filter, search]);

  const timeline = useMemo<TimelineSlot[]>(() => {
    const byTime = new Map<string, TimelineSlot>();
    for (const g of slotGrid) {
      byTime.set(g.slot_time, { time: g.slot_time, capacity: g.capacity, bookedCount: g.booked_count, appointments: [] });
    }
    for (const a of filteredAppointments) {
      let slot = byTime.get(a.start_time);
      if (!slot) {
        // A booked time that fell outside the fetched slot grid (e.g. capacity=0 edge case) —
        // still show it rather than silently dropping a real appointment.
        slot = { time: a.start_time, capacity: 0, bookedCount: 0, appointments: [] };
        byTime.set(a.start_time, slot);
      }
      slot.appointments.push(a);
    }
    return Array.from(byTime.values()).sort((a, b) => a.time.localeCompare(b.time));
  }, [slotGrid, filteredAppointments]);

  const scheduledToday = appointments.filter(a => a.status === 'SCHEDULED').length;
  const openSlots = slotGrid.filter(g => g.booked_count < g.capacity).length;

  // Jump list: every scheduled booking on this day, in order — the actual fix for
  // "I have a 5pm booking and can't tell without scrolling the whole day." Independent
  // of the timeline's own scroll position, so it's always a reliable way in.
  const jumpList = useMemo(
    () => filteredAppointments
      .filter(a => a.status === 'SCHEDULED')
      .slice()
      .sort((a, b) => a.start_time.localeCompare(b.start_time)),
    [filteredAppointments]
  );

  // Land on what actually matters instead of the top of the day: today scrolls to the
  // next upcoming (or currently happening) booking; another day scrolls to its first
  // booking. Falls back to doing nothing when the day has none.
  useEffect(() => {
    if (loading || timeline.length === 0) return;
    const target = isToday
      ? timeline.find(s => s.appointments.length > 0 && s.time >= nowLabel) ?? timeline.find(s => s.appointments.length > 0)
      : timeline.find(s => s.appointments.length > 0);
    if (target) {
      // Let the DOM paint the freshly-loaded list before measuring scroll position.
      requestAnimationFrame(() => scrollToSlot(target.time));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only re-run when the day's data actually changes, not on every nowLabel tick
  }, [loading, date]);

  return (
    <div className="apt">
      <div className="apt-header">
        <h2 className="h2 text-gradient">Bookings</h2>
        <div className="apt-date-nav">
          <button className="apt-date-nav-btn" onClick={() => shiftDate(-1)} aria-label="Previous day"><ChevronLeft size={16} /></button>
          <span className="apt-date-label">{dateLabel(date)}</span>
          <button className="apt-date-nav-btn" onClick={() => shiftDate(1)} aria-label="Next day"><ChevronRight size={16} /></button>
        </div>
        <p className="apt-summary">{scheduledToday} booked · {openSlots} slots open</p>
      </div>

      <div className="apt-search">
        <Search size={15} color="var(--text-tertiary)" />
        <input placeholder="Search name or phone" value={search} onChange={e => setSearch(e.target.value)} />
      </div>

      <div className="apt-filter-row">
        {FILTERS.map(f => (
          <button
            key={f.key}
            className={`apt-filter-chip ${filter === f.key ? 'active' : ''}`}
            onClick={() => setFilter(f.key)}
          >
            {f.label}
          </button>
        ))}
      </div>

      {jumpList.length > 0 && (
        <div className="apt-jump-row">
          {jumpList.map(app => (
            <button key={app.id} className="apt-jump-chip" onClick={() => scrollToSlot(app.start_time)}>
              <span className="apt-jump-time">{formatTimeLabel(app.start_time)}</span>
              <span className="apt-jump-name">{app.customer_name || 'Walk-in'}</span>
            </button>
          ))}
        </div>
      )}

      {loading ? (
        <div className="skeleton-pulse" style={{ height: '200px', width: '100%', borderRadius: '12px' }} />
      ) : timeline.length === 0 ? (
        <div className="glass-panel apt-empty">
          <Calendar size={48} color="var(--text-tertiary)" />
          <h3 className="h3">No bookings this day</h3>
          <p className="text-small" style={{ color: 'var(--text-tertiary)' }}>Tap "New Booking" to add one.</p>
        </div>
      ) : (
        <div className="apt-timeline">
          {timeline.map((slot, i) => {
            const showNowLine = isToday && slot.time > nowLabel &&
              (timeline[i - 1]?.time ?? '00:00:00') <= nowLabel;
            const isEmpty = slot.appointments.length === 0;
            return (
              <div key={slot.time} ref={el => { if (el) slotRefs.current.set(slot.time, el); else slotRefs.current.delete(slot.time); }}>
                {showNowLine && (
                  <div className="apt-now-line"><span className="apt-now-label">now · {formatTimeLabel(nowLabel)}</span></div>
                )}
                <div className="apt-slot">
                  {isEmpty ? (() => {
                    const isFull = slot.capacity > 0 && slot.bookedCount >= slot.capacity;
                    return (
                      <div className="apt-slot-empty">
                        <span className="apt-slot-time">{formatTimeLabel(slot.time)}</span>
                        <span className={`apt-capacity-label ${isFull ? 'full' : slot.bookedCount > 0 ? 'partial' : 'open'}`}>
                          {slot.capacity > 0
                            ? `${slot.bookedCount}/${slot.capacity} booked${isFull ? ' · Full' : ''}`
                            : 'Open'}
                        </span>
                        {isFull ? (
                          <span className="apt-slot-full-label">No slots left</span>
                        ) : (
                          <button className="apt-slot-add" onClick={() => setCreating({ time: slot.time })}>
                            <Plus size={12} /> Add
                          </button>
                        )}
                      </div>
                    );
                  })() : (
                    <div className="apt-slot-filled">
                      <span className="apt-slot-time">{formatTimeLabel(slot.time)}</span>
                      <div className="apt-slot-cards">
                        {slot.appointments.map(app => (
                          <button key={app.id} className="apt-card glass-panel" onClick={() => setSelected(app)}>
                            <div className="apt-card-top">
                              <span className="apt-card-name">{app.customer_name || 'Walk-in Customer'}</span>
                              <span className={`apt-pill apt-pill-${app.status.toLowerCase()}`}>{PILL_LABEL[app.status]}</span>
                            </div>
                            <span className="apt-card-services">
                              {app.services?.length ? app.services.map(s => s.name).join(', ') : 'No services listed'}
                            </span>
                            <div className="apt-card-meta">
                              <span>+91 {app.customer_phone}</span>
                              {app.total_duration_minutes && (
                                <>
                                  <span className="sep">·</span>
                                  <span>{app.total_duration_minutes}m</span>
                                </>
                              )}
                            </div>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {createPortal(
        <button className="btn btn-primary apt-fab" onClick={() => setCreating({ time: null })}>
          <Plus size={16} /> New Booking
        </button>,
        document.body
      )}

      {creating && (
        <CreateBookingSheet
          initialDate={date}
          initialTime={creating.time}
          onClose={() => setCreating(null)}
          onCreated={() => { setCreating(null); load(); }}
        />
      )}

      {selected && (
        <BookingDetailSheet
          appointment={selected}
          onClose={() => setSelected(null)}
          onChanged={() => { setSelected(null); load(); }}
        />
      )}
    </div>
  );
}
