import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Search, Loader2, CalendarDays } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import {
  fetchActiveServices,
  fetchAvailability,
  searchCustomers,
  createStaffBooking,
  STAFF_BOOKING_HORIZON_DAYS,
  type AppointmentService,
  type AvailabilitySlot,
  type CatalogService,
  type CustomerMatch,
} from '../services/bookingService';
import { formatTimeLabel, shortDateLabel, todayPlus, todayString } from '../lib/dates';
import '../pages/appointments.css';
import '../pages/auth/auth.css';

interface Props {
  initialDate: string; // YYYY-MM-DD
  initialTime: string | null; // HH:MM:SS, pre-filled from tapping an empty slot
  onClose: () => void;
  onCreated: () => void;
}

function fmtMoney(n: number) {
  return '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 0 });
}

/**
 * Next 7 days including today, as a horizontal date strip.
 *
 * Built from local calendar parts via lib/dates.ts. The previous `toISOString()` version
 * shifted a day back in IST for any local time before 05:30, so a salon working its late
 * shift was offered a strip that started yesterday and labelled it "Today" — and creating
 * a booking from it wrote the wrong date.
 */
function buildDateStrip(): { value: string; label: string }[] {
  return Array.from({ length: 7 }, (_, i) => {
    const value = todayPlus(i);
    const label = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : shortDateLabel(value);
    return { value, label };
  });
}

export default function CreateBookingSheet({ initialDate, initialTime, onClose, onCreated }: Props) {
  const { workspace } = useAuth();
  const { showToast } = useToast();

  const [date, setDate] = useState(initialDate);
  const [time, setTime] = useState<string | null>(initialTime);

  const [phone, setPhone] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [matches, setMatches] = useState<CustomerMatch[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<CustomerMatch | null>(null);
  const [searching, setSearching] = useState(false);

  const [catalog, setCatalog] = useState<CatalogService[]>([]);
  const [selectedServiceIds, setSelectedServiceIds] = useState<string[]>([]);
  const [notes, setNotes] = useState('');

  const [slots, setSlots] = useState<AvailabilitySlot[]>([]);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const dateStrip = useMemo(() => buildDateStrip(), []);

  /** True when the chosen date is outside the 7-day strip, so the calendar chip owns it. */
  const isCustomDate = useMemo(
    () => !dateStrip.some(d => d.value === date),
    [dateStrip, date]
  );

  const selectedServices = useMemo(
    () => catalog.filter(s => selectedServiceIds.includes(s.id)),
    [catalog, selectedServiceIds]
  );
  const totalDuration = useMemo(
    () => selectedServices.reduce((sum, s) => sum + (s.duration_minutes ?? 30), 0) || 30,
    [selectedServices]
  );
  const totalPrice = useMemo(
    () => selectedServices.reduce((sum, s) => sum + (s.default_price ?? 0), 0),
    [selectedServices]
  );

  // Load the branch's service catalog once.
  useEffect(() => {
    if (!workspace?.orgId) return;
    fetchActiveServices(workspace.orgId, workspace.branchId).then(setCatalog).catch(() => {
      showToast('Could not load services', 'error');
    });
  }, [workspace?.orgId, workspace?.branchId]);

  // Re-fetch availability whenever the date or the selected duration changes.
  useEffect(() => {
    if (!workspace?.branchId) return;
    let active = true;
    setLoadingSlots(true);
    fetchAvailability(workspace.branchId, date, totalDuration)
      .then(rows => { if (active) setSlots(rows); })
      .catch(() => { if (active) showToast('Could not load time slots', 'error'); })
      .finally(() => { if (active) setLoadingSlots(false); });
    return () => { active = false; };
  }, [workspace?.branchId, date, totalDuration]);

  // Debounced customer search as the phone number is typed.
  useEffect(() => {
    if (!workspace?.orgId || selectedCustomer) { setMatches([]); return; }
    const cleaned = phone.replace(/\D/g, '');
    if (cleaned.length < 3) { setMatches([]); return; }
    let active = true;
    setSearching(true);
    const t = setTimeout(() => {
      searchCustomers(workspace.orgId, workspace.role, cleaned)
        .then(r => { if (active) setMatches(r); })
        .catch(() => { if (active) setMatches([]); })
        .finally(() => { if (active) setSearching(false); });
    }, 250);
    return () => { active = false; clearTimeout(t); };
  }, [phone, workspace?.orgId, workspace?.role, selectedCustomer]);

  function pickCustomer(m: CustomerMatch) {
    setSelectedCustomer(m);
    setPhone(m.phone_number);
    setCustomerName(m.full_name ?? '');
    setMatches([]);
  }

  function toggleService(id: string) {
    setSelectedServiceIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
    // A duration change invalidates the previously chosen slot — force re-pick.
    setTime(null);
  }

  const cleanPhone = phone.replace(/\D/g, '');
  const canSubmit = cleanPhone.length >= 10 && Boolean(time) && !submitting;

  async function handleSubmit() {
    if (!workspace?.branchId || !time) return;
    setSubmitting(true);
    try {
      const services: AppointmentService[] = selectedServices.map(s => ({
        id: s.id,
        name: s.name,
        default_price: s.default_price,
        duration_minutes: s.duration_minutes ?? undefined,
      }));

      const result = await createStaffBooking({
        branchId: workspace.branchId,
        date,
        startTime: time,
        customerPhone: cleanPhone,
        customerName: customerName.trim() || null,
        services,
        notes: notes.trim() || null,
      });

      if (!result.success) {
        // SLOT_UNAVAILABLE covers both "someone just booked it" (a real race) and
        // "the branch's capacity for this time is already full" (max_concurrent_bookings
        // in Booking Setup > Rules — e.g. set to 1, meaning one customer at a time). The
        // RPC can't tell those apart from inside the transaction, so we can't either;
        // re-fetching the slot grid (which the sheet already does whenever `date`
        // changes) is what actually shows which slots are still open.
        // BEYOND_STAFF_HORIZON needs no hint — create_staff_booking()'s own message already
        // names the real limit ("up to 180 days ahead"), which is the whole point of it being a
        // distinct code rather than the SLOT_UNAVAILABLE this used to surface for far-out dates.
        const hint = result.errorCode === 'SLOT_UNAVAILABLE'
          ? ' Check your branch’s booking capacity in Booking Setup > Rules if this keeps happening.'
          : '';
        showToast((result.errorMessage || `Could not create the booking (${result.errorCode ?? 'unknown reason'}).`) + hint, 'error');
        return;
      }

      showToast('Booking created', 'success');
      onCreated();
    } catch (err) {
      // A thrown error here means the RPC call itself failed (permission denied, network,
      // etc.) — distinct from result.success===false above, which is create_booking()
      // rejecting the booking for a real business reason (slot taken, branch closed...).
      // Surface Postgres/PostgREST's own message: it already says exactly what's wrong
      // (e.g. "permission denied for function create_booking" if migration 008 hasn't
      // been applied to this Supabase project yet, so `authenticated` still has no grant).
      const message = err instanceof Error ? err.message : 'Unknown error';
      console.error('[CreateBookingSheet] create_booking RPC threw', err);
      showToast(`Could not create the booking: ${message}`, 'error');
    } finally {
      setSubmitting(false);
    }
  }

  return createPortal(
    <div className="apt-sheet-overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="apt-sheet-panel animate-slide-up" onClick={e => e.stopPropagation()}>
        <div className="apt-sheet-handle" />
        <div className="apt-sheet-header">
          <span className="apt-sheet-title">New Booking</span>
          <button className="apt-sheet-close" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>

        <div className="apt-sheet-body">
          {/* Client */}
          <div>
            <label className="apt-field-label" htmlFor="apt-phone">Client</label>
            <div className="apt-search">
              <Search size={15} color="var(--text-tertiary)" />
              <input
                id="apt-phone"
                type="tel"
                placeholder="Search phone number"
                value={phone}
                onChange={e => { setPhone(e.target.value); setSelectedCustomer(null); }}
                maxLength={10}
              />
              {searching && <Loader2 size={14} className="auth-spinner" />}
            </div>
            {matches.length > 0 && (
              <div style={{ marginTop: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.375rem' }}>
                {matches.map(m => (
                  <div key={m.id} className="apt-customer-match" onClick={() => pickCustomer(m)}>
                    {m.full_name || 'Unnamed'} · {m.phone_number}
                  </div>
                ))}
              </div>
            )}
            {!selectedCustomer && cleanPhone.length >= 3 && matches.length === 0 && !searching && (
              <input
                className="apt-input"
                style={{ marginTop: '0.5rem' }}
                placeholder="Customer name (new client)"
                value={customerName}
                onChange={e => setCustomerName(e.target.value)}
              />
            )}
          </div>

          {/* Date */}
          <div>
            <label className="apt-field-label">Date</label>
            <div className="apt-chip-row">
              {dateStrip.map(d => (
                <button
                  key={d.value}
                  className={`apt-chip ${date === d.value ? 'selected' : ''}`}
                  onClick={() => { setDate(d.value); setTime(null); }}
                >
                  {d.label}
                </button>
              ))}

              {/*
                The calendar, for anything past the next week.
                Deliberately NOT a row of "1 month" / "3 months" presets: a date that far out is
                always a specific agreement ("your roots will need doing the first week of
                March"), never a rounded interval, and a preset would only ever land on the
                wrong day. Staff pick the real date.
                `max` mirrors the RPC's staff ceiling so the picker cannot offer a date the
                server will reject.
              */}
              <label
                className={`apt-chip apt-chip-calendar ${isCustomDate ? 'selected' : ''}`}
                title="Pick another date"
              >
                <CalendarDays size={14} />
                {isCustomDate ? shortDateLabel(date) : 'Pick date'}
                <input
                  type="date"
                  value={date}
                  min={todayString()}
                  max={todayPlus(STAFF_BOOKING_HORIZON_DAYS)}
                  onChange={e => {
                    if (!e.target.value) return;
                    setDate(e.target.value);
                    setTime(null);
                  }}
                />
              </label>
            </div>
          </div>

          {/* Time */}
          <div>
            <label className="apt-field-label">Time</label>
            {loadingSlots ? (
              <div className="skeleton-pulse" style={{ height: '2.25rem', width: '100%', borderRadius: '12px' }} />
            ) : slots.length === 0 ? (
              <p className="text-small">No slots available this day.</p>
            ) : (
              <div className="apt-chip-row">
                {slots.map(s => (
                  <button
                    key={s.slot_time}
                    className={`apt-chip ${time === s.slot_time ? 'selected' : ''}`}
                    disabled={!s.is_available}
                    onClick={() => setTime(s.slot_time)}
                  >
                    {formatTimeLabel(s.slot_time)}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Services */}
          <div>
            <label className="apt-field-label">Services</label>
            <div className="apt-chip-row">
              {catalog.map(s => (
                <button
                  key={s.id}
                  className={`apt-chip ${selectedServiceIds.includes(s.id) ? 'selected' : ''}`}
                  onClick={() => toggleService(s.id)}
                >
                  {s.name}{s.duration_minutes ? ` · ${s.duration_minutes}m` : ''}
                </button>
              ))}
            </div>
            {selectedServices.length > 0 && (
              <p className="apt-services-total">
                Total: {totalDuration} min · Est. {fmtMoney(totalPrice)}
              </p>
            )}
          </div>

          {/* Notes */}
          <div>
            <label className="apt-field-label" htmlFor="apt-notes">Notes <span style={{ textTransform: 'none', fontWeight: 400 }}>(optional)</span></label>
            <input
              id="apt-notes"
              className="apt-input"
              placeholder="e.g. prefers ammonia-free color"
              value={notes}
              onChange={e => setNotes(e.target.value)}
              maxLength={200}
            />
          </div>
        </div>

        <div className="apt-sheet-footer">
          <button className="btn btn-primary" style={{ width: '100%' }} disabled={!canSubmit} onClick={handleSubmit}>
            {submitting ? <Loader2 size={16} className="auth-spinner" /> : 'Confirm Booking'}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
