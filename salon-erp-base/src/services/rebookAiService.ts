/**
 * Client for the "Suggest their next visit" endpoint (gemini-orchestrator /api/ai/rebook/suggest).
 *
 * Deliberately its own module rather than another function in aiService.ts. That file is the
 * Copilot's client — chat threads, message parts, attachments, session ids — and this shares
 * exactly two things with it: the base URL and how a token is read. Everything else about it
 * (one request, one answer, no thread) would have to be explained as an exception inside it.
 *
 * WHAT MAKES THIS SAFE TO CALL FROM A CHECKOUT SCREEN
 *
 * Nothing here is load-bearing. The booking sheet already has an answer on screen from
 * get_recall_context() before this is called (customerService.ts fetchRecallContext), so this
 * function is allowed to fail, time out, or be unreachable, and the sheet keeps working. That is
 * why it resolves to a discriminated result instead of throwing: a rejected promise in the middle
 * of a checkout is an error boundary waiting to happen, and there is no error worth showing —
 * the fallback is already visible.
 *
 * The server is the one that decides who may ask. It admits OWNER, MANAGER and STAFF — the same
 * three roles create_staff_booking() accepts — and refuses APPRENTICE, so the UI's job is only to
 * avoid offering a button that would be refused.
 */

import { supabase } from '../lib/supabase';

const RAW_BASE = import.meta.env.VITE_ORCHESTRATOR_URL as string | undefined;

/** True when there is a backend to ask at all. The button should not render otherwise. */
export function rebookAiConfigured(): boolean {
  return Boolean(RAW_BASE);
}

/**
 * What the endpoint proposes. Field names match the server's response verbatim.
 *
 * `source` is the honest label, not decoration:
 *   'AI'      — the model chose these services and this interval, and `reason` is its sentence.
 *   'HISTORY' — the model was unavailable, said nothing usable, or proposed services this branch
 *               cannot sell, so this is the same arithmetic the sheet already had. Shown
 *               differently, because "we worked this out from their visits" and "the model
 *               reckons" are not the same claim.
 */
export interface NextVisitSuggestion {
  /** YYYY-MM-DD. Always present. */
  date: string;
  /** HH:MM, or null when nothing was open on the proposed day — the sheet's grid then owns it. */
  time: string | null;
  /** Catalog ids, already checked against what this branch can sell. */
  serviceIds: string[];
  durationMinutes: number;
  /** Days from today to `date`, after clamping. Used for the "in 6 weeks" line. */
  intervalDays: number;
  /** Never empty. One sentence naming the evidence. */
  reason: string;
  source: 'AI' | 'HISTORY';
  visitCount: number;
}

export type SuggestNextVisitResult =
  | { ok: true; suggestion: NextVisitSuggestion }
  /**
   * `message` is always a sentence written for whoever is standing at the counter — the server
   * writes it for the cases it knows (no mobile number on file, plan, daily limit) and this
   * module writes it for the cases it can see (nothing configured, network gone).
   */
  | { ok: false; reason: string; message: string };

/** How long to wait before giving up on the suggestion and leaving the prefill alone.
 *
 *  Nine seconds, against the server's own six-second ceiling on the model call. The gap is for
 *  the two hops the server spends before it starts counting — Cloud Run runs --min-instances 0,
 *  so a cold start lands inside this window rather than before it. Shorter than the server's
 *  timeout would mean giving up on an answer that was about to arrive; much longer would mean a
 *  stylist watching a spinner with a client in the chair.
 */
const TIMEOUT_MS = 9000;

export async function suggestNextVisit(params: {
  customerId: string;
  /** Sent for org-wide OWNER sessions only; the server prefers the branch in the caller's own
   *  token and ignores this when it has one. Never trust a client-supplied branch id. */
  branchId: string | null;
  signal?: AbortSignal;
}): Promise<SuggestNextVisitResult> {
  if (!RAW_BASE) {
    return {
      ok: false,
      reason: 'not_configured',
      message: 'Suggestions are not switched on for this salon.',
    };
  }

  const { data: { session } } = await supabase.auth.getSession();
  const token = session?.access_token;
  if (!token) {
    return {
      ok: false,
      reason: 'not_authenticated',
      message: 'Your session has expired. Sign in again.',
    };
  }

  // Two ways to stop waiting, combined: the caller's signal (the sheet closed) and our own
  // deadline. AbortSignal.any would be tidier and is too new to rely on in this PWA's target
  // browsers, so the timer aborts our own controller and the caller's signal is forwarded to it.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const forwardAbort = () => controller.abort();
  params.signal?.addEventListener('abort', forwardAbort, { once: true });

  try {
    const res = await fetch(`${RAW_BASE.replace(/\/+$/, '')}/api/ai/rebook/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ customer_id: params.customerId, branch_id: params.branchId }),
      signal: controller.signal,
    });

    if (!res.ok) {
      // FastAPI puts our own {reason, message} under `detail`. Anything else (a 502 from the
      // load balancer, an HTML error page) has no usable body, hence the fallbacks.
      const body = await res.json().catch(() => null);
      const detail = body && typeof body.detail === 'object' ? body.detail : null;
      return {
        ok: false,
        reason: detail?.reason ?? `http_${res.status}`,
        message:
          detail?.message ??
          'Could not work out a suggestion just now. Pick a date below instead.',
      };
    }

    const raw = await res.json();
    if (!raw || typeof raw.date !== 'string') {
      return {
        ok: false,
        reason: 'malformed',
        message: 'Could not work out a suggestion just now. Pick a date below instead.',
      };
    }

    return {
      ok: true,
      suggestion: {
        date: raw.date,
        time: typeof raw.time === 'string' ? raw.time : null,
        serviceIds: Array.isArray(raw.serviceIds) ? raw.serviceIds.map(String) : [],
        durationMinutes: Number(raw.durationMinutes ?? 0),
        intervalDays: Number(raw.intervalDays ?? 0),
        reason: typeof raw.reason === 'string' ? raw.reason : '',
        source: raw.source === 'AI' ? 'AI' : 'HISTORY',
        visitCount: Number(raw.visitCount ?? 0),
      },
    };
  } catch (err) {
    // An abort is not a fault: either the deadline passed or the sheet closed. Both mean "leave
    // the prefill alone", which is what the caller does with every ok:false.
    const aborted = err instanceof DOMException && err.name === 'AbortError';
    if (!aborted) console.warn('[suggestNextVisit] failed', err);
    return {
      ok: false,
      reason: aborted ? 'timeout' : 'network',
      message: aborted
        ? 'That took too long. Pick a date below instead.'
        : 'Could not reach the suggestion service. Pick a date below instead.',
    };
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener('abort', forwardAbort);
  }
}
