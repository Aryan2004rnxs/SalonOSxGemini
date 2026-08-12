/**
 * What this workspace is allowed to show.
 *
 * Two inputs, one answer: the branch's `plan_code` (what they pay for) and the user's `role`
 * (what they're trusted with). Everything that decides whether a screen, tab or button exists
 * should ask this module rather than comparing strings inline — the app currently does
 * `workspace?.role === 'OWNER'` in about fifteen files, and a plan dimension on top of that
 * would turn every one of them into a two-term boolean that has to be got right independently.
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
 *   • The AI tool bodies — a tool refuses in its own body and returns NOT_PERMITTED, never by
 *     being omitted from a prompt.
 *
 * If you ever find yourself relying on a capability here to keep data safe, the fix is a
 * policy in a migration, not a stricter boolean here.
 */

/** Billing entitlement. Mirrors the `public.plan_code` enum (migration 027). */
export type PlanCode = 'FULL' | 'BILLING_ONLY';

/** Mirrors the `public.user_role` enum. There is no RECEPTIONIST or ADMIN. */
export type Role = 'OWNER' | 'MANAGER' | 'STAFF' | 'APPRENTICE';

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
   * See their own pay and its full derivation. Every role, both plans, no AI involved —
   * the "My pay" screen in the Counter shell and the salary screen in Settings.
   */
  canSeeOwnSalary: boolean;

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

/**
 * Resolve capabilities for a plan + role pair.
 *
 * `role` is typed loosely because it arrives from a JWT claim as a bare string — an unknown
 * role must degrade to the least privilege rather than throw and blank the app. Same for an
 * unrecognised plan: anything that isn't exactly 'BILLING_ONLY' is treated as FULL, so a
 * future plan code can't accidentally hide features a salon has already paid for.
 */
export function capabilitiesFor(plan: PlanCode | string | null | undefined, role: string | null | undefined): Capabilities {
  const counterOnly = plan === 'BILLING_ONLY';
  const isOwner = role === 'OWNER';
  const isOwnerOrManager = OWNER_OR_MANAGER.includes(role ?? '');

  return {
    canBill: true,
    canSeeFinance: true,
    canEditServices: isOwner,
    canSeeServices: true,
    // Not plan-gated: an owner on Counter gets the assistant, a stylist on Full does not.
    // The axis here is trust and cost, not entitlement.
    canUseAI: isOwnerOrManager,
    canSeeOwnSalary: true,

    canManageStaff: isOwnerOrManager,
    canSetSalaryRules: isOwner,
    canRunPayroll: isOwner,

    // The plan check comes FIRST in each of these on purpose: `!counterOnly && ...` reads as
    // "they didn't buy this", which is a different reason from "their role doesn't allow it",
    // and the two must not collapse into one condition. An owner on Counter is refused here
    // for the first reason only.
    canSeeCustomers: !counterOnly && isOwnerOrManager,
    canSeeBookings: !counterOnly,
    canSeeCampaigns: !counterOnly && isOwnerOrManager,
    canSeeWhatsApp: !counterOnly && isOwner,
    canSeeWallets: !counterOnly,

    canSeeUpgradeOffer: counterOnly && isOwner,
  };
}

/** True when this workspace should render the stripped-down Counter shell. */
export function isCounterPlan(plan: PlanCode | string | null | undefined): boolean {
  return plan === 'BILLING_ONLY';
}
