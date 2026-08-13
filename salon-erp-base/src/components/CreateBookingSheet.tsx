import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Search, Loader2, CalendarDays, Sparkles, Check, Undo2 } from 'lucide-react';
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
import {
  fetchRecallContext,
  describeInterval,
  DEFAULT_RECALL_DAYS,
  type RecallContext,
} from '../services/customerService';
import { sendBookingConfirmation } from '../services/whatsappService';
import {
  rebookAiConfigured,
  suggestNextVisit,
  type NextVisitSuggestion,
} from '../services/rebookAiService';
import {
  dateHeadlineParts,
  formatTimeLabel,
  shortDateLabel,
  todayPlus,
  todayString,
} from '../lib/dates';
import '../pages/appointments.css';
import '../pages/auth/auth.css';

interface Props {
  initialDate: string; // YYYY-MM-DD
  initialTime: string | null; // HH:MM:SS, pre-filled from tapping an empty slot
  onClose: () => void;
  onCreated: () => void;
  /**
   * Rebooking a known customer — the "second sitting" case, opened right after checkout.
   *
   * When set, the sheet loads that customer's recall context and opens already filled in: the
   * services from their last visit pre-selected, and the date moved to their own usual interval.
   * The stylist corrects a proposal instead of retyping a client's history with them watching.
   *
   * Absent for the ordinary "New Booking" path, which stays a blank form.
   */
  rebookCustomer?: { id: string; phone: string; name: string | null };
}

function fmtMoney(n: number) {
  return '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 0 });
}

/**
 * "in 6 weeks" — how far out the suggested date is, in the words a salon uses.
 *
 * Weeks past a fortnight for the same reason describeInterval() gives in customerService.ts:
 * "in 43 days" implies a precision the suggestion does not have, and nobody says it out loud.
 */
function intervalLabel(days: number): string {
  if (days <= 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days < 14) return `in ${days} days`;
  return `in ${Math.round(days / 7)} weeks`;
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

export default function CreateBookingSheet({
  initialDate,
  initialTime,
  onClose,
  onCreated,
  rebookCustomer,
}: Props) {
  const { workspace } = useAuth();
  const { showToast } = useToast();

  const [date, setDate] = useState(initialDate);
  const [time, setTime] = useState<string | null>(initialTime);

  // Pre-identified when rebooking: the customer is already known, so the search UI is replaced
  // by a fixed card rather than asking a stylist to look up someone they just served.
  const [phone, setPhone] = useState(rebookCustomer?.phone ?? '');
  const [customerName, setCustomerName] = useState(rebookCustomer?.name ?? '');
  const [matches, setMatches] = useState<CustomerMatch[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<CustomerMatch | null>(
    rebookCustomer
      ? { id: rebookCustomer.id, full_name: rebookCustomer.name, phone_number: rebookCustomer.phone }
      : null
  );
  const [searching, setSearching] = useState(false);

  /** Their history and the prefill derived from it. Null until loaded, or if the read fails. */
  const [recall, setRecall] = useState<RecallContext | null>(null);
  const [loadingRecall, setLoadingRecall] = useState(Boolean(rebookCustomer));

  /**
   * The AI suggestion, which is a strictly optional layer on top of everything above.
   *
   * 'idle' → 'thinking' → 'proposed' → 'applied', with 'failed' reachable from 'thinking' and
   * looping back to the trigger. Modelled as one phase rather than a set of booleans because the
   * states are genuinely exclusive and a `thinking && proposed` combination has no rendering.
   */
  const [aiPhase, setAiPhase] = useState<'idle' | 'thinking' | 'proposed' | 'applied' | 'failed'>('idle');
  const [proposal, setProposal] = useState<NextVisitSuggestion | null>(null);
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  /** What the form held before "Use this", so Undo restores it rather than blanking the sheet. */
  const undoRef = useRef<{ date: string; time: string | null; serviceIds: string[] } | null>(null);
  const aiAbortRef = useRef<AbortController | null>(null);

  const [catalog, setCatalog] = useState<CatalogService[]>([]);
  const [selectedServiceIds, setSelectedServiceIds] = useState<string[]>([]);
  const [notes, setNotes] = useState('');

  const [slots, setSlots] = useState<AvailabilitySlot[]>([]);
  /** The date `slots` was fetched for, so a stale grid is never mistaken for the current one. */
  const [slotsDate, setSlotsDate] = useState<string | null>(null);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const dateStrip = useMemo(() => buildDateStrip(), []);

  /** True when the chosen date is outside the 7-day strip, so the calendar chip owns it. */
  const isCustomDate = useMemo(
    () => !dateStrip.some(d => d.value === date),
    [dateStrip, date]
  );

  /**
   * The selection, resolved against the live catalog.
   *
   * This intersection is also what makes the rebooking prefill safe. The prefill and the catalog
   * fetch race, and the prefill can land first — so `selectedServiceIds` may briefly hold an id
   * the catalog hasn't loaded, or one the salon has since retired. Deriving here means such an id
   * simply doesn't resolve: it can't show as a chip, can't affect the duration or total, and
   * can't be submitted. Nothing to reconcile, because the shown state and the submitted state are
   * the same computation.
   */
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

  /**
   * Rebooking prefill: their usual services, at their usual interval.
   *
   * Runs once per customer, and only for the rebook path.
   *
   * Two deliberate restraints:
   *
   * 1. It never overrides `initialTime`. If the caller opened this on a specific slot, that was
   *    an explicit choice and the suggestion must not move it.
   * 2. It sets the date from the suggested interval, but leaves the TIME unset. Picking a time
   *    needs the slot grid for the new date, and quietly selecting one the stylist didn't look
   *    at is how a booking lands at 9am for someone who always comes after work.
   *
   * A failed read is not an error state here — the sheet just stays a blank form, which is
   * exactly what it was before this feature existed.
   */
  useEffect(() => {
    if (!rebookCustomer?.id) return;
    let active = true;

    fetchRecallContext(rebookCustomer.id)
      .then(ctx => {
        if (!active || !ctx) return;
        setRecall(ctx);

        // Only services the branch's live catalog still offers. The RPC already filters
        // inactive/product/custom lines, but the catalog is the source of truth for what this
        // sheet can actually submit — and it may still be loading, hence the effect below.
        setSelectedServiceIds(ctx.suggestedServices.map(s => s.id));

        if (!initialTime) {
          const days = ctx.suggestedDays ?? DEFAULT_RECALL_DAYS;
          setDate(todayPlus(Math.min(days, STAFF_BOOKING_HORIZON_DAYS)));
          setTime(null);
        }
      })
      .finally(() => { if (active) setLoadingRecall(false); });

    return () => { active = false; };
  }, [rebookCustomer?.id, initialTime]);

  // Re-fetch availability whenever the date or the selected duration changes.
  useEffect(() => {
    if (!workspace?.branchId) return;
    let active = true;
    setLoadingSlots(true);
    fetchAvailability(workspace.branchId, date, totalDuration)
      .then(rows => {
        if (!active) return;
        setSlots(rows);
        // Which date these rows describe. Needed because `slots` outlives a date change by a
        // render or two — long enough for anything comparing a chosen time against the grid to
        // read yesterday's answer and act on it. See `appliedSlotGone`.
        setSlotsDate(date);
      })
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

  // ── The suggestion ────────────────────────────────────────────────────────────────────────
  //
  // Offered only on the rebook path, and only when there is a backend to ask. An APPRENTICE is
  // excluded because create_staff_booking() refuses them (migration 019) — a proposal nobody can
  // act on is worse than no button, and the endpoint would refuse it anyway. Both halves of the
  // check exist: this hides the button, the server enforces the rule.
  const canSuggest = Boolean(
    rebookCustomer?.id &&
    rebookAiConfigured() &&
    workspace?.role &&
    workspace.role !== 'APPRENTICE'
  );

  /** Abandon an in-flight suggestion if the sheet closes mid-request. */
  useEffect(() => () => aiAbortRef.current?.abort(), []);

  async function handleSuggest() {
    if (!rebookCustomer?.id || aiPhase === 'thinking') return;

    aiAbortRef.current?.abort();
    const controller = new AbortController();
    aiAbortRef.current = controller;

    setAiPhase('thinking');
    setAiMessage(null);

    const result = await suggestNextVisit({
      customerId: rebookCustomer.id,
      branchId: workspace?.branchId ?? null,
      signal: controller.signal,
    });

    // A superseded or cancelled request must not write over a newer one's answer.
    if (controller.signal.aborted) return;

    if (!result.ok) {
      // Deliberately NOT a toast. The deterministic prefill is already filled in below, so
      // nothing was lost and nothing is blocked — a red toast would claim otherwise. The
      // server's own sentence goes under the button, where the person who tapped it is looking.
      setAiPhase('failed');
      setAiMessage(result.message);
      return;
    }

    setProposal(result.suggestion);
    setAiPhase('proposed');
  }

  /**
   * One tap fills the form. Nothing is booked.
   *
   * The suggestion carries 'HH:MM' and the slot grid speaks 'HH:MM:SS', so the seconds are added
   * here — without them the applied time would never match a chip, and the stylist would see an
   * empty Time row above a booking that nonetheless had a time in it.
   */
  function applyProposal() {
    if (!proposal) return;
    undoRef.current = { date, time, serviceIds: selectedServiceIds };
    setDate(proposal.date);
    setSelectedServiceIds(proposal.serviceIds);
    setTime(proposal.time ? `${proposal.time}:00` : null);
    setAiPhase('applied');
  }

  function undoProposal() {
    const previous = undoRef.current;
    if (previous) {
      setDate(previous.date);
      setTime(previous.time);
      setSelectedServiceIds(previous.serviceIds);
    }
    setAiPhase('proposed');
  }

  /**
   * The applied slot, re-checked against the grid that loaded for the applied date.
   *
   * Availability was read on the server a second or two earlier, and a walk-in taking that slot
   * from another till in between is an ordinary Saturday. Catching it here turns "Confirm Booking
   * → that time was just taken" into one more tap on the time row, before anything is committed.
   *
   * DERIVED, not stored. An effect that cleared `time` would fire on the render between `setDate`
   * and the availability refetch — when `slots` still describes the previous date — and flash
   * "that time was just taken" at a slot that was never gone. Hence the `slotsDate === date`
   * guard: only a grid that belongs to the current date can contradict the current time.
   *
   * Compared on minutes only, because the RPC speaks 'HH:MM:SS' and the suggestion carried 'HH:MM'.
   */
  const appliedSlotGone = Boolean(
    aiPhase === 'applied' &&
    time &&
    !loadingSlots &&
    slotsDate === date &&
    !slots.some(s => s.is_available && s.slot_time.slice(0, 5) === time.slice(0, 5))
  );

  /** Services the proposal names, resolved against the live catalog — same intersection, same
   *  reason, as `selectedServices`: an id the catalog does not have cannot be shown or submitted. */
  const proposedServices = useMemo(
    () => (proposal ? catalog.filter(s => proposal.serviceIds.includes(s.id)) : []),
    [catalog, proposal]
  );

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
  // `!appliedSlotGone` blocks the one case where `time` is set but is known to be unbookable: a
  // suggested slot that filled between the server proposing it and the grid reloading. Without it
  // the sheet would happily submit a time it is already showing as unavailable.
  const canSubmit = cleanPhone.length >= 10 && Boolean(time) && !appliedSlotGone && !submitting;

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

      // Tell the customer NOW, in the same breath as making the booking.
      //
      // This is the whole reason the on-the-spot flow works. They agreed to this date seconds
      // ago with the stylist, so the message reads as a receipt for something they just did. A
      // confirmation that arrives days later reads as the salon booking them unprompted.
      //
      // Fire-and-forget: the appointment is already committed, and a wallet or network failure
      // must not make a successful booking look failed. From here the existing reminder
      // scheduler (migration 012) owns the pre-visit nudge — there is no separate recall flow.
      if (result.appointmentId) {
        sendBookingConfirmation({
          appointmentId: result.appointmentId,
          salonName: workspace?.orgName ?? null,
          customerName: customerName.trim() || null,
          date,
          startTime: time,
          services: selectedServices.map(s => s.name),
          referenceCode: result.referenceCode,
          branchId: workspace.branchId,
        });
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
          <span className="apt-sheet-title">{rebookCustomer ? 'Book Next Visit' : 'New Booking'}</span>
          <button className="apt-sheet-close" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>

        <div className="apt-sheet-body">
          {/* Client */}
          {rebookCustomer ? (
            /*
              Rebooking: the customer is already known, so searching for them would be asking a
              stylist to look up the person they just finished serving. A fixed card instead,
              carrying the one thing that makes the prefilled date judgeable — their own rhythm.
            */
            <div>
              <label className="apt-field-label">Client</label>
              <div className="apt-rebook-card">
                <div className="apt-rebook-identity">
                  <span className="apt-rebook-name">{rebookCustomer.name || 'Walk-in client'}</span>
                  <span className="apt-rebook-meta">
                    {loadingRecall
                      ? 'Reading visit history…'
                      : recall
                        ? `${recall.visitCount} ${recall.visitCount === 1 ? 'visit' : 'visits'} · ${describeInterval(recall)}`
                        : rebookCustomer.phone}
                  </span>
                </div>
              </div>

              {/*
                What they had last time, so the pre-selected chips below are checkable against
                something rather than taken on trust.
              */}
              {recall && recall.recentVisits.length > 0 && (
                <div className="apt-rebook-history">
                  {recall.recentVisits.slice(0, 3).map(v => (
                    <div key={v.date} className="apt-rebook-history-row">
                      <span className="apt-rebook-history-date">{shortDateLabel(v.date)}</span>
                      <span className="apt-rebook-history-items">
                        {v.items.length ? v.items.join(', ') : '—'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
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
          )}

          {/*
            The suggestion.

            Sits between "who" and "when" because that is the reading order it short-circuits: a
            stylist who taps it never reads the three field labels below it. Everything under it
            stays exactly as it was and keeps working, which is what lets this whole block fail
            without consequence.

            aria-live so the proposal is announced when it arrives rather than appearing silently
            for anyone not watching this part of the screen.
          */}
          {canSuggest && (
            <div className="apt-ai" aria-live="polite">
              {(aiPhase === 'idle' || aiPhase === 'failed') && (
                <>
                  <button
                    type="button"
                    className="apt-ai-trigger"
                    onClick={handleSuggest}
                    disabled={loadingRecall}
                  >
                    <Sparkles size={18} aria-hidden="true" />
                    <span>
                      {aiPhase === 'failed' ? 'Try the suggestion again' : 'Suggest their next visit'}
                    </span>
                  </button>
                  {aiPhase === 'failed' && aiMessage && (
                    <p className="apt-ai-note">{aiMessage}</p>
                  )}
                </>
              )}

              {aiPhase === 'thinking' && (
                /*
                  Not a bare spinner. It names what is being read, which is both more reassuring
                  and more honest about why it takes a moment — and it is the sentence that makes
                  the wait feel like work rather than lag.
                */
                <div className="apt-ai-trigger apt-ai-trigger-busy" role="status">
                  <Loader2 size={18} className="auth-spinner" aria-hidden="true" />
                  <span>Reading their visit history…</span>
                </div>
              )}

              {aiPhase === 'proposed' && proposal && (
                <div className="apt-ai-card">
                  <div className="apt-ai-card-head">
                    <span className="apt-ai-badge">
                      {/*
                        The badge says what KIND of answer this is; the provenance next to it says
                        what it was worked out from. Two jobs, two elements — the first draft had
                        both saying "from…" ("From their visits · From today's visit"), which read
                        as one sentence stuttering.

                        'USUAL' rather than 'HISTORY' or 'FROM HISTORY': the model was unreachable
                        or said nothing usable, so this is the same arithmetic the sheet already
                        had — their usual services at their usual gap. Saying "Suggested" here
                        would claim a judgement nobody made, and a stylist could not tell.
                      */}
                      {proposal.source === 'AI' ? (
                        <><Sparkles size={11} aria-hidden="true" /> Suggested</>
                      ) : (
                        <>Usual</>
                      )}
                    </span>
                    <span className="apt-ai-provenance">
                      {/*
                        This line is the confidence rating, in words somebody can act on. The
                        server's own HIGH/MEDIUM/LOW-shaped judgement is deliberately not shown:
                        "LOW" tells a stylist nothing they can do anything with, "Today's visit
                        only" tells them exactly how much weight to give it.
                      */}
                      {proposal.visitCount > 1
                        ? `${proposal.visitCount} visits`
                        : 'Today’s visit only'}
                    </span>
                    <button
                      type="button"
                      className="apt-ai-dismiss"
                      onClick={() => setAiPhase('idle')}
                      aria-label="Dismiss suggestion"
                    >
                      <X size={14} />
                    </button>
                  </div>

                  {/*
                    WHEN, then WHAT, then WHY — in descending type size, so the order holds even
                    for somebody who only looks at the biggest thing on the card. The date is the
                    one figure that has to survive a glance across a counter.
                  */}
                  <p className="apt-ai-weekday">{dateHeadlineParts(proposal.date).weekday}</p>
                  <p className="apt-ai-when">
                    {dateHeadlineParts(proposal.date).dayMonth}
                    {proposal.time && (
                      <>
                        <span className="apt-ai-when-dot">·</span>
                        {formatTimeLabel(proposal.time)}
                      </>
                    )}
                  </p>
                  <p className="apt-ai-interval">
                    {intervalLabel(proposal.intervalDays)}
                    {!proposal.time && ' · no slots left that day, pick a time below'}
                  </p>

                  {proposedServices.length > 0 && (
                    <>
                      {/*
                        Plain text, not chips. A chip that cannot be tapped is a lie about what is
                        interactive — the real, tappable chips are in the Services row below, and
                        "Use this" is what selects them.
                      */}
                      <p className="apt-ai-what">
                        {proposedServices.map(s => s.name).join(' · ')}
                      </p>
                      <p className="apt-ai-meta">
                        {proposal.durationMinutes} min · Est.{' '}
                        {fmtMoney(proposedServices.reduce((sum, s) => sum + (s.default_price ?? 0), 0))}
                      </p>
                    </>
                  )}

                  {proposal.reason && <p className="apt-ai-reason">{proposal.reason}</p>}

                  <button type="button" className="apt-ai-apply" onClick={applyProposal}>
                    <Check size={16} aria-hidden="true" /> Use this
                  </button>
                </div>
              )}

              {aiPhase === 'applied' && proposal && (
                /*
                  Collapsed to one line once applied. On a phone the card would otherwise sit
                  there occupying the screen above the fields it has already filled — and the
                  stylist's attention belongs on Confirm Booking by this point. What stays is the
                  provenance, so the reason is still readable at the moment of committing.
                */
                <div className={`apt-ai-receipt${appliedSlotGone ? ' apt-ai-receipt-stale' : ''}`}>
                  <div className="apt-ai-receipt-line">
                    <Check size={14} aria-hidden="true" />
                    <span className="apt-ai-receipt-text">
                      {appliedSlotGone
                        ? 'That time was just taken'
                        : `${dateHeadlineParts(proposal.date).dayMonth}${
                            time ? `, ${formatTimeLabel(time)}` : ''
                          }`}
                    </span>
                    <button type="button" className="apt-ai-undo" onClick={undoProposal}>
                      <Undo2 size={13} aria-hidden="true" /> Undo
                    </button>
                  </div>
                  <p className="apt-ai-receipt-reason">
                    {appliedSlotGone
                      ? 'Pick another time below — the date is still set.'
                      : proposal.reason}
                  </p>
                </div>
              )}
            </div>
          )}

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
            <label className="apt-field-label">
              Services
              {/*
                Says WHERE the pre-selection came from. Without this the chips look like the
                stylist's own earlier taps, so a wrong one gets confirmed instead of corrected.
              */}
              {recall && recall.suggestedServices.length > 0 && (
                <span className="apt-field-note"> · from their last visit — edit as needed</span>
              )}
            </label>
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
