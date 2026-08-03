import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Calendar, ChevronLeft, ChevronRight, Search, Plus } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import {
  fetchAppointmentsForDate,
  fetchAppointmentQueue,
  fetchAvailability,
  fetchUpcomingSummary,
  type Appointment,
  type AppointmentStatus,
  type AppointmentUrgency,
  type DaySummary,
  type QueuedAppointment,
} from '../services/bookingService';
import CreateBookingSheet from '../components/CreateBookingSheet';
import BookingDetailSheet from '../components/BookingDetailSheet';
import { addDays, dateLabel, formatTimeLabel, nowTimeString, todayString } from '../lib/dates';
import './appointments.css';

const PILL_LABEL: Record<AppointmentStatus, string> = {
  SCHEDULED: 'Scheduled',
  ARRIVED: 'In salon',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  NO_SHOW: 'No-show',
};

const FILTERS: { key: AppointmentStatus | 'ALL'; label: string }[] = [
  { key: 'ALL', label: 'All' },
  { key: 'SCHEDULED', label: 'Scheduled' },
  { key: 'ARRIVED', label: 'In salon' },
  { key: 'COMPLETED', label: 'Completed' },
  { key: 'CANCELLED', label: 'Cancelled' },
  { key: 'NO_SHOW', label: 'No-show' },
];

/**
 * formatTimeLabel / todayString / dateLabel / addDays / nowTimeString now come from
 * lib/dates.ts. The local versions built dates with `new Date().toISOString()`, which in
 * IST rolls back a day for any local time before 05:30 — so between midnight and 05:30
 * (a salon's late shift) this page loaded YESTERDAY's appointments and labelled them
 * "Today", and the auto-follow timer below snapped the view back every 30 seconds when
 * staff tried to navigate away from it.
 */

/**
 * "Mon 4" for the density strip. Built at noon UTC so no timezone offset can shift which
 * day it names — the same discipline as lib/dates.ts, kept local because this is the only
 * place that wants this exact shape.
 */
function shortDayLabel(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!, 12));
  return dt.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', timeZone: 'UTC' });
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
  const [date, setDate] = useState(todayString());
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [slotGrid, setSlotGrid] = useState<{ slot_time: string; capacity: number; booked_count: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<AppointmentStatus | 'ALL'>('ALL');
  const [search, setSearch] = useState('');
  const [nowLabel, setNowLabel] = useState(() => nowTimeString());

  const [creating, setCreating] = useState<{ time: string | null } | null>(null);
  // The urgency travels with the selection so the detail sheet can lead with the resolution
  // prompt. Carried here rather than re-derived in the sheet, because the server computed it
  // in the salon's timezone with the branch's own grace period — the client should not
  // second-guess that with its own arithmetic.
  const [selected, setSelected] = useState<{ appointment: Appointment; urgency?: AppointmentUrgency } | null>(null);

  // Cross-day state (migration 012). `queue` is every live booking from now forward ranked
  // by urgency; `summary` is per-day counts for the whole horizon. Both are independent of
  // `date` — that is the entire point, since the old page could only ever see one day and so
  // an unresolved booking on a past date was unreachable.
  const [queue, setQueue] = useState<QueuedAppointment[]>([]);
  const [summary, setSummary] = useState<DaySummary[]>([]);

  const isToday = date === todayString();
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

  /**
   * The cross-day load. Separate from load() and deliberately NOT keyed on `date`: paging to
   * Thursday must not discard the knowledge that Tuesday's 2pm is still unresolved.
   *
   * Failures are swallowed to a console warning rather than a toast. These two queries are
   * additive — a band that fails to render and a date strip without counts both degrade to
   * exactly the page that shipped before this migration, and an error toast on every poll
   * would be worse than the missing information.
   */
  const loadQueue = useCallback(async () => {
    const branchId = workspace?.branchId;
    if (!branchId) return;

    const results = await Promise.all([
      fetchAppointmentQueue(branchId).catch((err) => {
        console.warn('[AppointmentsPage] queue unavailable', err);
        return null;
      }),
      fetchUpcomingSummary(branchId).catch((err) => {
        console.warn('[AppointmentsPage] summary unavailable', err);
        return null;
      }),
    ]);

    // Settled per query rather than a single try/catch around both: the band and the date
    // strip are independent, so one failing RPC shouldn't blank the other's data.
    if (results[0]) setQueue(results[0]);
    if (results[1]) setSummary(results[1]);
  }, [workspace?.branchId]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { loadQueue(); }, [loadQueue]);

  /**
   * Re-poll the queue on a timer.
   *
   * Urgency is derived from the clock, so a booking crosses from DUE_SOON into OVERDUE with
   * NO row change — which means the realtime subscription below will never fire for it. A
   * timer is not belt-and-braces here; it is the only thing that can notice.
   *
   * 60s against a 15-minute grace period: a booking appears in the band within a minute of
   * becoming overdue, at one cheap RPC per minute per open tab.
   */
  useEffect(() => {
    const t = setInterval(loadQueue, 60_000);
    return () => clearInterval(t);
  }, [loadQueue]);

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
      }, () => { load(); loadQueue(); })
      .subscribe();
    return () => { supabase.removeChannel(sub); };
  }, [workspace?.branchId, load, loadQueue]);

  // The page's heartbeat. This used to only run `if (isToday)` — which meant the instant
  // midnight passed while viewing "today", isToday flipped to false and tore this timer
  // down, so nothing was left to ever notice the day had changed. A page can't detect
  // "it's now tomorrow" without something ticking regardless of what it's currently
  // showing — so this must run unconditionally, every day, forever.
  useEffect(() => {
    const t = setInterval(() => {
      setNowLabel(nowTimeString());
      if (followingTodayRef.current) {
        const real = todayString();
        setDate(prev => (prev === real ? prev : real));
      }
    }, 30_000);
    return () => clearInterval(t);
  }, []);

  function shiftDate(days: number) {
    // String arithmetic, not `new Date(date)` + toISOString(): parsing 'YYYY-MM-DD' with
    // the Date constructor treats it as UTC midnight, and formatting it back through
    // toISOString() then re-applied the offset — so stepping a day in IST could land on
    // the same date twice or skip one entirely.
    const next = addDays(date, days);
    // Paging back onto today's actual date resumes auto-follow; paging anywhere else
    // (browsing tomorrow, or yesterday's history) turns it off until that happens.
    followingTodayRef.current = next === todayString();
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

  /**
   * "12 ahead over 5 days" — the answer to "how many are booked, and where".
   *
   * Counts from `summary` rather than `queue`, because the queue is capped at 200 rows and
   * clipped to a 14-day horizon; a total that silently stops counting at a limit is worse
   * than no total. Excludes today's already-past bookings, which the band covers.
   */
  const aheadStats = useMemo(() => {
    const future = summary.filter(s => s.scheduled_count > 0);
    return {
      total: future.reduce((n, s) => n + s.scheduled_count, 0),
      days: future.length,
    };
  }, [summary]);

  /**
   * Overdue bookings sitting on a date OTHER than the one being viewed.
   *
   * Excludes today's, because those are already on screen in the timeline below and the
   * app-level prompt is actively asking about them. What this catches is the original
   * complaint: a booking that "just silently sits there going to past days" with no way to
   * reach it, because you would have to already know which date to page back to.
   */
  const staleUnresolved = useMemo(
    () => queue
      .filter(a => a.urgency === 'OVERDUE' && a.appointment_date !== date)
      .sort((a, b) => a.appointment_date.localeCompare(b.appointment_date)),
    [queue, date]
  );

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
        <p className="apt-summary">
          {scheduledToday} booked · {openSlots} slots open
          {/* The cross-day total. Without this the page answers "what's on this date" and
              leaves "is anything coming at all" to blind paging — the complaint that the
              app felt limited to today. */}
          {aheadStats.total > 0 && (
            <>
              <span className="sep"> · </span>
              <span className="apt-summary-ahead">
                {aheadStats.total} ahead over {aheadStats.days} {aheadStats.days === 1 ? 'day' : 'days'}
              </span>
            </>
          )}
        </p>
      </div>

      {/* Unresolved bookings from earlier days.
          NOT a second nag — the app-level ArrivalPrompt is what actively asks about overdue
          bookings, and duplicating that here would be two things shouting the same thing.
          This is the REFERENCE view: bookings sitting on past dates that you would otherwise
          have to guess the date of to reach. Deliberately one quiet line, not a card stack. */}
      {staleUnresolved.length > 0 && (
        <button
          className="apt-stale-row"
          onClick={() => {
            const first = staleUnresolved[0];
            followingTodayRef.current = false;
            setDate(first.appointment_date);
            setSelected({ appointment: first, urgency: first.urgency });
          }}
        >
          <AlertCircle size={14} />
          <span>
            {staleUnresolved.length} {staleUnresolved.length === 1 ? 'booking' : 'bookings'} from
            earlier {staleUnresolved.length === 1 ? 'has' : 'have'} no outcome yet
          </span>
          <ChevronRight size={14} />
        </button>
      )}

      {/* Density strip: which of the next days actually have bookings. Replaces paging one
          day at a time to find out — the summary RPC returns the whole horizon in one call,
          including zero rows, so an empty day reads as empty rather than as unloaded. */}
      {summary.length > 0 && (
        <div className="apt-density-row" role="tablist" aria-label="Jump to a day">
          {summary.slice(0, 10).map(s => {
            const isSelected = s.day === date;
            return (
              <button
                key={s.day}
                role="tab"
                aria-selected={isSelected}
                className={`apt-density-chip ${isSelected ? 'selected' : ''} ${s.scheduled_count === 0 ? 'empty' : ''}`}
                onClick={() => {
                  followingTodayRef.current = s.day === todayString();
                  setDate(s.day);
                }}
              >
                <span className="apt-density-day">{dateLabel(s.day) === 'Today' ? 'Today' : shortDayLabel(s.day)}</span>
                <span className="apt-density-count">{s.scheduled_count || '—'}</span>
              </button>
            );
          })}
        </div>
      )}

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
                          <button
                            key={app.id}
                            className="apt-card glass-panel"
                            // Carry the queue's verdict when it has one for this row, so a
                            // booking opened from the timeline gets the same resolution
                            // prompt it would get from the band.
                            onClick={() => setSelected({
                              appointment: app,
                              urgency: queue.find(q => q.id === app.id)?.urgency,
                            })}
                          >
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
          onCreated={() => { setCreating(null); load(); loadQueue(); }}
        />
      )}

      {selected && (
        <BookingDetailSheet
          appointment={selected.appointment}
          urgency={selected.urgency}
          onClose={() => setSelected(null)}
          // Refresh both: resolving a booking removes it from the queue and frees its slot in
          // the day grid, and the band must not keep showing something already dealt with.
          onChanged={() => { setSelected(null); load(); loadQueue(); }}
        />
      )}
    </div>
  );
}
