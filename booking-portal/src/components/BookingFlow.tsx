'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { addDays, dateLabels, formatDateLong, formatTime, todayInTimezone } from '@/lib/dates';
import { groupByCategory } from '@/lib/menu';
import { bestOffer } from '@/lib/offers';
import type {
  DayStatus,
  OfferRow,
  SalonExtras,
  SalonRow,
  ServiceRow,
  SlotRow,
} from '@/lib/types';

import DetailsSheet from './DetailsSheet';
import Confirmation from './Confirmation';
import OfferNote from './OfferNote';

/**
 * The booking wizard.
 *
 * UX decisions worth naming, because they are what makes this feel easy rather than
 * merely functional:
 *
 *  1. ONE SCROLLING SHEET, not a 4-step wizard. Nothing is hidden behind Next, so the
 *     customer can always see what they picked and change it without going backwards.
 *     Sections they cannot act on yet are dimmed rather than removed, so the shape of
 *     the task is visible from the start.
 *
 *  2. THE MENU IS GROUPED, as a printed salon menu is. Hair, Colour, Skin, Nails,
 *     Grooming — the owner files each service under one (migration 009), and a salon with
 *     forty services becomes readable instead of a wall. Services the owner has not filed
 *     yet fall under "More services" at the end rather than disappearing.
 *
 *  3. AUTO-ADVANCE BY SCROLL. Choosing a service scrolls the day strip into view;
 *     choosing a day scrolls to times. Momentum without taking control away.
 *
 *  4. TIMES GROUPED BY PART OF DAY. "Morning / Afternoon / Evening" is how people
 *     actually think about when they can get to a salon. A flat 20-slot grid is a
 *     database view, not a human one.
 *
 *  5. DURATION IS VISIBLE AND HONEST. The hint shows the real total, and the slot grid
 *     re-fetches when services change, because a 90-minute colour genuinely has fewer
 *     start times than a 15-minute trim. Surfacing that prevents the "why is my time
 *     gone?" confusion.
 *
 *  6. SCARCITY, ONLY WHEN TRUE. "1 left" appears only when remaining === 1. It is
 *     derived from real capacity, never a nudge.
 *
 *  7. THE OFFER IS SHOWN, NOT APPLIED. The amount recorded on the appointment is always
 *     the full price; the offer is held on the row for staff to apply at billing. Every
 *     line of copy about money therefore says "at the salon".
 */

type Props = {
  slug: string;
  branch: SalonRow;
  extras: SalonExtras | null;
  services: ServiceRow[];
  /** Offers this customer qualifies for, resolved server-side. */
  offers: OfferRow[];
  prefillPhone: string;
  /** Verified number remembered for this browser (30-day cookie), or ''. */
  rememberedPhone: string;
};

type Result = {
  referenceCode: string | null;
  needsApproval: boolean;
  /**
   * Whether the offer is really on the appointment, as read back from the row.
   *
   * The ticket shows the discount line only when this is true. An offer that expired while
   * the customer was choosing a time is dropped by create_booking(), and printing it
   * anyway would send them to the counter expecting a reduction nobody there has a record
   * of — the exact failure the show-and-hold design exists to prevent.
   */
  offerHeld: boolean;
  /**
   * The customer's manage link (migration 014), or null if minting it failed.
   *
   * Shown on the ticket as well as sent over WhatsApp: someone who realises straight away that
   * they picked the wrong day should not have to go and find the message first.
   */
  manageLink?: string | null;
  message: string | null;
};

const PARTS = [
  { label: 'Morning', from: 0, to: 12 * 60 },
  { label: 'Afternoon', from: 12 * 60, to: 17 * 60 },
  { label: 'Evening', from: 17 * 60, to: 24 * 60 },
] as const;

export default function BookingFlow({
  slug,
  branch,
  extras,
  services,
  offers,
  prefillPhone,
  rememberedPhone,
}: Props) {
  const timezone = extras?.timezone ?? 'Asia/Kolkata';
  const today = useMemo(() => todayInTimezone(timezone), [timezone]);

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [date, setDate] = useState<string>(today);
  const [time, setTime] = useState<string | null>(null);

  const [slots, setSlots] = useState<SlotRow[]>([]);
  const [dayStatus, setDayStatus] = useState<DayStatus | null>(null);
  const [loadingSlots, setLoadingSlots] = useState(false);
  /**
   * True when the availability request itself failed, as opposed to succeeding and
   * returning nothing.
   *
   * Kept apart from `slots` and `dayStatus` because an empty slot list has two completely
   * different meanings — "every place is taken" and "we could not find out" — and telling
   * a customer the salon is fully booked when the network dropped sends them somewhere
   * else for a haircut that was actually available.
   */
  const [slotsFailed, setSlotsFailed] = useState(false);
  /** Bumped by the retry button; it is in the availability effect's dependency list. */
  const [retry, setRetry] = useState(0);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  const daysRef = useRef<HTMLDivElement>(null);
  const timesRef = useRef<HTMLDivElement>(null);

  const chosen = useMemo(
    () => services.filter((s) => selectedIds.includes(s.id)),
    [services, selectedIds]
  );
  const totalMinutes = chosen.reduce((sum, s) => sum + s.duration_minutes, 0);
  const totalPrice = chosen.reduce((sum, s) => sum + Number(s.default_price), 0);

  /**
   * The single offer worth showing for this basket, recomputed as it changes.
   *
   * Not applied to any total — `held` is what staff will take off at the counter, and the
   * booking still records `totalPrice`.
   */
  const held = useMemo(() => bestOffer(offers, chosen), [offers, chosen]);

  /** Services inside the held offer's scope, for the hairline under their price. */
  const offeredIds = useMemo(() => {
    if (!held) return new Set<string>();
    if (held.offer.applies_to_all_services) return new Set(chosen.map((s) => s.id));
    return new Set(held.offer.service_ids);
  }, [held, chosen]);

  /** The menu, grouped as a printed menu is. Order comes from the database. */
  const groups = useMemo(() => groupByCategory(services), [services]);

  const days = useMemo(() => {
    const horizon = Math.min(branch.max_advance_days ?? 14, 21);
    return Array.from({ length: horizon }, (_, i) => addDays(today, i));
  }, [today, branch.max_advance_days]);

  /**
   * Fetch slots whenever the date or the total duration changes.
   *
   * With no services chosen there is nothing to fetch — and rather than clearing state
   * in the effect body (which causes a cascading re-render), the render path simply
   * ignores `slots` until `hasServices` is true. Derive, don't synchronise.
   */
  useEffect(() => {
    if (chosen.length === 0) return;

    const controller = new AbortController();
    // Entering the loading state as a fetch begins is the intended use of an effect —
    // it is an external-sync side effect, not derived state. The lint rule cannot tell
    // the two apart, so it is disabled for this line only.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoadingSlots(true);

    fetch('/api/availability', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        branchId: branch.branch_id,
        date,
        durationMinutes: totalMinutes || null,
      }),
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((data: { slots: ApiSlot[]; dayStatus: DayStatus | null }) => {
        setSlots(
          data.slots.map((s) => ({
            slot_time: s.time,
            slot_end_time: s.endTime,
            is_available: s.available,
            booked_count: 0,
            capacity: s.remaining,
            unavailable_reason: s.reason,
          }))
        );
        setDayStatus(data.dayStatus);
        setSlotsFailed(false);
      })
      .catch((err) => {
        if ((err as Error).name !== 'AbortError') {
          setSlots([]);
          setDayStatus(null);
          setSlotsFailed(true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingSlots(false);
      });

    return () => controller.abort();
  }, [slug, branch.branch_id, date, totalMinutes, chosen.length, retry]);

  const toggleService = useCallback(
    (id: string) => {
      setSelectedIds((prev) => {
        const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
        // Any change to duration invalidates the chosen time: a longer service may no
        // longer fit where a shorter one did.
        setTime(null);
        if (prev.length === 0 && next.length === 1) {
          // First pick — nudge them onward without hijacking the scroll position.
          requestAnimationFrame(() =>
            daysRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          );
        }
        return next;
      });
    },
    []
  );

  const pickDate = useCallback((d: string) => {
    setDate(d);
    setTime(null);
    requestAnimationFrame(() =>
      timesRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    );
  }, []);

  if (result) {
    return (
      <Confirmation
        salonName={branch.display_name || branch.org_name}
        whereLabel={buildWhereLabel(branch, extras)}
        date={date}
        time={time}
        services={chosen}
        totalPrice={totalPrice}
        // Gated on the row, not on what was on screen a moment ago: if create_booking()
        // dropped the offer, the ticket must show the full price.
        offerTitle={result.offerHeld ? (held?.offer.title ?? null) : null}
        offerAmount={result.offerHeld ? (held?.amount ?? 0) : 0}
        referenceCode={result.referenceCode}
        needsApproval={result.needsApproval}
        message={result.message}
        phone={branch.public_phone}
        mapsUrl={branch.google_maps_url}
        manageLink={result.manageLink ?? null}
      />
    );
  }

  const hasServices = chosen.length > 0;
  // Slots/dayStatus are only meaningful once services are chosen; with none selected the
  // last fetched values are stale, so treat them as absent rather than clearing state.
  const visibleSlots = hasServices ? slots : [];
  const visibleDayStatus = hasServices ? dayStatus : null;
  const availableSlots = visibleSlots.filter((s) => s.is_available);

  return (
    <>
      <div className="card card--lifted rise" style={{ '--i': 7 } as React.CSSProperties}>
        {/* ---------------- Services ---------------- */}
        <section className="section" aria-labelledby="h-services">
          <div className="section__head">
            <h2 className="section__title" id="h-services">
              Choose your services
            </h2>
            <span className="section__hint">
              {hasServices ? `${chosen.length} chosen · ${formatDuration(totalMinutes)}` : null}
            </span>
          </div>

          {services.length === 0 ? (
            <div className="notice notice--quiet">
              <span className="notice__title">No services listed yet</span>
              <p className="notice__text">
                This salon has not published its menu. Give them a call and they will book
                you in.
              </p>
            </div>
          ) : (
            <div className="menu">
              {groups.map((group) => (
                <div className="menu__group" key={group.key}>
                  {/* A single-group menu needs no heading: the section title above already
                      says what these are, and a lone "Hair" label would be noise. */}
                  {groups.length > 1 && <p className="menu__heading">{group.label}</p>}

                  {group.services.map((s) => {
                    const on = selectedIds.includes(s.id);
                    return (
                      <button
                        key={s.id}
                        type="button"
                        className="service"
                        aria-pressed={on}
                        onClick={() => toggleService(s.id)}
                      >
                        <span className="service__mark" aria-hidden="true">
                          ✓
                        </span>
                        <span className="service__body">
                          <span className="service__name">{s.name}</span>
                          <span className="service__duration">
                            {formatDuration(s.duration_minutes)}
                          </span>
                        </span>
                        <span
                          className={`service__price${
                            on && offeredIds.has(s.id) ? ' service__price--offered' : ''
                          }`}
                        >
                          {rupees(s.default_price)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}

          {held && (
            <div style={{ marginTop: '1.25rem' }}>
              <OfferNote
                offer={held.offer}
                amount={held.amount}
                chosen={chosen}
                rupees={rupees}
              />
            </div>
          )}
        </section>

        {/* ---------------- Day ---------------- */}
        <section
          className={`section${hasServices ? '' : ' section--waiting'}`}
          aria-labelledby="h-day"
          ref={daysRef}
        >
          <div className="section__head">
            <h2 className="section__title" id="h-day">
              Pick a day
            </h2>
            <span className="section__hint">Next {days.length} days</span>
          </div>

          <div className="days" role="group" aria-label="Choose a date">
            {days.map((d) => {
              const { weekday, dayOfMonth, month } = dateLabels(d);
              return (
                <button
                  key={d}
                  type="button"
                  className="day"
                  aria-pressed={date === d}
                  aria-label={formatDateLong(d)}
                  onClick={() => pickDate(d)}
                >
                  <span className="day__weekday">{weekday}</span>
                  <span className="day__date">{dayOfMonth}</span>
                  <span className="day__month">{month}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* ---------------- Time ---------------- */}
        <section
          className={`section${hasServices ? '' : ' section--waiting'}`}
          aria-labelledby="h-time"
          ref={timesRef}
        >
          <div className="section__head">
            <h2 className="section__title" id="h-time">
              Pick a time
            </h2>
            <span className="section__hint">
              {hasServices ? `${formatDuration(totalMinutes)} needed` : ''}
            </span>
          </div>

          <div aria-live="polite">
            {!hasServices ? (
              <p className="notice__text">
                Choose a service first and we will show the open times.
              </p>
            ) : loadingSlots ? (
              <div className="slots--loading" aria-label="Loading times">
                {Array.from({ length: 8 }, (_, i) => (
                  <div className="skeleton" key={i} />
                ))}
              </div>
            ) : slotsFailed ? (
              /* Not "fully booked" — we do not know. Offering the next day here would be
                 advice we cannot stand behind, so the action is to ask again. */
              <div className="notice notice--error">
                <span className="notice__title">Couldn’t load the times</span>
                <p className="notice__text">
                  The connection dropped before the open times came through. This is on us,
                  not on the salon — try again.
                </p>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  style={{ marginTop: '0.875rem' }}
                  onClick={() => setRetry((n) => n + 1)}
                >
                  Try again
                </button>
              </div>
            ) : availableSlots.length === 0 ? (
              <ClosedNotice status={visibleDayStatus} onNextDay={() => pickDate(addDays(date, 1))} />
            ) : (
              PARTS.map(({ label, from, to }) => {
                const inPart = visibleSlots.filter((s) => {
                  const mins = toMinutes(s.slot_time);
                  return mins >= from && mins < to;
                });
                if (inPart.length === 0) return null;

                return (
                  <div className="part" key={label}>
                    <p className="part__label">{label}</p>
                    <div className="slots" role="group" aria-label={`${label} times`}>
                      {inPart.map((s) => {
                        const scarce = s.is_available && s.capacity === 1;
                        return (
                          <button
                            key={s.slot_time}
                            type="button"
                            className="slot"
                            aria-pressed={time === s.slot_time}
                            disabled={!s.is_available}
                            aria-label={`${formatTime(s.slot_time)}${
                              !s.is_available
                                ? s.unavailable_reason === 'TOO_SOON'
                                  ? ', too soon to book'
                                  : ', fully booked'
                                : scarce
                                  ? ', one place left'
                                  : ''
                            }`}
                            onClick={() => setTime(s.slot_time)}
                          >
                            {formatTime(s.slot_time)}
                            {scarce && <span className="slot__scarce">1 left</span>}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>

      {/* ---------------- The stub ----------------
          The signature element. A card assembles itself here as the booking becomes real:
          the brass spine first, then the services, then the day and time, then the amount.
          On success this same object resolves into the ticket carrying the reference code.
          Each line is keyed so it re-animates only when its content actually changes. */}
      <div className="bar">
        <div className="bar__inner">
          <div className="stub">
            <div className="stub__line" key={stubServicesKey(chosen)}>
              {!hasServices
                ? 'Nothing chosen yet'
                : `${chosen.map((s) => s.name).join(' · ')}`}
            </div>
            <div className="stub__line" key={`${date}-${time ?? 'none'}`}>
              {!hasServices
                ? 'Pick a service to begin'
                : time
                  ? `${formatDateLong(date)}, ${formatTime(time)}`
                  : `${formatDateLong(date)} · pick a time`}
            </div>
            {hasServices && (
              <div className="stub__amount" key={`${totalPrice}-${held?.amount ?? 0}`}>
                {rupees(held ? totalPrice - held.amount : totalPrice)}
                {held && <span className="stub__was">{rupees(totalPrice)}</span>}
              </div>
            )}
          </div>
          <button
            type="button"
            className="btn btn--primary"
            disabled={!hasServices || !time}
            onClick={() => setSheetOpen(true)}
          >
            Continue
          </button>
        </div>
      </div>

      {sheetOpen && time && (
        <DetailsSheet
          slug={slug}
          branchId={branch.branch_id}
          salonName={branch.display_name || branch.org_name}
          date={date}
          time={time}
          services={chosen}
          totalPrice={totalPrice}
          offerTitle={held?.offer.title ?? null}
          offerAmount={held?.amount ?? 0}
          intendedOfferId={held?.offer.offer_id ?? null}
          requireOtp={branch.require_otp}
          cancellationPolicy={branch.cancellation_policy}
          prefillPhone={prefillPhone}
          rememberedPhone={rememberedPhone}
          onClose={() => setSheetOpen(false)}
          onBooked={(r) => {
            setSheetOpen(false);
            setResult(r);
          }}
        />
      )}
    </>
  );
}

/* ---------------- helpers ---------------- */

type ApiSlot = {
  time: string;
  endTime: string;
  available: boolean;
  reason: 'TOO_SOON' | 'FULL' | null;
  remaining: number;
};

/** Stable key for the stub's services line, so it animates on change and not on re-render. */
function stubServicesKey(chosen: { id: string }[]): string {
  return chosen.map((s) => s.id).join(',') || 'empty';
}

function toMinutes(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

export function rupees(n: number | string): string {
  return `₹${Number(n).toLocaleString('en-IN')}`;
}

/**
 * Build the "Where" line for the ticket and the calendar entry.
 *
 * Ordered by how useful each part is to someone travelling there. `branches.name` is
 * deliberately LAST and only used when it is not a generic internal label — for most
 * salons in this database it is literally "Main Branch", which is bookkeeping, not an
 * address. If we know nothing about the location we say so plainly rather than printing
 * a meaningless label.
 */
function buildWhereLabel(branch: SalonRow, extras: SalonExtras | null): string {
  const generic = new Set([
    'main branch',
    'main',
    'branch',
    'head office',
    'hq',
    'default',
    'primary',
    'store',
    'shop',
    'outlet',
  ]);

  const parts = [
    branch.address_line1,
    branch.landmark,
    extras?.locality,
    branch.city,
  ]
    .map((p) => p?.trim())
    .filter((p): p is string => Boolean(p));

  // De-duplicate: locality and city are often the same string for a small town.
  const seen = new Set<string>();
  const unique = parts.filter((p) => {
    const k = p.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  if (unique.length > 0) return unique.join(', ');

  const name = branch.branch_name?.trim();
  if (name && !generic.has(name.toLowerCase())) return name;

  return 'Address on request — call the salon';
}

/** "1 hr 30 min" reads better than "90 minutes" when a customer is budgeting time. */
export function formatDuration(mins: number): string {
  if (mins <= 0) return '—';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m} min`;
  if (m === 0) return `${h} hr`;
  return `${h} hr ${m} min`;
}

/**
 * Empty states carry direction, not mood. Each closure reason gets its own copy and,
 * where useful, a way forward.
 */
function ClosedNotice({
  status,
  onNextDay,
}: {
  status: DayStatus | null;
  onNextDay: () => void;
}) {
  const map: Record<string, { title: string; text: string }> = {
    WEEKLY_OFF: {
      title: 'Closed on this day',
      text: 'This is the salon’s weekly day off. Try another date.',
    },
    HOLIDAY: {
      title: 'Closed for a holiday',
      text: status?.public_message ?? 'The salon is shut on this date.',
    },
    PAUSED: {
      title: 'Bookings paused',
      text: status?.public_message ?? 'The salon has paused online bookings for now.',
    },
    CLOSED_TEMPORARILY: {
      title: 'Temporarily closed',
      text: status?.public_message ?? 'The salon is closed for a short while.',
    },
    CLOSED_PERMANENTLY: {
      title: 'Permanently closed',
      text: 'This salon has closed for good.',
    },
    BOOKING_DISABLED: {
      title: 'Online booking is off',
      text: 'Please call the salon to book an appointment.',
    },
    TOO_FAR_AHEAD: {
      title: 'Too far ahead',
      text: status?.public_message ?? 'Pick a nearer date.',
    },
    PAST_DATE: { title: 'That day has passed', text: 'Choose an upcoming date.' },
  };

  const copy = status && map[status.status_code];
  const isFull = !status || status.status_code === 'OPEN';

  return (
    <div className="notice">
      <span className="notice__title">{isFull ? 'Fully booked' : copy?.title}</span>
      <p className="notice__text">
        {isFull
          ? 'Every place is taken on this day. The next day usually has room.'
          : copy?.text}
      </p>
      {(isFull || status?.status_code === 'WEEKLY_OFF' || status?.status_code === 'HOLIDAY') && (
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          style={{ marginTop: '0.875rem' }}
          onClick={onNextDay}
        >
          Try the next day
        </button>
      )}
    </div>
  );
}
