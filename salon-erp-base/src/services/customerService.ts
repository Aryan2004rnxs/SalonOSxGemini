import { supabase } from '../lib/supabase';

/**
 * Walk-in customer identification, for the billing screen.
 *
 * ============================================================================
 * WHY THIS IS AN RPC AND NOT A TABLE WRITE
 * ============================================================================
 * NewWalkInPage used to `.upsert()` customers directly. For a RETURNING customer that
 * compiles to INSERT ... ON CONFLICT DO UPDATE, and Postgres evaluates the UPDATE policy on
 * the conflict path — which is OWNER/MANAGER-only. So a STAFF or APPRENTICE session got
 * 42501 permission denied, which threw before the invoice INSERT and killed the whole bill.
 * A first-time walk-in worked (plain INSERT), which is why it looked flaky rather than broken.
 *
 * upsert_walkin_customer() (migration 018) is SECURITY DEFINER and reads org/branch/role from
 * the JWT, so the narrow write staff actually need is allowed without granting every stylist
 * blanket UPDATE on the org's customer book. Same pattern as search_walkin_customer, which is
 * already how staff read customers they cannot SELECT.
 *
 * ============================================================================
 * OMITTED MEANS "LEAVE IT ALONE"
 * ============================================================================
 * Every optional field here is omitted-means-keep, matching the RPC. The old direct upsert
 * sent all columns unconditionally, so an untouched form field NULLED stored data — a blank
 * name box erased a stored name, an unopened birthday modal erased a stored birthday, and the
 * staff search path (which never loads recall/tags) erased both on every repeat checkout.
 *
 * Clearing is therefore always explicit: `clearRecall: true` is the only way to remove a
 * recall date.
 */

/** Server-enforced by migration 018's trigger. Mirrored here only to warn before the round trip. */
export const APPRENTICE_DAILY_INVOICE_LIMIT = 20;

export interface UpsertWalkInArgs {
  phone: string;
  name?: string | null;
  gender?: string | null;
  birthDay?: number | null;
  birthMonth?: number | null;
  birthYear?: number | null;
  /** Omit to keep stored tags. Pass an array to replace them. */
  tags?: string[] | null;
  /** Omit to keep the stored recall date. Ignored server-side for APPRENTICE. */
  recallDate?: string | null;
  /** The only way to remove a stored recall date. */
  clearRecall?: boolean;
  /** FALSE while resuming a draft, so reopening one doesn't re-stamp last_visit_date. */
  stampVisit?: boolean;
}

export interface UpsertWalkInResult {
  customerId: string;
  isNew: boolean;
}

function nullIfBlank(v: string | null | undefined): string | null {
  const t = (v ?? '').trim();
  return t === '' ? null : t;
}

/** Drops NaN, which is what parseInt('') yields — and what used to reach the DB as null. */
function nullIfNaN(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export async function upsertWalkInCustomer(args: UpsertWalkInArgs): Promise<UpsertWalkInResult> {
  const cleanPhone = args.phone.replace(/\D/g, '').slice(0, 10);
  if (cleanPhone.length !== 10) {
    throw new Error('Please enter a valid 10-digit phone number.');
  }

  const { data, error } = await supabase.rpc('upsert_walkin_customer', {
    p_phone: cleanPhone,
    p_name: nullIfBlank(args.name),
    p_gender: nullIfBlank(args.gender),
    p_birth_day: nullIfNaN(args.birthDay),
    p_birth_month: nullIfNaN(args.birthMonth),
    p_birth_year: nullIfNaN(args.birthYear),
    p_tags: args.tags ?? null,
    p_recall_date: nullIfBlank(args.recallDate),
    p_clear_recall: args.clearRecall ?? false,
    p_stamp_visit: args.stampVisit ?? true,
  });

  if (error) {
    // 42501 here means migration 018 hasn't been applied to this project yet, so
    // `authenticated` holds no EXECUTE grant and PostgREST never reached the function body.
    // Distinguish that from a business rejection so a setup problem isn't read as a bad phone
    // number — this is exactly the confusion the original bug caused.
    if (error.code === '42501' && /function|permission denied for function/i.test(error.message)) {
      throw new Error(
        'Walk-in billing is not set up on this workspace yet (migration 018 not applied). Contact support.'
      );
    }
    throw new Error(error.message);
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.out_customer_id) {
    console.error('[upsertWalkInCustomer] RPC returned no row', { data });
    throw new Error('Could not save the customer. Please try again.');
  }

  return { customerId: row.out_customer_id, isNew: Boolean(row.out_is_new) };
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export interface CustomerSearchResult {
  id: string;
  fullName: string | null;
  /** Masked ('•••••3210') for STAFF/APPRENTICE, full for OWNER/MANAGER. Display only. */
  phoneDisplay: string | null;
  /** Always the last 4 — enough to tell two clients with the same first name apart. */
  phoneLast4: string | null;
  visitCount: number;
  lastVisitDate: string | null;
  tags: string[];
}

/**
 * Find customers by name OR phone (migration 021).
 *
 * Replaces two divergent paths: OWNER/MANAGER ran a direct table query with
 * `.like('phone_number', prefix%)` — phone prefix only, no name search at all — while everyone
 * else called search_walkin_customer, whose name-matching branch could never be reached because
 * the caller stripped non-digits first. The higher-privileged role had the worse search, and the
 * name feature existed but was starved by its own caller.
 *
 * One RPC for every role now. The role decides only what is masked, never what is matched, so
 * results and ranking cannot drift between roles again.
 *
 * The query is classified server-side: all-digits means phone (prefix ranked above substring, so
 * "ends 3210" works too), anything else means name.
 */
export async function searchSalonCustomers(
  query: string,
  limit = 8
): Promise<CustomerSearchResult[]> {
  const { data, error } = await supabase.rpc('search_salon_customers', {
    p_query: query,
    p_limit: limit,
  });

  if (error) {
    console.warn('[searchSalonCustomers] failed', error.message);
    return [];
  }

  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    id: r.out_customer_id as string,
    fullName: (r.out_full_name as string | null) ?? null,
    phoneDisplay: (r.out_phone_display as string | null) ?? null,
    phoneLast4: (r.out_phone_last4 as string | null) ?? null,
    visitCount: Number(r.out_visit_count ?? 0),
    lastVisitDate: (r.out_last_visit_date as string | null) ?? null,
    tags: (r.out_tags as string[] | null) ?? [],
  }));
}

export interface CustomerDetail {
  phoneNumber: string;
  fullName: string | null;
  gender: string | null;
  birthDay: number | null;
  birthMonth: number | null;
  birthYear: number | null;
  tags: string[];
  recallDate: string | null;
  visitCount: number;
  lastVisitDate: string | null;
}

/**
 * Everything the billing screen prefills for one selected customer (migration 021).
 *
 * This is where the FULL phone number comes from. The search list deliberately masks it for
 * STAFF/APPRENTICE so browsing names can't harvest the salon's phone book; billing genuinely
 * needs the real number — it keys the upsert and addresses the WhatsApp receipt — so it is
 * released on a deliberate selection rather than in a list.
 *
 * One round trip replaces the previous two (retention + a separate identity read).
 */
export async function fetchCustomerDetail(customerId: string): Promise<CustomerDetail | null> {
  const { data, error } = await supabase.rpc('get_walkin_customer_detail', {
    p_customer_id: customerId,
  });

  if (error) {
    console.warn('[fetchCustomerDetail] failed', error.message);
    return null;
  }

  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
  if (!row?.out_phone_number) return null;

  const num = (v: unknown) => (v == null ? null : Number(v));

  return {
    phoneNumber: row.out_phone_number as string,
    fullName: (row.out_full_name as string | null) ?? null,
    gender: (row.out_gender as string | null) ?? null,
    birthDay: num(row.out_birth_day),
    birthMonth: num(row.out_birth_month),
    birthYear: num(row.out_birth_year),
    tags: (row.out_tags as string[] | null) ?? [],
    recallDate: (row.out_recall_date as string | null) ?? null,
    visitCount: Number(row.out_visit_count ?? 0),
    lastVisitDate: (row.out_last_visit_date as string | null) ?? null,
  };
}

export interface CustomerRetention {
  tags: string[];
  recallDate: string | null;
}

/**
 * A customer's stored tags + recall date, for roles that cannot SELECT customers.
 *
 * Staff need this to EDIT safely, not merely to display: the tag editor submits a whole
 * array, so toggling one tag without having loaded the others replaces them with a
 * single-element list. Reading first is what makes the write non-destructive.
 *
 * Returns null on any failure rather than throwing — the caller treats "couldn't read" as
 * "don't submit retention data", which is the safe direction.
 */
export async function fetchCustomerRetention(customerId: string): Promise<CustomerRetention | null> {
  const { data, error } = await supabase.rpc('get_walkin_customer_retention', {
    p_customer_id: customerId,
  });

  if (error) {
    console.warn('[fetchCustomerRetention] failed', error.message);
    return null;
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row) return null;

  return {
    tags: (row.out_tags ?? []) as string[],
    recallDate: (row.out_recall_date ?? null) as string | null,
  };
}

// ---------------------------------------------------------------------------
// Recall context — what to prefill when rebooking at the chair
// ---------------------------------------------------------------------------

/**
 * Where a suggested interval came from. Shown to the stylist verbatim-ish, because a prefilled
 * date they can't judge is worse than no prefill: they'd either accept a wrong date or stop
 * trusting the feature. "Usually every ~5 weeks" earns a glance; an unexplained date doesn't.
 */
export type IntervalBasis = 'CUSTOMER_MEDIAN' | 'SINGLE_GAP' | 'FIRST_VISIT' | 'NO_HISTORY';

export interface RecallService {
  id: string;
  name: string;
  default_price: number;
  duration_minutes: number | null;
}

export interface RecallVisit {
  date: string;
  items: string[];
}

export interface RecallContext {
  visitCount: number;
  lastVisitDate: string | null;
  /** Null when there's no measured gap yet — the caller picks its own default rather than being handed a fake one. */
  suggestedDays: number | null;
  intervalBasis: IntervalBasis;
  suggestedServices: RecallService[];
  recentVisits: RecallVisit[];
}

/** Used when the customer has no measurable rhythm yet. Four weeks is the most common salon cadence. */
export const DEFAULT_RECALL_DAYS = 28;

/**
 * ============================================================================
 * WHERE AI ATTACHES — read this before adding a model call
 * ============================================================================
 * Recall suggestions are deliberately split into a VALUE and its SOURCE, so a model can replace
 * the value without any UI or storage change:
 *
 *   RecallSuggestion = { days, reason, source: 'HISTORY' | 'AI' }
 *
 * `fetchRecallContext()` already returns everything a model would need — `recentVisits` carries
 * the services and dates of past visits, and `suggestedServices` carries what was billed last
 * time. So a suggestion step needs no new query.
 *
 * The rules that must hold whatever the source:
 *
 * 1. DETERMINISTIC FIRST, ALWAYS. The arithmetic suggestion is instant and offline-safe. A model
 *    call must be RACED against it, never awaited before showing something: a stylist standing at
 *    the till with a client in the chair cannot wait on an inference. Show history's answer, and
 *    swap in the model's if it arrives in time.
 *
 * 2. SERVER-SIDE ONLY. The existing in-page Gemini call (NewWalkInPage's voice parser) ships
 *    VITE_GEMINI_API_KEY in the browser bundle, where anyone can read it out of devtools. A recall
 *    suggestion must go through the orchestrator (aiService.ts), which carries the user's Supabase
 *    JWT so RLS scopes what the model can see.
 *
 * 3. NEVER AUTO-APPLY. It populates a chip. The stylist taps it or ignores it. A date the salon
 *    recorded but nobody agreed with the customer is worse than no date.
 *
 * 4. A REASON IS MANDATORY, not decorative. `reason` is rendered next to the chip. An
 *    unexplainable suggestion gets either blind acceptance or blanket distrust; one short sentence
 *    ("Colour roots need ~3 weeks") prevents both. This is why `reason` is a required field on the
 *    type rather than optional.
 *
 * The case worth the model: interval arithmetic cannot know that a full colour today implies a
 * cheaper ROOT TOUCH-UP in three weeks rather than the same service in six. That is a judgement
 * about what was done, not a measurement of when — which is exactly the boundary between these
 * two sources.
 */

/**
 * A customer's visit history plus a rebooking suggestion (migration 020).
 *
 * Goes through get_recall_context() rather than querying invoices, because invoices.SELECT
 * limits STAFF to rows they created themselves — a client of six years who saw three stylists
 * would look like a first-timer to the fourth. Not an error; a confidently wrong answer.
 *
 * The suggestion is deterministic: services from their last visit, interval from the median gap
 * between their own visits. No model call, so it's instant and explainable — which matters more
 * than cleverness when someone is waiting at the till.
 *
 * Returns null on failure. Callers must treat that as "no prefill", never as "no history":
 * the booking sheet should still open, just empty.
 */
export async function fetchRecallContext(
  customerId: string,
  visitLimit = 6
): Promise<RecallContext | null> {
  const { data, error } = await supabase.rpc('get_recall_context', {
    p_customer_id: customerId,
    p_visit_limit: visitLimit,
  });

  if (error) {
    console.warn('[fetchRecallContext] failed', error.message);
    return null;
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row) return null;

  // unit_price arrives as a Postgres NUMERIC, which supabase-js surfaces as a string. Coercing
  // here keeps every consumer from having to remember that.
  const services = ((row.out_suggested_services ?? []) as RecallService[]).map((s) => ({
    ...s,
    default_price: Number(s.default_price ?? 0),
    duration_minutes: s.duration_minutes == null ? null : Number(s.duration_minutes),
  }));

  return {
    visitCount: Number(row.out_visit_count ?? 0),
    lastVisitDate: row.out_last_visit_date ?? null,
    suggestedDays: row.out_suggested_days == null ? null : Number(row.out_suggested_days),
    intervalBasis: (row.out_interval_basis ?? 'NO_HISTORY') as IntervalBasis,
    suggestedServices: services,
    recentVisits: (row.out_recent_visits ?? []) as RecallVisit[],
  };
}

/**
 * How to describe a suggested interval to a stylist, in their own terms.
 *
 * Weeks rather than days past a fortnight: "every 6 weeks" is how salons actually talk, and
 * "every 43 days" implies a precision the median doesn't have.
 */
export function describeInterval(ctx: RecallContext): string {
  if (ctx.intervalBasis === 'NO_HISTORY') return 'First time here';
  if (ctx.intervalBasis === 'FIRST_VISIT') return 'First visit — no pattern yet';

  const days = ctx.suggestedDays ?? DEFAULT_RECALL_DAYS;
  const label = days >= 14 ? `~${Math.round(days / 7)} weeks` : `~${days} days`;

  return ctx.intervalBasis === 'SINGLE_GAP'
    ? `Last gap was ${label}`
    : `Usually every ${label}`;
}

// ---------------------------------------------------------------------------
// Apprentice billing cap — client half
// ---------------------------------------------------------------------------

/**
 * A local tally so an apprentice at their cap is told BEFORE typing a whole bill, rather than
 * being rejected at CHARGE.
 *
 * This is a UX affordance and nothing more. It lives in localStorage, so it is trivially
 * bypassable by anyone who opens devtools or clears site data — the limit that actually holds
 * is the BEFORE INSERT trigger in migration 018. Never treat this as the control.
 *
 * Keyed by user AND salon-local day, so the count rolls over on its own with no cleanup job.
 */
function tallyKey(userId: string, today: string) {
  return `hivance:appr-bills:${userId}:${today}`;
}

export function readApprenticeBillCount(userId: string, today: string): number {
  try {
    const n = parseInt(window.localStorage.getItem(tallyKey(userId, today)) ?? '0', 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0; // Private mode / storage disabled — fall through to the server's cap.
  }
}

export function bumpApprenticeBillCount(userId: string, today: string): void {
  try {
    const next = readApprenticeBillCount(userId, today) + 1;
    window.localStorage.setItem(tallyKey(userId, today), String(next));
  } catch {
    // Ignore: the trigger is what enforces this.
  }
}
