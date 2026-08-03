import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { fetchAppointmentQueue, type QueuedAppointment } from '../services/bookingService';

/**
 * The overdue-booking prompt queue.
 *
 * ============================================================================
 * WHY THIS IS A HOOK AND NOT A PANEL ON THE BOOKINGS PAGE
 * ============================================================================
 * The first attempt at this put an attention band at the top of the Bookings tab. That was
 * wrong, and the reason is worth writing down: `activeTab` defaults to 'home', so the band
 * lived on a tab the user opens least. It required them to already be looking at the thing
 * that tells them to look. A notification that only fires while you're watching it isn't a
 * notification — it's a report.
 *
 * So the prompt is app-level: it comes to them, wherever they are in the dashboard.
 *
 * ============================================================================
 * WHY NOTHING IS EVER AUTO-RESOLVED
 * ============================================================================
 * The alternative design — sweep old bookings to NO_SHOW on a timer — was rejected outright.
 * An unresolved booking is HONESTLY UNKNOWN; an auto-set NO_SHOW is CONFIDENTLY WRONG, and
 * the wrong case is expensive: the customer came, was billed through the walk-in flow, and
 * the record now says they never showed. No-show rate is something an owner will use to
 * charge deposits and chase repeat offenders, so every one of them has to be a human's
 * assertion.
 *
 * This hook therefore never writes anything. It only ever ASKS, and it keeps asking — with
 * escalating prominence — until a person answers. Snooze state lives in localStorage because
 * "I've seen this, ask me in ten minutes" is a UI preference about one device, not a business
 * fact about the booking.
 */

/** How long "Not yet" defers a prompt. */
const SNOOZE_MS = 10 * 60 * 1000;

/** Defers before the prompt escalates from amber to red. */
const ESCALATE_AFTER_DEFERS = 3;

const STORAGE_KEY = 'hv_arrival_snooze_v1';

/** Poll cadence. Urgency is clock-derived, so no row changes when a booking goes overdue —
 *  a realtime subscription can never notice it and a timer is the only thing that can. */
const POLL_MS = 60_000;

interface SnoozeRecord {
  /** Epoch ms until which this booking's prompt is hidden. */
  until: number;
  /** How many times "Not yet" has been tapped — drives escalation. */
  defers: number;
}

type SnoozeMap = Record<string, SnoozeRecord>;

function readSnoozes(): SnoozeMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as SnoozeMap;
    // Drop anything long expired so this can't grow forever on a shared till device.
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    return Object.fromEntries(
      Object.entries(parsed).filter(([, v]) => v && typeof v.until === 'number' && v.until > cutoff)
    );
  } catch {
    // A corrupt or unavailable store must not break the prompt — it just means nothing is
    // snoozed, which fails in the safe direction (we ask again).
    return {};
  }
}

function writeSnoozes(map: SnoozeMap) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* private mode / quota — the prompt still works, it just won't remember the defer */
  }
}

export interface ArrivalPrompt {
  appointment: QueuedAppointment;
  /** True once deferred enough times to warrant red rather than amber. */
  escalated: boolean;
  defers: number;
}

export function useArrivalPrompts() {
  const { workspace } = useAuth();
  const [queue, setQueue] = useState<QueuedAppointment[]>([]);
  const [snoozes, setSnoozes] = useState<SnoozeMap>(() => readSnoozes());
  // Sampled in the timer below rather than read during render: Date.now() is impure, so
  // calling it inside useMemo makes the result depend on when React happens to re-render.
  // Held in state instead, so an expired snooze reappears on a tick we control.
  const [now, setNow] = useState(() => Date.now());

  const branchId = workspace?.branchId;

  const refresh = useCallback(async () => {
    if (!branchId) return;
    try {
      // Only need the recent past and today — a prompt is about someone who should be here
      // now, so the 14-day horizon the Bookings page uses would be wasted rows.
      const rows = await fetchAppointmentQueue(branchId, { overdueDays: 2, horizonDays: 1 });
      setQueue(rows);
    } catch (err) {
      // Silent: this is an ambient prompt, and a toast on every failed poll would be worse
      // than the missing prompt. Degrades to the notification centre, which the sweep feeds.
      console.warn('[useArrivalPrompts] queue unavailable', err);
    }
  }, [branchId]);

  useEffect(() => { refresh(); }, [refresh]);

  useEffect(() => {
    const t = setInterval(() => {
      setNow(Date.now());
      refresh();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);

  // A booking resolved on another device (or by the customer cancelling online) should stop
  // being asked about here too.
  useEffect(() => {
    if (!branchId) return;
    const sub = supabase
      .channel(`arrival-prompts-${branchId}`)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'appointments',
        filter: `branch_id=eq.${branchId}`,
      }, () => { refresh(); })
      .subscribe();
    return () => { supabase.removeChannel(sub); };
  }, [branchId, refresh]);

  const prompts = useMemo<ArrivalPrompt[]>(() => {
    return queue
      .filter(a => a.urgency === 'OVERDUE')
      .filter(a => {
        const snooze = snoozes[a.id];
        return !snooze || snooze.until <= now;
      })
      // Longest-waiting first: if two customers are unaccounted for, the one who has been
      // waiting 40 minutes matters more than the one at 16.
      .sort((a, b) => a.minutes_until - b.minutes_until)
      .map(a => {
        const defers = snoozes[a.id]?.defers ?? 0;
        return { appointment: a, escalated: defers >= ESCALATE_AFTER_DEFERS, defers };
      });
  }, [queue, snoozes, now]);

  /** "Not yet" — defer this one prompt and count the defer. Writes nothing to the database. */
  const defer = useCallback((appointmentId: string) => {
    setSnoozes(prev => {
      const defers = (prev[appointmentId]?.defers ?? 0) + 1;
      const next = { ...prev, [appointmentId]: { until: Date.now() + SNOOZE_MS, defers } };
      writeSnoozes(next);
      return next;
    });
  }, []);

  /** Forget a booking's snooze once it's genuinely resolved, so the map doesn't accrete. */
  const clearSnooze = useCallback((appointmentId: string) => {
    setSnoozes(prev => {
      if (!prev[appointmentId]) return prev;
      const next = { ...prev };
      delete next[appointmentId];
      writeSnoozes(next);
      return next;
    });
  }, []);

  return { prompts, refresh, defer, clearSnooze };
}
