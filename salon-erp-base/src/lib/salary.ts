/**
 * Salary arithmetic, for the owner's "what would this rule pay?" preview.
 *
 * ── THIS IS A DELIBERATE MIRROR. READ THIS BEFORE CHANGING IT ─────────────────────────────
 *
 * The authoritative implementation is
 * `gemini-orchestrator/app/services/compute/commission_calc.py` + `aggregate.py`. That is what
 * answers a stylist when they ask the AI what they earned, and doc 07 makes it normative:
 * money is Decimal, every step keeps its derivation, an empty rule list is `None` and never ₹0.
 *
 * This file exists because the owner's rule editor has to show "last month this would have
 * paid Ramesh ₹5,480" *as they type*, and the orchestrator is not provisioned yet — a preview
 * that needs a Cloud Run round trip would show nothing at all today. A rule the owner cannot
 * see the effect of is a rule they will set wrong.
 *
 * The risk this creates is specific and worth naming: if the two drift, the owner's screen and
 * the stylist's answer disagree about the same person's pay, which is worse than having no
 * preview. Three things hold them together:
 *
 *   1. THE SHARED TEST VECTOR below is byte-identical to
 *      `tests/test_compute.py::test_salary_worked_example_matches_doc_07_exactly`
 *      and to doc 07 §6's worked example. If you change either implementation, that number
 *      must still come out. `salaryDevSelfCheck()` asserts it.
 *   2. ONE MATCHING RULE, stated once in `rowsInGroup` — substring, case-insensitive, which is
 *      what `tools/commission.py:50` (`keyword in name.lower()`) and the semantic layer's
 *      `service_name_contains` already do.
 *   3. INTEGER PAISE, never floats. `money.py` refuses a float outright; JavaScript has no
 *      Decimal, so the equivalent discipline here is to do every operation on whole paise and
 *      convert to rupees only for display. 0.1 + 0.2 problems in a pay figure are not
 *      acceptable at any scale.
 *
 * When the orchestrator is deployed, the right end state is for this preview to call the same
 * endpoint the AI does and for this file to be deleted. Until then it is load-bearing.
 */

/** The closed vocabulary. Mirrors `commission_calc.SUPPORTED_RULE_KINDS`, and the CHECK
 *  constraint on `staff_salary_rules.rules` (migration 028) rejects anything else at write
 *  time — so an unknown kind here means a hand-edited database row, not user input. */
export type SalaryRuleKind = 'flat_base' | 'per_item' | 'percent_of_value';

export interface SalaryRule {
  kind: SalaryRuleKind;
  /** Which services this applies to. Absent on flat_base. */
  group?: string;
  /** Rupees. On flat_base a monthly base; on per_item a rate per unit. */
  amount?: number;
  /** 0–100. percent_of_value only. */
  percent?: number;
}

/** One row from `get_staff_earnings()` / `get_my_earnings()` (migration 028). */
export interface EarningRow {
  service_group: string;
  item_name: string;
  quantity: number;
  revenue: number;
  invoice_id?: string;
  performed_at?: string;
}

export interface SalaryStep {
  kind: SalaryRuleKind;
  /** "Base", or the group name. */
  label: string;
  /** Human-readable derivation, e.g. "₹20 × 14 haircuts" — the string the UI shows and the
   *  spoken answer reads. Built from the numbers, never written by hand. */
  formula: string;
  /** Whole paise. */
  paise: number;
  /** Indices into the original rows array, so "which 14 haircuts?" is answerable —
   *  the same guarantee as `RuleStep.matched_row_indices` in commission_calc.py. */
  matchedRowIndices: number[];
}

export interface SalaryBreakdown {
  steps: SalaryStep[];
  /**
   * Whole paise, or `null` when there were no rules at all.
   *
   * `null` and `0` mean genuinely different things and must never be conflated: `null` is "no
   * rule has been set, we do not know what this person is owed" and 0 is "the rule ran and it
   * came to nothing". Rendering the first as ₹0 tells a stylist they earned nothing, which is
   * the single worst output this feature could produce. commission_calc.py:130-137 makes the
   * same distinction for the same reason.
   */
  totalPaise: number | null;
}

/** Half-up at the paise, matching `round_money`'s ROUND_HALF_UP — the convention an Indian
 *  salon owner expects on a bill, not banker's rounding. Math.round is half-up for positives,
 *  and every quantity here is non-negative. */
function toPaise(rupees: number): number {
  return Math.round(rupees * 100);
}

export function paiseToRupees(paise: number): number {
  return paise / 100;
}

/** "₹5,480" / "₹5,480.50" — decimals only when there are any. */
export function formatPaise(paise: number): string {
  const rupees = paise / 100;
  const hasPaise = paise % 100 !== 0;
  return `₹${rupees.toLocaleString('en-IN', {
    minimumFractionDigits: hasPaise ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Which rows a group name covers: case-insensitive substring, so a group of "haircut" picks up
 * "Haircut", "Kids Haircut" and "haircut + wash".
 *
 * Substring rather than exact match because salon catalogues are written by hand — the same
 * cut is "Haircut", "Hair Cut" and "H.Cut" across three branches, and an owner setting
 * "₹20 per haircut" means all of them. It is also what commission.py already does, so the
 * preview and the AI agree about membership as well as arithmetic.
 *
 * The cost is that "cut" would also match "Cutting Wax". That is visible in the preview — the
 * matched count is shown — which is why the preview matters.
 */
export function rowsInGroup(rows: EarningRow[], group: string): number[] {
  const needle = group.trim().toLowerCase();
  if (!needle) return [];
  return rows
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => (r.service_group || r.item_name || '').toLowerCase().includes(needle))
    .map(({ i }) => i);
}

/**
 * Run every rule against the rows, in order, and sum.
 *
 * Mirrors `compute_rules()`: rules are applied in the order given, an unknown kind is a hard
 * error rather than a silent skip, and every step keeps which rows fed it.
 */
export function computeSalary(rows: EarningRow[], rules: SalaryRule[]): SalaryBreakdown {
  const steps: SalaryStep[] = [];

  for (const rule of rules) {
    switch (rule.kind) {
      case 'flat_base': {
        const paise = toPaise(rule.amount ?? 0);
        steps.push({
          kind: 'flat_base',
          label: 'Base',
          formula: formatPaise(paise),
          paise,
          matchedRowIndices: [],
        });
        break;
      }

      case 'per_item': {
        const group = rule.group ?? '';
        const rate = rule.amount ?? 0;
        const idx = rowsInGroup(rows, group);
        const qty = idx.reduce((sum, i) => sum + (Number(rows[i].quantity) || 0), 0);
        // Rate to paise first, then multiply by an integer count: no fractional paise can
        // appear, so there is nothing to round and nothing to lose.
        const paise = toPaise(rate) * qty;
        steps.push({
          kind: 'per_item',
          label: group,
          formula: `${formatPaise(toPaise(rate))} × ${qty} ${group}`,
          paise,
          matchedRowIndices: idx,
        });
        break;
      }

      case 'percent_of_value': {
        const group = rule.group ?? '';
        const percent = rule.percent ?? 0;
        const idx = rowsInGroup(rows, group);
        const revenuePaise = idx.reduce((sum, i) => sum + toPaise(Number(rows[i].revenue) || 0), 0);
        const paise = Math.round((revenuePaise * percent) / 100);
        steps.push({
          kind: 'percent_of_value',
          label: group,
          formula: `${percent}% × ${formatPaise(revenuePaise)} (${group})`,
          paise,
          matchedRowIndices: idx,
        });
        break;
      }

      default: {
        // Unreachable through the UI (the CHECK constraint in migration 028 rejects unknown
        // kinds at write time) and deliberately loud rather than skipped: a rule silently
        // dropped is a payout silently short.
        const bad = (rule as SalaryRule).kind;
        throw new Error(`Unsupported salary rule kind: ${String(bad)}`);
      }
    }
  }

  if (steps.length === 0) return { steps, totalPaise: null };

  return { steps, totalPaise: steps.reduce((sum, s) => sum + s.paise, 0) };
}

/** A one-line summary for a hub row: "₹2,000 base + 2 rules". */
export function describeRules(rules: SalaryRule[]): string {
  if (!rules.length) return 'Not set';
  const base = rules.find(r => r.kind === 'flat_base');
  const others = rules.filter(r => r.kind !== 'flat_base').length;
  const parts: string[] = [];
  if (base) parts.push(`${formatPaise(toPaise(base.amount ?? 0))} base`);
  if (others) parts.push(`${others} rule${others === 1 ? '' : 's'}`);
  return parts.join(' + ');
}

/**
 * The shared test vector — doc 07 §6, and
 * `tests/test_compute.py::test_salary_worked_example_matches_doc_07_exactly`:
 *
 *     ₹2,000 base + (₹20 × 14 haircuts) + (50% of ₹6,400 of facials) = ₹5,480
 *
 * Called from a dev-only assertion in the salary screen. If this throws, this file and
 * commission_calc.py have diverged and the owner's preview no longer matches what the AI will
 * tell the stylist — fix that before shipping anything else.
 */
export function salaryDevSelfCheck(): void {
  const rows: EarningRow[] = [
    { service_group: 'haircut', item_name: 'Haircut', quantity: 10, revenue: 2000 },
    { service_group: 'haircut', item_name: 'Kids Haircut', quantity: 4, revenue: 600 },
    { service_group: 'facial', item_name: 'Facial', quantity: 8, revenue: 6400 },
  ];
  const rules: SalaryRule[] = [
    { kind: 'flat_base', amount: 2000 },
    { kind: 'per_item', group: 'haircut', amount: 20 },
    { kind: 'percent_of_value', group: 'facial', percent: 50 },
  ];
  const { totalPaise, steps } = computeSalary(rows, rules);

  if (totalPaise !== 548000) {
    throw new Error(`salary self-check failed: expected 548000 paise (₹5,480), got ${totalPaise}`);
  }
  if (steps[1].paise !== 28000) {
    throw new Error(`salary self-check failed: per_item expected 28000 paise (₹280), got ${steps[1].paise}`);
  }
  if (steps[1].matchedRowIndices.join(',') !== '0,1') {
    throw new Error('salary self-check failed: per_item should match rows 0 and 1');
  }
}
