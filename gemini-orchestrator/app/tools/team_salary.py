"""What is Rahul's salary this month — the question that started all of this.

Reference: docs/architecture/07-analyst-agent.md §6; migration 028 (staff_salary_rules,
get_staff_earnings, get_effective_salary_rules); migration 032 (line_economics).

WHY A SECOND SALARY TOOL AND NOT AN ARGUMENT ON THE FIRST
--------------------------------------------------------------------------------------------
`tools/salary.py`'s get_my_salary is self-scoped BY CONSTRUCTION — it calls the `get_my_*`
wrappers, which take no user-id parameter at all, so there is nothing on its surface that could
be aimed at a colleague. That property is worth keeping exactly as it is, so asking about
someone else gets its own tool rather than a nullable argument on that one.

Migration 028 already shipped the owner-facing halves and nothing ever called them:

    get_staff_earnings(p_user_id, p_from, p_to)      SECURITY DEFINER. Self always; OWNER
                                                      anywhere in the org; MANAGER only for
                                                      someone at their current branch.
    get_effective_salary_rules(p_user_id, p_as_of)    RLS grants OWNER org-wide, MANAGER
                                                      their branch.

So this tool is composition, not new machinery. It deliberately reuses `salary.py`'s `_tag_rows`
for group matching and `services/compute`'s `compute_rules` for the arithmetic, so an owner's
preview screen, get_my_salary, and this answer cannot disagree about either membership or maths.

WHAT WENT WRONG BEFORE IT EXISTED
--------------------------------------------------------------------------------------------
An owner asked "what is Rahul's salary this month" and got, in order: a refusal (the prompt did
not know their role and hedged toward the stylist branch), two narration-linter fallbacks (the
analyst was routed to but its gateway is unprovisioned), and finally "₹0 commission" from
get_stylist_metrics summing a column that is 0.00 on every bill ever written.

Not one of those was a missing feature. Every part existed; nothing connected them.

WHY THE DISCLOSURE IS NOT OPTIONAL
--------------------------------------------------------------------------------------------
`get_staff_earnings` returns `qty * unit_price - line_discount_amount`, which ignores
`invoices.discount_amount`. On this salon's real data 14 of 92 bills carry a bill-level discount
and ZERO carry a line-level one — so the figure a naive read produces is computed on money the
salon never collected. `line_economics` (032) is where the apportioned share, the tax carve-out
and the price/rate-card anomalies live, and every one of them is stated in the answer rather
than silently folded in. An owner disagreeing with a number needs to see which numbers it was
built from.
"""
from __future__ import annotations

import logging
from datetime import date, datetime
from decimal import Decimal
from typing import Any, Optional

from google.adk.tools import ToolContext

from ..services.compute import ComputeError, compute_rules, prorate_flat_base
from ..supa import client_from_state, role_from_state
from ._util import IST, inr
from .salary import _describe_rule, _find_gaps, _tag_rows

logger = logging.getLogger("hivance.orchestrator.tools.team_salary")

# An owner draws profit, not a salary — there is no rule to look up and no payslip to issue, so
# they are excluded from "everyone" rather than listed with an empty result the model then has
# to explain. Asking about them by name still works.
_UNPAID_ROLES = {"OWNER"}

# Team pay is not a stylist's business. Kept in the tool BODY rather than by hiding the tool
# (doc 05 §8): a prompt-level hide is one jailbreak from being no gate, and it makes the refusal
# unexplainable. Their own figure is get_my_salary, which works for every role.
_ALLOWED_ROLES = {"OWNER", "MANAGER"}

# One card stays scannable; the structured payload carries everyone.
_MAX_CARD_ROWS = 10


def _resolve_period(period_from: str, period_to: str) -> tuple[date, date, str]:
    """ISO dates, or empty for the current month to date, in salon-local time.

    Returns DATEs rather than UTC instants because get_staff_earnings takes DATE parameters and
    resolves the timezone itself via public.org_timezone() — handing it a UTC timestamp would
    reintroduce the midnight-boundary bug that function exists to avoid.
    """
    today = datetime.now(IST).date()
    try:
        start = date.fromisoformat(period_from) if period_from else today.replace(day=1)
    except (TypeError, ValueError):
        start = today.replace(day=1)
    try:
        end = date.fromisoformat(period_to) if period_to else today
    except (TypeError, ValueError):
        end = today

    if end < start:
        start, end = end, start

    # Built from integer fields rather than %-d/%#d, which differ between platforms.
    if start.day == 1 and end == today:
        label = f"1 {start.strftime('%B')} – today"
    else:
        label = f"{start.day} {start.strftime('%b')} – {end.day} {end.strftime('%b %Y')}"
    return start, end, label


def _members(client: Any) -> list[dict]:
    """Active people in the caller's org, RLS-scoped. Same query the owner's salary screen uses."""
    try:
        res = (
            client.table("memberships")
            .select("user_id, role, users(full_name)")
            .eq("is_active", True)
            .execute()
        )
    except Exception:
        logger.warning("Membership lookup failed", exc_info=True)
        return []

    out: list[dict] = []
    for r in res.data or []:
        user = r.get("users") or {}
        name = (user.get("full_name") or "").strip()
        if not r.get("user_id"):
            continue
        out.append({
            "user_id": r["user_id"],
            "name": name or "Unnamed",
            "role": (r.get("role") or "").strip().upper(),
        })
    return out


def _match(members: list[dict], staff_name: str) -> tuple[list[dict], Optional[dict]]:
    """Resolve a typed name to people. Returns (matched, error_envelope_or_None).

    Case-insensitive substring, because owners type "rio" for "Rio Fernandes". An unresolvable
    name returns the roster so the model can ask "did you mean…" in one turn instead of the
    three it took before this tool existed.
    """
    wanted = (staff_name or "").strip().lower()
    payable = [m for m in members if m["role"] not in _UNPAID_ROLES]

    if not wanted:
        if not payable:
            return [], {
                "ok": False,
                "reason": "no_staff",
                "message": (
                    "Nobody in this salon is set up as staff yet, so there is no pay to work "
                    "out. Add the team under More → Staff first."
                ),
            }
        return payable, None

    hits = [m for m in members if wanted in m["name"].lower()]
    if not hits:
        return [], {
            "ok": False,
            "reason": "no_such_staff",
            "searched_for": staff_name,
            "people_here": [m["name"] for m in payable],
            "message": (
                f"Nobody called '{staff_name}' works here. Say who is actually on the team and "
                "offer the closest name from people_here — do not guess, and do not report a "
                "figure for somebody else."
            ),
        }
    if len(hits) > 1:
        return [], {
            "ok": False,
            "reason": "ambiguous_staff",
            "searched_for": staff_name,
            "candidates": [m["name"] for m in hits],
            "message": (
                f"More than one person matches '{staff_name}'. Ask which one — this is a pay "
                "figure, so guessing is not acceptable."
            ),
        }
    return hits, None


def _disclosure(client: Any, user_ids: list[str], start: date, end: date) -> dict[str, dict]:
    """Per-person discount and anomaly summary from line_economics (migration 032).

    Best-effort ON PURPOSE. The pay figure itself comes from get_staff_earnings and
    compute_rules; this only adds what must be DISCLOSED alongside it. If the view is
    unreachable the answer degrades to "discounts not verified" rather than to a wrong number —
    a missing caveat is recoverable, a wrong wage is not.
    """
    out: dict[str, dict] = {}
    if not user_ids:
        return out
    try:
        res = (
            client.table("line_economics")
            .select(
                "staff_user_id, line_discount, bill_discount_share, tax_amount, "
                "rate_card_value, commission_base, price_deviates, is_custom_line, "
                "item_name, catalog_price, unit_price"
            )
            .in_("staff_user_id", user_ids)
            .eq("status", "COMPLETED")
            .gte("created_at", start.isoformat())
            .lte("created_at", f"{end.isoformat()}T23:59:59.999999+05:30")
            .execute()
        )
    except Exception:
        logger.warning("line_economics unavailable; answering without disclosure", exc_info=True)
        return out

    for r in res.data or []:
        sid = r.get("staff_user_id")
        if not sid:
            continue
        d = out.setdefault(sid, {
            "line_discount_total": 0.0,
            "shared_bill_discount_total": 0.0,
            "tax_carved_total": 0.0,
            "rate_card_total": 0.0,
            "lines_with_line_discount": 0,
            "lines_with_shared_discount": 0,
            "price_anomalies": [],
            "no_rate_card_lines": 0,
        })
        ld = float(r.get("line_discount") or 0)
        bd = float(r.get("bill_discount_share") or 0)
        d["line_discount_total"] += ld
        d["shared_bill_discount_total"] += bd
        d["tax_carved_total"] += float(r.get("tax_amount") or 0)
        d["rate_card_total"] += float(r.get("rate_card_value") or 0)
        if ld:
            d["lines_with_line_discount"] += 1
        if bd:
            d["lines_with_shared_discount"] += 1
        if r.get("is_custom_line"):
            d["no_rate_card_lines"] += 1
        if r.get("price_deviates"):
            d["price_anomalies"].append({
                "item_name": r.get("item_name"),
                "billed_at": float(r.get("unit_price") or 0),
                "rate_card": float(r.get("catalog_price") or 0),
            })

    for d in out.values():
        for k in ("line_discount_total", "shared_bill_discount_total",
                  "tax_carved_total", "rate_card_total"):
            d[k] = round(d[k], 2)
    return out


def _summarize_rows(rows: list[dict]) -> tuple[list[dict], str]:
    """What somebody actually did, whether or not anyone has said how they are paid — the half
    the owner needs in order to state a rule in the first place. Shared by the no-rule-at-all
    path and the normal per-span path so both describe recorded work identically."""
    performed: dict[str, dict] = {}
    for r in rows:
        name = (r.get("item_name") or "Unknown service").strip()
        e = performed.setdefault(name, {"count": 0, "value": 0.0})
        e["count"] += int(float(r.get("quantity") or 0))
        e["value"] += float(r.get("revenue") or 0)
    breakdown = [
        {"item_name": n, "count": v["count"], "value": round(v["value"], 2)}
        for n, v in sorted(performed.items(), key=lambda kv: kv[1]["value"], reverse=True)
    ]
    summary = ", ".join(f"{b['count']} {b['item_name']}" for b in breakdown) or "nothing recorded"
    return breakdown, summary


def _assumptions(
    disc: dict,
    services_counted: int,
    unmatched: Optional[list[dict]] = None,
    unmatched_value: float = 0.0,
    rule_gap: Optional[dict] = None,
) -> list[str]:
    """The caveats an owner needs in order to argue with the number.

    doc 09 §3 makes `groups[].excluded` required for exactly this reason — the disagreement is
    almost never about the arithmetic, it is about what was counted.
    """
    notes = ["Completed bills only — drafts, cancellations and refunds never pay.",
             f"{services_counted} recorded service line(s) in this period."]

    # Listed FIRST among the caveats because it is the one that changes what somebody is paid.
    if unmatched:
        named = ", ".join(
            f"{u['quantity']}x {u['item_name']}" for u in unmatched[:6] if u.get("item_name")
        )
        notes.insert(0, (
            f"⚠ {len(unmatched)} service line(s) worth {inr(unmatched_value)} matched NO rule "
            f"and earned nothing: {named}. That may be correct, or the rule may be missing a "
            "service — say so and ask, rather than leaving it out of the answer."
        ))
    # Listed even before that — "no rule existed for part of this period" is a more severe
    # version of the same problem unmatched work is (migration 039's anomalies.rule_gap).
    if rule_gap and rule_gap.get("gap_periods"):
        ranges = ", ".join(f"{g['gap_from']} to {g['gap_to']}" for g in rule_gap["gap_periods"])
        notes.insert(0, (
            f"⚠ No pay rule was on file at all for {ranges} — {inr(rule_gap.get('gap_value') or 0)} "
            "of recorded work fell inside that gap and is NOT included in the figure below. That "
            "may be correct (nobody had set a rule yet), or a rule may need to be backdated to "
            "cover it — say so and ask, do not silently fold it into the total or drop it."
        ))
    if not disc:
        notes.append(
            "Discounts could not be verified for this answer — say so rather than implying "
            "there were none."
        )
        return notes

    ld, bd = disc["line_discount_total"], disc["shared_bill_discount_total"]
    if ld:
        notes.append(
            f"{inr(ld)} of per-line discount across {disc['lines_with_line_discount']} line(s)."
        )
    if bd:
        notes.append(
            f"{inr(bd)} is this person's share of bill-level discounts on "
            f"{disc['lines_with_shared_discount']} line(s) — those bills may also have carried "
            "other people's services, so the discount is split by line value, not charged whole "
            "to one person."
        )
    if not ld and not bd:
        notes.append("No discounts were given on any of these services.")
    if disc["tax_carved_total"]:
        notes.append(
            f"{inr(disc['tax_carved_total'])} of tax was carved out; pay is computed on the "
            "pre-tax value, because tax was never the salon's money."
        )
    if disc["no_rate_card_lines"]:
        notes.append(
            f"{disc['no_rate_card_lines']} line(s) were typed in by hand and have no rate card, "
            "so they were counted at the price entered on the bill."
        )
    for a in disc["price_anomalies"][:5]:
        notes.append(
            f"'{a['item_name']}' was billed at {inr(a['billed_at'])} but the menu says "
            f"{inr(a['rate_card'])} — worth checking before paying on it."
        )
    return notes


def validate_rules_override(raw: Any) -> tuple[list[dict], Optional[str]]:
    """Check a model-supplied rule list before it can produce a figure.

    Returns (rules, error_message). Mirrors migration 028's `is_valid_salary_rules` CHECK and
    commission_calc's SUPPORTED_RULE_KINDS — three gates on one vocabulary, which is the pattern
    doc 07 asks for. Validated HERE rather than relying on compute_rules to throw, because the
    model needs to be told which field it left out, not that arithmetic failed.
    """
    if not raw:
        return [], None
    if not isinstance(raw, list):
        return [], "rules_override must be a list of rule objects."

    required = {
        "flat_base": ("amount",),
        "per_item": ("group", "amount"),
        "percent_of_value": ("group", "percent"),
    }
    out: list[dict] = []
    for r in raw:
        if not isinstance(r, dict):
            return [], f"Each rule must be an object; got {r!r}."
        kind = r.get("kind")
        if kind not in required:
            return [], (
                f"Unknown rule kind {kind!r}. Use flat_base (a fixed amount), per_item "
                "(₹ per service in a group) or percent_of_value (a share of what a group billed)."
            )
        for field in required[kind]:
            if r.get(field) in (None, ""):
                return [], f"Rule {kind!r} needs {field!r}."
        if kind == "percent_of_value":
            try:
                pct = float(r["percent"])
            except (TypeError, ValueError):
                return [], "percent must be a number."
            if not 0 <= pct <= 100:
                return [], f"percent must be between 0 and 100; got {pct}."
        out.append(dict(r))
    return out, None


def _one_person(client: Any, person: dict, start: date, end: date,
                disc_by_user: dict[str, dict],
                rules_override: Optional[list[dict]] = None) -> dict:
    """Rules x recorded facts for one person, across every rule that actually applied inside
    [start, end].

    A saved rule is resolved via get_salary_rule_segments (migration 039) rather than a single
    "rule as of the period end" lookup — a raise, or a change in pay cycle, mid-period is a
    normal thing for an Indian salon to do, and applying only the latest rule to the whole span
    would silently disagree with the real payslip (compute_payroll_core/compute_payroll, SQL,
    migrations 033/034/039), which already segments this way. Each segment is computed under
    its OWN rule and its OWN pay cycle, then summed — mirroring that SQL function step for step.

    A what-if (rules_override) stays a single hypothetical rule over the whole range: it has no
    saved interval or cycle to segment by, and nothing is saved regardless.

    Never returns a figure it cannot derive.
    """
    uid = person["user_id"]
    gap_periods: list[dict] = []
    gap_value = Decimal(0)

    if rules_override:
        # A what-if. Nothing is saved, and the caller is told so in the payload — the model must
        # not present a hypothetical as what somebody is owed. No pay-cycle concept exists in
        # the what-if schema, so it is never prorated.
        spans = [{
            "segment_from": start, "segment_to": end,
            "rules": rules_override, "pay_cycle_type": "NONE", "pay_cycle_days": None,
            "effective_from": None,
        }]
        rule_source = "what_if"
    else:
        rule_source = "saved"
        try:
            res = client.rpc(
                "get_salary_rule_segments",
                {"p_user_id": uid, "p_from": start.isoformat(), "p_to": end.isoformat()},
            ).execute()
            raw_segments = res.data or []
        except Exception:
            logger.warning("Segment lookup failed for %s", uid, exc_info=True)
            raw_segments = []

        spans = [{
            "segment_from": date.fromisoformat(str(s["segment_from"])),
            "segment_to": date.fromisoformat(str(s["segment_to"])),
            "rules": s.get("rules") or [],
            "pay_cycle_type": s.get("pay_cycle_type") or "NONE",
            "pay_cycle_days": s.get("pay_cycle_days"),
            "effective_from": s.get("effective_from"),
        } for s in raw_segments]

        # Gap detection: dates in [start, end] with no covering segment at all — newly possible
        # now that a rule can be closed without an immediate successor (migration 039). Distinct
        # from "no rule at all" below (zero spans) and from unmatched work below (a rule existed
        # but a line matched none of its groups) — this is "no rule existed for this stretch."
        if spans:
            gap_periods = _find_gaps(start, end, spans)
            for gp in gap_periods:
                try:
                    res = client.rpc(
                        "get_staff_earnings",
                        {"p_user_id": uid, "p_from": gp["gap_from"], "p_to": gp["gap_to"]},
                    ).execute()
                    gap_value += sum(
                        Decimal(str(r.get("revenue") or 0)) for r in (res.data or [])
                    )
                except Exception:
                    logger.warning("Gap earnings lookup failed for %s", uid, exc_info=True)

    if not spans:
        # No rule ever covered any part of this range. Fetch the whole range's work so the
        # owner can see what to base a rule on — the absence, never a zero (migration 028's
        # header, tools/salary.py:198).
        try:
            res = client.rpc(
                "get_staff_earnings",
                {"p_user_id": uid, "p_from": start.isoformat(), "p_to": end.isoformat()},
            ).execute()
            rows = res.data or []
        except Exception as exc:
            return {"name": person["name"], "ok": False, "reason": "read_failed",
                    "message": f"Could not read {person['name']}'s recorded services: {exc}"}
        breakdown, summary = _summarize_rows(rows)
        disc = disc_by_user.get(uid, {})
        return {
            "name": person["name"],
            "role": person["role"],
            "ok": False,
            "reason": "no_rule",
            "services_performed": breakdown,
            "services_summary": summary,
            "assumptions": _assumptions(disc, len(rows)),
            "message": (
                f"No pay rule is recorded for {person['name']}, so there is no figure to report "
                f"— but their work IS recorded: {summary}. Say exactly that, show what they did, "
                "and ask how they are paid (a base amount, ₹ per service, or a share of the "
                "bill). Then offer to save it under More → Salaries & commission. You must NOT "
                "state or imply an amount, and you must NOT say they earned ₹0."
            ),
        }

    # ── Per span: the rule that applied, the work inside that span, cycle proration ────────
    multi_span = len(spans) > 1
    all_rows: list[dict] = []
    all_steps: list[dict] = []
    all_groups: list[str] = []
    gross = Decimal(0)

    for sp in spans:
        try:
            res = client.rpc(
                "get_staff_earnings",
                {"p_user_id": uid, "p_from": sp["segment_from"].isoformat(),
                 "p_to": sp["segment_to"].isoformat()},
            ).execute()
            rows = res.data or []
        except Exception as exc:
            return {"name": person["name"], "ok": False, "reason": "read_failed",
                    "message": f"Could not read {person['name']}'s recorded services: {exc}"}

        all_rows.extend(rows)
        all_groups.extend(r.get("group") for r in sp["rules"] if r.get("group"))

        try:
            what_if = compute_rules(_tag_rows(rows, sp["rules"]), sp["rules"])
        except ComputeError as exc:
            return {"name": person["name"], "ok": False, "reason": "bad_rule", "message": str(exc)}

        for s in what_if.steps:
            amount = s.result.value
            if s.kind == "flat_base" and amount is not None and sp["pay_cycle_type"] != "NONE":
                amount = prorate_flat_base(
                    amount, sp["segment_from"], sp["segment_to"],
                    sp["pay_cycle_type"], sp["pay_cycle_days"],
                )
            step_out = {
                "kind": s.kind,
                "label": s.label,
                "formula": s.result.formula,
                "amount": str(amount) if amount is not None else None,
                # Which rows fed this step, so "which 24 haircuts?" needs no second query.
                # Resolved against THIS span's own rows — matched_row_indices are always local
                # to whichever row list produced them (see commission_calc._original_index).
                "items": [
                    {"item_name": rows[i].get("item_name"),
                     "quantity": rows[i].get("quantity"),
                     "value": rows[i].get("revenue")}
                    for i in s.matched_row_indices if i < len(rows)
                ],
            }
            if multi_span:
                step_out["segment_from"] = sp["segment_from"].isoformat()
                step_out["segment_to"] = sp["segment_to"].isoformat()
            all_steps.append(step_out)
            if amount is not None:
                gross += amount

    breakdown, summary = _summarize_rows(all_rows)
    disc = disc_by_user.get(uid, {})

    # ── Work that NO rule (in any span) covered ─────────────────────────────────────────────
    # The first live run of this tool found it immediately: Rio's saved rule is
    # {flat_base 5000, per_item "haircut" 10}, and the only service recorded was a Beard Trim.
    # So ₹100 of real work matched nothing and earned nothing — correctly, per the rule as
    # written, but invisibly.
    #
    # Checked directly against every span's rule groups combined (the same case-insensitive
    # substring test _tag_rows uses), rather than by re-assembling per-step matched indices
    # across spans — a row is either covered by SOMETHING that applied during this period, or
    # it is reported. This is also what compute_payroll_core (SQL, migration 039) does, so the
    # AI's notion of "unmatched" and the real payslip's cannot diverge.
    needles = [str(g).strip().lower() for g in all_groups if g]
    unmatched = [
        r for r in all_rows
        if not any(n and n in str(r.get("service_group") or r.get("item_name") or "").lower()
                   for n in needles)
    ]
    unmatched = [
        {"item_name": r.get("item_name"), "quantity": r.get("quantity"), "value": r.get("revenue")}
        for r in unmatched
    ]
    unmatched_value = round(sum(float(u["value"] or 0) for u in unmatched), 2)

    if gap_periods and float(gap_value) == 0 and gross == 0 and not all_steps:
        # Every span produced nothing AND the range is entirely gaps — treat like no_rule.
        return {
            "name": person["name"], "ok": False, "reason": "no_rule",
            "services_performed": breakdown, "services_summary": summary,
            "message": f"{person['name']}'s saved rule produced no steps, so there is no figure "
                       "to report. Do NOT say they earned zero.",
        }

    last_span = spans[-1]
    result = {
        "name": person["name"],
        "role": person["role"],
        "ok": True,
        "total": str(gross),
        "total_display": inr(float(gross)),
        "rule_source": rule_source,
        "rule_description": _describe_rule(last_span["rules"]),
        "rule_effective_from": last_span["effective_from"],
        # Present only on a what-if. The CLIENT posts this back verbatim to
        # POST /api/ai/salary-rule/accept if the owner accepts it — the model proposes, the owner
        # confirms what they can see, and the server writes. The model never holds the write, so a
        # misparsed "₹20 per haircut" cannot become a saved 20%-of-revenue rule without somebody
        # seeing the derivation it produces first.
        **({"pending_rule": {"staff_user_id": uid, "rules": rules_override}} if rules_override else {}),
        "steps": all_steps,
        "services_performed": breakdown,
        "services_summary": summary,
        "services_counted": len(all_rows),
        "unmatched_services": unmatched,
        "unmatched_value": unmatched_value,
    }
    if gap_periods:
        result["rule_gap"] = {
            "gap_periods": gap_periods,
            "gap_value": round(float(gap_value), 2),
        }
    result["assumptions"] = _assumptions(disc, len(all_rows), unmatched, unmatched_value, result.get("rule_gap"))
    return result


def get_staff_salary(
    staff_name: str,
    period_from: str,
    period_to: str,
    rules_override: list[dict],
    tool_context: ToolContext,
) -> dict:
    """Work out what a NAMED colleague, or the whole team, is owed for any date range — either
    from their saved pay rule, or from a rule the owner just described out loud.

    Owner/Manager only. Use this whenever they ask about somebody ELSE's pay or about
    everyone's — "what is Rahul's salary this month", "what do I owe the team", "how much
    for Rio from 1 June to today". For their OWN pay use get_my_salary instead.

    Returns the full derivation: which services were counted, the rule applied, every discount,
    tax carve-out and price anomaly that affected the figure, and any work no rule covered. If
    nobody has recorded how a person is paid it returns their recorded WORK and no figure —
    never ₹0.

    Args:
        staff_name: Who to report on. Partial names are fine ("rio"). Empty string = every
            person who can be paid (the owner is excluded — owners draw profit, not salary).
        period_from: ISO date "YYYY-MM-DD" to start from. Empty string = the 1st of this month.
        period_to: ISO date "YYYY-MM-DD" to end on, inclusive. Empty string = today.
        rules_override: Pass an EMPTY LIST to use whatever rule is saved for them — that is the
            normal case. Pass rules to work out a what-if from something the owner just told you,
            e.g. "50% of haircuts, ₹10 a trim and ₹5,000 base" becomes
            [{"kind":"flat_base","amount":5000},
             {"kind":"percent_of_value","group":"haircut","percent":50},
             {"kind":"per_item","group":"trim","amount":10}].
            Nothing is saved — the reply offers the owner a chance to accept it. Only these three
            kinds exist: flat_base (amount), per_item (group, amount), percent_of_value
            (group, percent). Never invent a fourth.
    """
    role = role_from_state(tool_context.state)
    if role not in _ALLOWED_ROLES:
        return {
            "ok": False,
            "reason": "not_permitted",
            "message": (
                "Other people's pay is available to salon owners and managers. If they asked "
                "about their own, use get_my_salary — that works for every role."
            ),
        }

    overrides, rule_err = validate_rules_override(rules_override)
    if rule_err:
        return {
            "ok": False,
            "reason": "bad_rule",
            "message": (
                f"{rule_err} Ask the owner to restate how the person is paid, then try again — "
                "do not guess at the missing part."
            ),
        }

    client = client_from_state(tool_context.state)
    start, end, period_label = _resolve_period(period_from, period_to)

    people, err = _match(_members(client), staff_name)
    if err:
        err["period"] = period_label
        return err

    # A what-if against the whole team would silently apply one person's proposed rule to
    # everybody, and the accept payload could only name one of them. Refuse rather than produce a
    # figure whose scope is ambiguous.
    if overrides and len(people) > 1:
        return {
            "ok": False,
            "reason": "what_if_needs_one_person",
            "period": period_label,
            "people_here": [p["name"] for p in people],
            "message": (
                "A what-if rule applies to one person at a time. Ask which of them this rule is "
                "for, then call again with their name."
            ),
        }

    disc_by_user = _disclosure(client, [p["user_id"] for p in people], start, end)
    results = [
        _one_person(client, p, start, end, disc_by_user, overrides or None) for p in people
    ]

    payable = [r for r in results if r.get("ok")]
    unset = [r for r in results if r.get("reason") == "no_rule"]
    total = sum(float(r["total"]) for r in payable)

    if len(results) == 1 and results[0].get("ok"):
        # Exactly one named person: show the real per-step breakdown, the same shape
        # get_my_salary's card already uses — not a single "person: total" row. That
        # inconsistency was the whole reason "my own pay" looked more complete than "Rio's
        # pay" for the identical question asked about someone else.
        r = results[0]
        card_rows = [
            {"label": s["label"], "value": inr(float(s["amount"])) if s.get("amount") is not None else "—",
             "detail": s.get("formula")}
            for s in r.get("steps", [])
        ]
        card_rows.append({"label": f"Total · {period_label}", "value": r["total_display"], "emphasis": True})
        if r.get("unmatched_services"):
            named = ", ".join(
                f"{u['quantity']}× {u['item_name']}" for u in r["unmatched_services"][:4] if u.get("item_name")
            )
            card_rows.append({"label": "Not covered by any rule",
                              "value": inr(r["unmatched_value"]), "detail": named})
        if r.get("rule_gap"):
            ranges = ", ".join(f"{g['gap_from']} to {g['gap_to']}" for g in r["rule_gap"]["gap_periods"])
            card_rows.append({"label": "No rule on file for part of this period",
                              "value": inr(r["rule_gap"]["gap_value"]), "detail": ranges})
    elif len(results) == 1:
        r = results[0]
        card_rows = [{"label": r["name"], "value": "no rule set", "detail": r.get("services_summary")}]
    else:
        # Everyone: a table of per-person totals — a row here is one person's total, so this
        # stays a table rather than a derivation.
        card_rows = []
        for r in results[:_MAX_CARD_ROWS]:
            if r.get("ok"):
                card_rows.append({"label": r["name"], "value": r["total_display"],
                                  "detail": r.get("rule_description")})
            else:
                card_rows.append({"label": r["name"], "value": "no rule set",
                                  "detail": r.get("services_summary")})
        if len(payable) > 1:
            card_rows.append({"label": f"Total · {period_label}", "value": inr(total),
                              "emphasis": True})
        if not card_rows:
            card_rows = [{"label": "Nobody to report on", "value": period_label}]

    # Pre-composed so the words and the card carry the same digits, and so tools/pay_guard.py has
    # a deterministic sentence to substitute if the model's own prose fails the digit check.
    if payable:
        spoken = "; ".join(f"{r['name']} {r['total_display']}" for r in payable)
        spoken = f"For {period_label}: {spoken}."
        if len(payable) > 1:
            spoken += f" That is {inr(total)} in total."
    else:
        spoken = f"For {period_label} nobody has a saved pay rule, so there is no figure to give."
    if unset:
        spoken += (
            " No rule is recorded for "
            + ", ".join(r["name"] for r in unset)
            + " — their work is recorded but their pay cannot be worked out yet."
        )

    # A what-if for one person: surface the accept affordance. The payload the client posts back
    # is the SAME object shown in the card, so what gets saved is what the owner approved.
    pending = results[0].get("pending_rule") if (overrides and results) else None

    # NO card actions are emitted yet, deliberately.
    #
    # The server half is ready — `pending_rule` below is exactly what
    # POST /api/ai/salary-rule/accept expects — but the chat client is not.
    # chat/messages/CardMessage.tsx dispatches `onAction(action.prompt)` straight into the send
    # function, and these actions carry a `payload` rather than a `prompt`. Emitting them today
    # would render a "Save as their rule" button that sends an undefined message: a dead control on
    # a card about somebody's pay, which is worse than no control.
    #
    # So until CardMessage learns to POST a payload, the model points at the Salaries screen
    # instead (see `guidance`). Flip this on in the same change that wires the client.
    actions = None
    if pending and results[0].get("ok"):
        pending = {**pending, "effective_from": start.isoformat()}
        results[0]["pending_rule"] = pending

    return {
        "ok": True,
        "period": period_label,
        "period_from": start.isoformat(),
        "period_to": end.isoformat(),
        "is_what_if": bool(overrides),
        "people": results,
        "people_with_a_rule": len(payable),
        "people_without_a_rule": len(unset),
        "total": str(round(total, 2)) if payable else None,
        "total_display": inr(total) if payable else None,
        "spoken_text": spoken,
        "guidance": (
            "This is an estimate for planning, not a payroll document. State the assumptions "
            "listed against each person — especially any discount, because pay is computed on "
            "the rate card unless the salon's discount policy says otherwise. For anyone with "
            "reason='no_rule', report their recorded WORK and ask how they are paid; never "
            "state or imply ₹0."
            + (
                " This was a WHAT-IF from the rule they just described — NOTHING HAS BEEN SAVED. "
                "Show the derivation, then say that to make it their actual rule they set it under "
                "More → Salaries & commission, where they can also see which services it covers "
                "before saving. Do not claim it is saved, and do not say this is what the person "
                "is owed."
                if overrides else ""
            )
        ),
        # kind is "staff_pay", NOT "derivation" — see the note at tools/salary.py's
        # ui_card. Short version: `derivation` names the answer/steps shape from
        # services/narration/cards.py, this is the title/rows shape, and the frontend
        # dispatched on the tag and crashed the whole app on `answer.label`.
        #
        # For this tool the mismatch was also semantic. A row here is one PERSON's
        # total, so a multi-person card is a table, not a derivation — forcing it into
        # `steps` would misname per-person totals as steps of a single sum. The actual
        # per-person working travels in rows[].detail and in `people[].steps`.
        "ui_card": {
            "kind": "staff_pay",
            "title": (
                f"What-if · {results[0]['name']} · {period_label}"
                if overrides and results else f"Staff pay · {period_label}"
            ),
            "rows": card_rows,
            "footer": (
                "Nothing saved yet — this is what that rule would have paid."
                if overrides
                else f"{len(payable)} with a saved rule, {len(unset)} without. Estimate for "
                     "planning, not a payroll document."
            ),
            **({"actions": actions} if actions else {}),
        },
    }
