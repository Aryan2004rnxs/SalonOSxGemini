/**
 * What this workspace is allowed to show.
 *
 * Three inputs, one answer: the branch's `plan_code` (what they pay for), the user's `role`
 * (what they're trusted with), and for a front desk its per-seat scopes (what its owner
 * switched on). Everything that decides whether a screen, tab or button exists should ask
 * this module rather than comparing strings inline — the app currently does
 * `workspace?.role === 'OWNER'` in about fifteen files, and a plan dimension on top of that
 * would turn every one of them into a two-term boolean that has to be got right independently.
 * The seat scopes are the third dimension and are exactly why that matters: a naive
 * `role !== 'OWNER'` check now has to be right about a role that creates every bill in the
 * shop and must still not be shown the shop's takings.
 *
 * ── THIS IS NOT SECURITY ──────────────────────────────────────────────────────────────────
 *
 * Everything here is a RENDERING decision. It runs in a bundle the user can edit, so treat a
 * `false` as "don't put this in front of them", never as "they cannot reach this".
 *
 * The actual enforcement lives in two places, and both must hold on their own:
 *
 *   • Postgres — migration 027 adds a RESTRICTIVE policy keyed on `current_plan_code()` to
 *     customers, appointments, campaigns and WhatsApp. A BILLING_ONLY session gets zero rows
 *     from those tables no matter what this file says, and `current_plan_code()` reads the
 *     branch row rather than the JWT claim so a stale token doesn't extend access. Migration
 *     037 does the same job for the role axis on catalog_items: writes are OWNER-only in
 *     policy, so `canEditServices: false` hides a button that would be refused anyway.
 *     Migration 043 adds RESTRICTIVE horizon policies to invoices and its two child tables
 *     keyed on `desk_history_horizon()`, and 044 applies the same scalar inside
 *     `get_my_bill_feed` — which is SECURITY DEFINER and would otherwise bypass them. So
 *     `canSeeBranchLedger: false` hides a date picker whose earlier dates the server returns
 *     nothing for; it is not what stops the read.
 *   • The AI tool bodies — a tool refuses in its own body and returns NOT_PERMITTED, never by
 *     being omitted from a prompt.
 *
 * If you ever find yourself relying on a capability here to keep data safe, the fix is a
 * policy in a migration, not a stricter boolean here.
 */

/** Billing entitlement. Mirrors the `public.plan_code` enum (migration 027). */
export type PlanCode = 'FULL' | 'BILLING_ONLY';

/** Mirrors the `public.user_role` enum. There is no ADMIN. */
export type Role = 'OWNER' | 'MANAGER' | 'STAFF' | 'APPRENTICE' | 'RECEPTIONIST';

/**
 * How much money a front-desk seat may see. Mirrors `public.finance_scope` (migration 043).
 *
 * `null` for every role other than RECEPTIONIST — the dimension does not apply to them, and
 * the server-side `current_finance_scope()` returns NULL for them too.
 *
 * DRAWER is the one that needs explaining: a receptionist does not need to know revenue,
 * they need to reconcile the till. So they see *cash to hand over* for today and nothing
 * else — no yesterday, no digital totals, no service mix. Cash in the box is operationally
 * necessary and says almost nothing about how the business is doing.
 */
export type FinanceScope = 'NONE' | 'DRAWER' | 'BRANCH';

/**
 * How much of the client book a front-desk seat may reach. Mirrors `public.customer_scope`.
 *
 * SEARCH (the default) finds the person standing at the counter, with the phone number
 * MASKED — the same masking `search_salon_customers` has always applied to stylists.
 * FULL unmasks and allows browsing. The gap between them is the real commercial risk: a
 * departing receptionist walking out with the salon's phone list.
 */
export type CustomerScope = 'NONE' | 'SEARCH' | 'FULL';

/**
 * What a NULL scope column means, in one place.
 *
 * `memberships.finance_scope` / `.customer_scope` are nullable, and NULL means "the role's
 * default" rather than "no access" — that is what made migration 043 additive, since every
 * pre-existing membership row keeps NULL and is unaffected.
 *
 * These two constants have to agree with `current_finance_scope()` and
 * `current_customer_scope()` exactly, or a screen offers a setting the server then resolves
 * differently. They are exported because the access screen has to *render* the distinction
 * ("Using the default — Cash to hand over") rather than only branch on it, and a second copy
 * of the literal is how the two drift apart.
 */
export const DESK_DEFAULT_FINANCE_SCOPE: FinanceScope = 'DRAWER';
export const DESK_DEFAULT_CUSTOMER_SCOPE: CustomerScope = 'SEARCH';

export interface Capabilities {
  // ── The Counter product ────────────────────────────────────────────────────────────
  /** Raise a bill. Every role bills; that is the job. */
  canBill: boolean;
  /** Open the Finance ledger. Note: WHAT they see inside it is narrowed by RLS — STAFF and
   *  APPRENTICE only ever load their own bills — so this is deliberately true for everyone
   *  rather than gated to owners. A stylist checking their own day's takings is the point. */
  canSeeFinance: boolean;
  /**
   * Add a service, change its price or duration, or hide it. OWNER only, both plans.
   *
   * This was `true` for every role, and the comment here justified that with "catalog_items RLS
   * has no role predicate" — which was accurate and was the bug. That table's only policy was
   * `FOR ALL USING (org_id = <jwt org>)`, so an APPRENTICE could rewrite every price in the
   * salon, hide services, and DELETE rows, from any till. Because catalog_items is scoped by
   * org_id with a nullable branch_id, one stylist's edit landed on every counter in the
   * business. Migration 037 replaces that policy with SELECT for the org, INSERT/UPDATE for
   * OWNER, and no DELETE policy at all — so this boolean now MIRRORS the database instead of
   * excusing it.
   *
   * MANAGER is deliberately excluded. This table is the commission basis (migrations 028, 032),
   * and every other money-shaped write is already OWNER-only: salary rules, the payroll RPCs,
   * tax and discount settings.
   *
   * READING is untouched and open to everyone — see canSeeServices. A stylist has to know the
   * price to charge it, which is the real need the old `true` was serving.
   */
  canEditServices: boolean;
  /**
   * Open "Services & prices" at all. Every role, both plans — read-only unless
   * canEditServices, which is what the screen itself checks to decide whether to render the
   * add button, the pencil and the show/hide toggle.
   *
   * A separate capability rather than an implicit `true` because the two questions now have
   * different answers, and the screen is reached from three places (both settings hubs and the
   * Counter shell's Services tab) that each need to ask the read question, not the write one.
   */
  canSeeServices: boolean;
  /**
   * Ask the AI copilot anything — OWNER/MANAGER only, on both plans.
   *
   * This started out true for every role, on the reasoning that staff access was the point of
   * the Counter plan. Two things changed it: cost, and a better answer for staff.
   *
   * Cost — a voice session runs up to ₹2.50 and a chat turn ~₹0.12, so opening the assistant to
   * a six-person salon multiplies the ceiling by six against a ₹199/month plan.
   *
   * The better answer — a stylist's actual question is "what am I owed, and how was that worked
   * out". `canSeeOwnSalary` answers that on a deterministic screen that reads the same RPCs,
   * costs nothing per view, and cannot rephrase the number. For money somebody is going to be
   * paid, that is strictly better than a model.
   */
  canUseAI: boolean;
  /**
   * See their own pay and its full derivation. Every role that draws pay, both plans, no AI
   * involved — the "My pay" screen in the Counter shell and the salary screen in Settings.
   *
   * FALSE for RECEPTIONIST, and that mirrors the database rather than being a UI opinion:
   * `role_performs_services()` (migration 043) excludes the seat, so `payroll_coverage`
   * does not list it and it has no salary rule to derive anything from. The screen would be
   * empty and would need a paragraph explaining why.
   */
  canSeeOwnSalary: boolean;

  // ── The front desk ─────────────────────────────────────────────────────────────────
  /**
   * The seat's money and customer grants, or `null` when the role has none. Exposed raw as
   * well as via the booleans below because a couple of screens need to *explain* the scope
   * ("your counter shows today only"), not just branch on it.
   */
  financeScope: FinanceScope | null;
  customerScope: CustomerScope | null;
  /**
   * Show the shift-reconciliation card — "cash to hand over" from
   * `get_desk_drawer_summary()`. A desk-only surface: for other roles the equivalent
   * question is answered by Finance itself.
   */
  canSeeDrawer: boolean;
  /**
   * Open the full branch ledger: history, the date-range picker, totals across payment
   * methods.
   *
   * This is the one that must NOT default to true for a new role. A receptionist creates
   * every bill in the shop, so `Invoices_Select`'s `created_by_user_id = auth.uid()` clause
   * — the clause that gives a *stylist* privacy — would hand a desk the branch's entire
   * takings. Migration 043's restrictive horizon policies are what actually enforce this;
   * this boolean only decides whether we render a date picker whose earlier dates the
   * server will return nothing for.
   */
  canSeeBranchLedger: boolean;
  /** Find one customer by name or phone. Masked unless `canBrowseCustomers`. */
  canSearchCustomers: boolean;
  /** Page through the customer list, see unmasked numbers, open retention history. */
  canBrowseCustomers: boolean;
  /**
   * Cancel or reschedule a booking. OWNER/MANAGER only, mirroring
   * `enforce_appointment_status_transition`, whose own comment gives the reason: cancelling
   * "is a commercial decision and the one transition that sends the customer an apology".
   * A front desk may still view the day, take a booking and mark arrivals.
   */
  canCancelBookings: boolean;

  // ── Staff and pay ──────────────────────────────────────────────────────────────────
  /** See the roster, invite people, change roles. */
  canManageStaff: boolean;
  /** Set how someone's pay is calculated, and see a colleague's earnings.
   *  OWNER only — matches staff_salary_rules' INSERT policy in migration 028. */
  canSetSalaryRules: boolean;
  /**
   * Draft, finalise and mark a payroll run paid.
   *
   * OWNER only, and NOT plan-gated. Migration 033 hard-refuses create_payroll_draft,
   * finalise_payroll_run and mark_payroll_paid for any other role, so a manager opening the
   * screen would get a page of buttons that each raise. `payroll_coverage` does allow MANAGER
   * (their branch), so if a read-only payroll view is ever wanted it needs its own capability
   * rather than a widening of this one.
   *
   * Not plan-gated because paying your staff is not a feature of a plan — migration 027's
   * RESTRICTIVE gate covers customers, appointments, campaigns and WhatsApp, and payroll_runs
   * is deliberately not among them. A ₹199 salon still has wages to pay.
   */
  canRunPayroll: boolean;

  // ── Plan-gated: absent entirely on BILLING_ONLY, for every role including OWNER ─────
  canSeeCustomers: boolean;
  canSeeBookings: boolean;
  canSeeCampaigns: boolean;
  canSeeWhatsApp: boolean;
  canSeeWallets: boolean;

  // ── Plan management ────────────────────────────────────────────────────────────────
  /** Show the "what Full adds" screen. Owners on Counter only — nobody else can act on it,
   *  and dangling an upgrade in front of a stylist who cannot buy it is just noise. */
  canSeeUpgradeOffer: boolean;
}

const OWNER_OR_MANAGER: readonly string[] = ['OWNER', 'MANAGER'];

/** The seat grants, as they arrive from `memberships`. NULL there means "role default". */
export interface SeatScopes {
  financeScope?: FinanceScope | string | null;
  customerScope?: CustomerScope | string | null;
}

/**
 * Resolve capabilities for a plan + role pair, plus the per-seat grants for a front desk.
 *
 * `role` is typed loosely because it arrives from a JWT claim as a bare string — an unknown
 * role must degrade to the least privilege rather than throw and blank the app. Same for an
 * unrecognised plan: anything that isn't exactly 'BILLING_ONLY' is treated as FULL, so a
 * future plan code can't accidentally hide features a salon has already paid for.
 *
 * `scopes` mirrors `memberships.finance_scope` / `.customer_scope` and is only consulted for
 * RECEPTIONIST. It is read from the table rather than a JWT claim on the server side
 * (`current_finance_scope()`), because tokens live 48 hours and a claim would keep a revoked
 * grant alive for two days — the same reasoning that produced `is_current_org_owner()` in
 * migration 037. Here it is only a rendering input, but keeping the two in step means the
 * screen and the server never disagree about what the seat is allowed.
 */
export function capabilitiesFor(
  plan: PlanCode | string | null | undefined,
  role: string | null | undefined,
  scopes?: SeatScopes | null,
): Capabilities {
  const counterOnly = plan === 'BILLING_ONLY';
  const isOwner = role === 'OWNER';
  const isOwnerOrManager = OWNER_OR_MANAGER.includes(role ?? '');
  const isDesk = role === 'RECEPTIONIST';

  // Defaults must match migration 043's helpers exactly, or the screen shows a control the
  // server then refuses. Named constants rather than inline literals so the access screen,
  // which has to render "this is the default" as words, cannot drift from this resolution.
  const financeScope: FinanceScope | null = isDesk
    ? ((scopes?.financeScope as FinanceScope | undefined) ?? DESK_DEFAULT_FINANCE_SCOPE)
    : null;
  const customerScope: CustomerScope | null = isDesk
    ? ((scopes?.customerScope as CustomerScope | undefined) ?? DESK_DEFAULT_CUSTOMER_SCOPE)
    : null;

  return {
    canBill: true,
    canSeeFinance: true,
    canEditServices: isOwner,
    canSeeServices: true,
    // Not plan-gated: an owner on Counter gets the assistant, a stylist on Full does not.
    // The axis here is trust and cost, not entitlement.
    //
    // A front desk is excluded by the existing owner/manager term, and that is load-bearing
    // rather than incidental: AI tools execute via PostgREST on the *user's own* JWT and
    // inherit their RLS exactly, so the copilot is a natural-language route around every
    // finance and customer gate below. Widening this for a desk would undo them.
    canUseAI: isOwnerOrManager,
    // A desk performs no services, so it has no pay and no salary rule to show.
    canSeeOwnSalary: !isDesk,

    canManageStaff: isOwnerOrManager,
    canSetSalaryRules: isOwner,
    canRunPayroll: isOwner,

    financeScope,
    customerScope,
    canSeeDrawer: isDesk && financeScope !== 'NONE',
    canSeeBranchLedger: isOwnerOrManager || (isDesk && financeScope === 'BRANCH'),
    // Plan check first, as below: on Counter there are no customer records to reach at all.
    canSearchCustomers:
      !counterOnly && (isOwnerOrManager || (isDesk && customerScope !== 'NONE')),
    canBrowseCustomers:
      !counterOnly && (isOwnerOrManager || (isDesk && customerScope === 'FULL')),
    canCancelBookings: isOwnerOrManager,

    // The plan check comes FIRST in each of these on purpose: `!counterOnly && ...` reads as
    // "they didn't buy this", which is a different reason from "their role doesn't allow it",
    // and the two must not collapse into one condition. An owner on Counter is refused here
    // for the first reason only.
    canSeeCustomers:
      !counterOnly && (isOwnerOrManager || (isDesk && customerScope !== 'NONE')),
    canSeeBookings: !counterOnly,
    canSeeCampaigns: !counterOnly && isOwnerOrManager,
    canSeeWhatsApp: !counterOnly && isOwner,
    canSeeWallets: !counterOnly,

    canSeeUpgradeOffer: counterOnly && isOwner,
  };
}

/**
 * True when this workspace should render the stripped-down billing shell.
 *
 * Two independent reasons to get it, which is why this takes a role as well as a plan: the
 * salon only bought billing, or the person is a front desk. A receptionist on a FULL branch
 * gets the same shell — it is already billing-first with a finance tab, which is the right
 * shape for a counter — and `capabilitiesFor` decides whether the Customers and Bookings
 * tabs appear inside it.
 */
export function usesCounterShell(
  plan: PlanCode | string | null | undefined,
  role?: string | null,
): boolean {
  return plan === 'BILLING_ONLY' || role === 'RECEPTIONIST';
}

/** True when this workspace should render the stripped-down Counter shell. */
export function isCounterPlan(plan: PlanCode | string | null | undefined): boolean {
  return plan === 'BILLING_ONLY';
}
