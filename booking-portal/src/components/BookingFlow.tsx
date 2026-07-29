'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { addDays, dateLabels, formatDateLong, formatTime, todayInTimezone } from '@/lib/dates';
import type { DayStatus, SalonExtras, SalonRow, ServiceRow, SlotRow } from '@/lib/types';

import DetailsSheet from './DetailsSheet';
import Confirmation from './Confirmation';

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
 *  2. AUTO-ADVANCE BY SCROLL. Choosing a service scrolls the day strip into view;
 *     choosing a day scrolls to times. Momentum without taking control away.
 *
 *  3. TIMES GROUPED BY PART OF DAY. "Morning / Afternoon / Evening" is how people
 *     actually think about when they can get to a salon. A flat 20-slot grid is a
 *     database view, not a human one.
 *
 *  4. DURATION IS VISIBLE AND HONEST. The hint shows the real total, and the slot grid
 *     re-fetches when services change, because a 90-minute colour genuinely has fewer
 *     start times than a 15-minute trim. Surfacing that prevents the "why is my time
 *     gone?" confusion.
 *
 *  5. SCARCITY, ONLY WHEN TRUE. "1 left" appears only when remaining === 1. It is
 *     derived from real capacity, never a nudge.
 */

type Props = {
  slug: string;
  branch: SalonRow;
  extras: SalonExtras | null;
  services: ServiceRow[];
  prefillPhone: string;
  /** Verified number remembered for this browser (30-day cookie), or ''. */
  rememberedPhone: string;
};

type Result = {
  referenceCode: string | null;
  needsApproval: boolean;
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
      })
      .catch((err) => {
        if ((err as Error).name !== 'AbortError') {
          setSlots([]);
          setDayStatus(null);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingSlots(false);
      });

    return () => controller.abort();
  }, [slug, branch.branch_id, date, totalMinutes, chosen.length]);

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
        referenceCode={result.referenceCode}
        needsApproval={result.needsApproval}
        message={result.message}
        phone={branch.public_phone}
        mapsUrl={branch.google_maps_url}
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
      <div className="sheet">
        {/* ---------------- Services ---------------- */}
        <section className="block" aria-labelledby="h-services">
          <div className="block__head">
            <h2 className="block__title" id="h-services">
              Choose your services
            </h2>
            <span className="block__hint">
              {hasServices ? `${chosen.length} chosen · ${formatDuration(totalMinutes)}` : 'None yet'}
            </span>
          </div>

          {services.length === 0 ? (
            <div className="notice notice--quiet">
              <span className="notice__glyph" aria-hidden="true">
                ✻
              </span>
              <div>
                <span className="notice__title">No services listed yet</span>
                <p className="notice__text">
                  This salon has not published its menu. Please call to book.
                </p>
              </div>
            </div>
          ) : (
            <div className="services">
              {services.map((s) => {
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
                    <span className="service__price">{rupees(s.default_price)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* ---------------- Day ---------------- */}
        <section
          className={`block${hasServices ? '' : ' block--waiting'}`}
          aria-labelledby="h-day"
          ref={daysRef}
        >
          <div className="block__head">
            <h2 className="block__title" id="h-day">
              Pick a day
            </h2>
            <span className="block__hint">Next {days.length} days</span>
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
          className={`block${hasServices ? '' : ' block--waiting'}`}
          aria-labelledby="h-time"
          ref={timesRef}
        >
          <div className="block__head">
            <h2 className="block__title" id="h-time">
              Pick a time
            </h2>
            <span className="block__hint">
              {hasServices ? `${formatDuration(totalMinutes)} needed` : ''}
            </span>
          </div>

          <div aria-live="polite">
            {!hasServices ? (
              <p className="notice__text" style={{ color: 'var(--muted)' }}>
                Choose a service first and we will show the open times.
              </p>
            ) : loadingSlots ? (
              <div className="slots--loading" aria-label="Loading times">
                {Array.from({ length: 8 }, (_, i) => (
                  <div className="skeleton" key={i} />
                ))}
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

      {/* ---------------- Sticky summary ---------------- */}
      <div className="bar">
        <div className="bar__inner">
          <div className="bar__info">
            <div className="bar__when">
              {!hasServices
                ? 'Choose services to begin'
                : time
                  ? `${formatDateLong(date)} at ${formatTime(time)}`
                  : `${formatDateLong(date)} · pick a time`}
            </div>
            <div className="bar__amount">{rupees(totalPrice)}</div>
          </div>
          <button
            type="button"
            className="btn btn--primary"
            disabled={!hasServices || !time}
            onClick={() => setSheetOpen(true)}
          >
            Book now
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
      <span className="notice__glyph" aria-hidden="true">
        ✻
      </span>
      <div>
        <span className="notice__title">{isFull ? 'Fully booked' : copy?.title}</span>
        <p className="notice__text">
          {isFull
            ? 'Every place is taken on this day. The next day usually has room.'
            : copy?.text}
        </p>
        {(isFull || status?.status_code === 'WEEKLY_OFF' || status?.status_code === 'HOLIDAY') && (
          <button
            type="button"
            className="btn btn--ghost"
            style={{ marginTop: '0.875rem', padding: '0.5rem 1rem', fontSize: '0.875rem' }}
            onClick={onNextDay}
          >
            Try the next day
          </button>
        )}
      </div>
    </div>
  );
}
