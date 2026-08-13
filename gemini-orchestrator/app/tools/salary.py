"""The staff-facing salary answer — doc 07 §6, the highest-stakes output in the system.

"What is my salary this month, and how did you get that?" asked by a stylist on their own
phone. Every other money tool in this package answers a question an OWNER has about the salon;
this one answers a question a person has about themselves, which makes three things different.

WHY THIS DOES NOT READ commission_earned
--------------------------------------------------------------------------------------------
`calculate_commissions` (tools/commission.py) sums invoice_line_items.commission_earned. That
column is 0.00 on every bill ever raised in this product — nothing has ever written it — so an
answer built on it reports ₹0 to everyone, confidently.

So salary here is rules × recorded FACTS: quantities and prices, which are real on every bill
going back to the beginning. Two consequences worth knowing: historical months are answerable
with no backfill, and fixing commission_earned later changes none of these answers.

WHY THE READ GOES THROUGH AN RPC AND NOT THROUGH THE TABLE
--------------------------------------------------------------------------------------------
Migration 024 scopes a STAFF read of invoice_line_items to bills that person CREATED. Earnings
attach to who PERFORMED the service (staff_user_id). On a counter where one person bills while
others work the chairs those are different rows, so querying the table directly returns a
subset of someone's own work — silently, with no error. `get_my_earnings()` (migration 028) is
SECURITY DEFINER precisely to close that, and it takes no user-id argument at all, so this tool
has no parameter that could be aimed at a colleague.

WHERE THE RULE COMES FROM, IN ORDER
--------------------------------------------------------------------------------------------
1. `staff_salary_rules` — what the owner actually set. Authoritative.
2. `ai_user_memory` — how it was worked out before, if the owner once told the assistant. Used
   ONLY when 1 is absent, and the answer says so out loud.
3. Neither — ASK. Never guess, and never render ₹0.

That last point is the whole reason `CommissionWhatIf.total` is Optional upstream: "no rule
matched" and "you earned nothing" are different facts, and presenting the first as the second
is the worst output this feature could produce.
"""
from __future__ import annotations

import json
import re
from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Any, Optional

from google.adk.tools import ToolContext

from ..services.compute import ComputeError, compute_rules, prorate_flat_base
from ..services.compute.commission_calc import SUPPORTED_RULE_KINDS
from ..supa import client_from_state, uid_from_state
from ._util import IST, inr

# Memory keys the owner-facing flow already uses for pay rules — prompts.py offers
# "I pay ₹20 per haircut" as a canonical remember_preference example, so this is where a
# previously-stated rule actually lands.
_MEMORY_RULE_KEYS = ("commission_rule", "salary_rule", "commission_rules", "salary_rules")


def _month_bounds(month: str) -> tuple[date, date, str]:
    """'YYYY-MM' (or empty = current) to (first_day, last_day, label), in salon-local time.

    Returns DATEs rather than the UTC ISO timestamps _util.month_range gives, because
    get_my_earnings takes DATE parameters and resolves the timezone itself via
    public.org_timezone() — passing a UTC instant would re-introduce the boundary bug that
    function exists to avoid.
    """
    now = datetime.now(IST)
    year, mon = now.year, now.month
    if month:
        try:
            parts = str(month).split("-")
            year, mon = int(parts[0]), int(parts[1])
        except (ValueError, IndexError):
            year, mon = now.year, now.month

    first = date(year, mon, 1)
    nxt = date(year + (mon // 12), (mon % 12) + 1, 1)
    return first, nxt - timedelta(days=1), first.strftime("%B %Y")


def _tag_rows(rows: list[dict], rules: list[dict]) -> list[dict]:
    """Attach a `group` to each row for every rule group it belongs to.

    compute_rules never infers group membership — it reads the tag the caller set (doc 07 §5:
    group membership is stated, not silently assumed). So the matching decision is made here,
    once, and it is case-insensitive substring: a group of "haircut" covers "Haircut", "Kids
    Haircut" and "haircut + wash".

    Substring rather than exact, because salon catalogues are hand-typed — the same cut is
    "Haircut", "Hair Cut" and "H.Cut" across three branches, and an owner who says "₹20 per
    haircut" means all of them. It is also what tools/commission.py:50 already does
    (`keyword in name.lower()`) and what salon-erp-base/src/lib/salary.ts mirrors, so the
    owner's preview screen and this answer agree about membership as well as arithmetic.

    A row matching two groups is emitted once per group. That is deliberate: if an owner writes
    overlapping rules, both must apply and both must be visible in the derivation, rather than
    one silently winning.

    Each tagged row also carries `_row_index`: its position in the ORIGINAL `rows` list. This
    tagged list is neither the same length (non-matching rows are dropped) nor the same order
    (a row matching two groups is emitted twice) as `rows` — so `compute_rules`'s
    `matched_row_indices` must trace back through this field rather than its own position in
    this list, or "which 14 haircuts?" answers the wrong question the moment the match set is
    partial (some rows match, some don't — the normal case, not the exception).
    """
    groups = [str(r.get("group") or "").strip().lower() for r in rules if r.get("group")]
    tagged: list[dict] = []
    for i, row in enumerate(rows):
        haystack = str(row.get("service_group") or row.get("item_name") or "").lower()
        for g in groups:
            if g and g in haystack:
                tagged.append({
                    "group": g,
                    # to_decimal refuses floats, and PostgREST hands NUMERIC back as a string,
                    # so these stay strings all the way into compute.
                    "quantity": str(row.get("quantity") or 0),
                    "revenue": str(row.get("revenue") or 0),
                    "item_name": row.get("item_name"),
                    "_row_index": i,
                })
    return tagged


def _rules_from_memory(client: Any) -> tuple[Optional[list[dict]], Optional[str]]:
    """A previously-stated pay rule from ai_user_memory, if one is parseable.

    Returns (rules, label). Only structured JSON in the documented rule shape is accepted — a
    remembered sentence like "I pay him well" is not a pay rule, and guessing a number out of
    prose is exactly the failure mode this whole module is built to avoid.
    """
    try:
        res = client.table("ai_user_memory").select("key, value, label").execute()
    except Exception:
        return None, None

    for row in res.data or []:
        if str(row.get("key") or "").strip().lower() not in _MEMORY_RULE_KEYS:
            continue
        raw = row.get("value")
        try:
            parsed = json.loads(raw) if isinstance(raw, str) else raw
        except (TypeError, ValueError):
            continue
        if isinstance(parsed, dict):
            parsed = [parsed]
        if not isinstance(parsed, list) or not parsed:
            continue
        if all(isinstance(r, dict) and r.get("kind") in SUPPORTED_RULE_KINDS for r in parsed):
            return parsed, (row.get("label") or "").strip() or None

    return None, None


def _find_gaps(start: date, end: date, spans: list[dict]) -> list[dict]:
    """Sub-ranges inside [start, end] not covered by any span (each a dict with at least
    `segment_from`/`segment_to` date keys), in order.

    Shared by get_my_salary here and team_salary.py's _one_person — both resolve a person's
    rule via get_salary_rule_segments (migration 039) and need the same "which dates had
    nothing on file at all" calculation. Assumes spans are non-overlapping, which
    staff_salary_rules' EXCLUDE constraint guarantees — walks them in date order and reports
    every jump as a gap, including one at the very end if the last span doesn't reach `end`.
    """
    gaps: list[dict] = []
    cursor = start
    for sp in sorted(spans, key=lambda s: s["segment_from"]):
        if sp["segment_from"] > cursor:
            gaps.append({"gap_from": cursor.isoformat(),
                        "gap_to": (sp["segment_from"] - timedelta(days=1)).isoformat()})
        cursor = max(cursor, sp["segment_to"] + timedelta(days=1))
    if cursor <= end:
        gaps.append({"gap_from": cursor.isoformat(), "gap_to": end.isoformat()})
    return gaps


def _describe_rule(rules: list[dict]) -> str:
    """"₹2,000 base, ₹20 per haircut, 50% of facial" — for the card footer and the spoken line."""
    parts: list[str] = []
    for r in rules:
        kind = r.get("kind")
        if kind == "flat_base":
            parts.append(f"{inr(float(r.get('amount') or 0))} base")
        elif kind == "per_item":
            parts.append(f"{inr(float(r.get('amount') or 0))} per {r.get('group')}")
        elif kind == "percent_of_value":
            parts.append(f"{r.get('percent')}% of {r.get('group')}")
    return ", ".join(parts)


def get_my_salary(month: str, tool_context: ToolContext) -> dict:
    """Work out the signed-in user's OWN pay for a month, and show the full derivation.

    Use this whenever the person asks about their own earnings, salary, commission or payout —
    "what's my salary this month?", "how much have I made?", "how was that calculated?",
    "which haircuts did you count?". It is always about the caller themselves and can never
    report on anyone else, whatever role they hold.

    Do NOT use this for a question about a named colleague or about the whole team — that is
    get_staff_salary, which is owner/manager-only.

    Args:
        month: Target month "YYYY-MM" (e.g. "2026-08"). Empty string = the current month.
    """
    client = client_from_state(tool_context.state)
    uid = uid_from_state(tool_context.state)
    first, last, label = _month_bounds(month)

    # ── The rule(s) ─────────────────────────────────────────────────────────────────────
    # get_salary_rule_segments (migration 039), not a single "rule as of month end" lookup —
    # a raise, or a change in pay cycle, mid-month is normal, and applying only the latest rule
    # to the whole month would silently disagree with the real payslip (compute_payroll_core,
    # SQL, migrations 033/034/039), which already segments this way.
    rule_source = "rules"
    gap_periods: list[dict] = []
    gap_value = Decimal(0)

    try:
        res = client.rpc(
            "get_salary_rule_segments",
            {"p_user_id": uid, "p_from": first.isoformat(), "p_to": last.isoformat()},
        ).execute()
        raw_segments = res.data or []
    except Exception:
        raw_segments = []

    spans = [{
        "segment_from": date.fromisoformat(str(s["segment_from"])),
        "segment_to": date.fromisoformat(str(s["segment_to"])),
        "rules": s.get("rules") or [],
        "pay_cycle_type": s.get("pay_cycle_type") or "NONE",
        "pay_cycle_days": s.get("pay_cycle_days"),
        "effective_from": s.get("effective_from"),
    } for s in raw_segments]

    if spans:
        gap_periods = _find_gaps(first, last, spans)
        for gp in gap_periods:
            try:
                res = client.rpc(
                    "get_my_earnings", {"p_from": gp["gap_from"], "p_to": gp["gap_to"]}
                ).execute()
                gap_value += sum(Decimal(str(r.get("revenue") or 0)) for r in (res.data or []))
            except Exception:
                pass
    else:
        remembered, remembered_label = _rules_from_memory(client)
        if remembered:
            # A remembered preference has no interval or cycle of its own — one span, no
            # proration, same as a what-if.
            spans = [{
                "segment_from": first, "segment_to": last,
                "rules": remembered, "pay_cycle_type": "NONE", "pay_cycle_days": None,
                "effective_from": None,
            }]
            rule_source = "memory"
            rule_note = remembered_label
        else:
            rule_note = None

    if not spans:
        # Tier 3. No rule anywhere, so there is no number to give — and this returns the
        # ABSENCE, not a zero. The prompt is instructed to relay it as a question.
        return {
            "ok": False,
            "reason": "no_rule",
            "month": label,
            "message": (
                "Nobody has recorded how this person's pay is worked out, so there is no figure "
                "to report. Tell them their services are all recorded, and to ask the owner to "
                "set it in More → Salaries & commission. Do NOT state or imply an amount, and "
                "do NOT say they earned zero."
            ),
        }

    # ── Per span: the rule that applied, the work inside that span, cycle proration ────────
    multi_span = len(spans) > 1
    all_rows: list[dict] = []
    all_groups: list[str] = []
    card_rows = []
    steps_out = []
    gross = Decimal(0)

    for sp in spans:
        try:
            res = client.rpc(
                "get_my_earnings",
                {"p_from": sp["segment_from"].isoformat(), "p_to": sp["segment_to"].isoformat()},
            ).execute()
            rows = res.data or []
        except Exception as exc:
            return {
                "ok": False,
                "reason": "read_failed",
                "month": label,
                "message": f"Could not read the recorded services for {label}: {exc}",
            }
        all_rows.extend(rows)
        all_groups.extend(r.get("group") for r in sp["rules"] if r.get("group"))

        try:
            what_if = compute_rules(_tag_rows(rows, sp["rules"]), sp["rules"])
        except ComputeError as exc:
            return {"ok": False, "reason": "bad_rule", "month": label, "message": str(exc)}

        # Built from ComputeResult values only. The model is never the source of a digit here;
        # its job is to read `spoken_text` out and let the card carry the numbers (doc 00 I1).
        for step in what_if.steps:
            value: Optional[Decimal] = step.result.value
            if step.kind == "flat_base" and value is not None and sp["pay_cycle_type"] != "NONE":
                value = prorate_flat_base(
                    value, sp["segment_from"], sp["segment_to"],
                    sp["pay_cycle_type"], sp["pay_cycle_days"],
                )
            card_rows.append({
                "label": step.label.title() if step.kind == "flat_base" else step.label,
                "value": inr(float(value or 0)),
                "detail": step.result.formula,
            })
            step_out = {
                "kind": step.kind,
                "label": step.label,
                "formula": step.result.formula,
                "amount": str(value) if value is not None else None,
                # Which rows fed this step — so "which 14 haircuts?" is answerable without a
                # second query (doc 07 §6). Resolved against THIS span's own rows.
                "items": [
                    {
                        "item_name": rows[i].get("item_name"),
                        "quantity": rows[i].get("quantity"),
                        "revenue": rows[i].get("revenue"),
                    }
                    for i in step.matched_row_indices
                    if i < len(rows)
                ],
            }
            if multi_span:
                step_out["segment_from"] = sp["segment_from"].isoformat()
                step_out["segment_to"] = sp["segment_to"].isoformat()
            steps_out.append(step_out)
            if value is not None:
                gross += value

    if gross == 0 and not steps_out:
        return {
            "ok": False,
            "reason": "no_rule",
            "month": label,
            "message": "The saved rule produced no steps, so there is no figure to report.",
        }

    # ── Work that NO rule (in any span) covered ─────────────────────────────────────────
    # Checked directly against every span's rule groups combined (the same case-insensitive
    # substring test _tag_rows uses) rather than by re-assembling per-step matched indices
    # across spans — mirrors team_salary.py's _one_person and compute_payroll_core (SQL,
    # migration 039), so this and a colleague's answer cannot disagree about what "unmatched"
    # means.
    needles = [str(g).strip().lower() for g in all_groups if g]
    unmatched = [
        {"item_name": r.get("item_name"), "quantity": r.get("quantity"), "revenue": r.get("revenue")}
        for r in all_rows
        if not any(n and n in str(r.get("service_group") or r.get("item_name") or "").lower()
                   for n in needles)
    ]
    unmatched_value = round(sum(float(u["revenue"] or 0) for u in unmatched), 2)

    card_rows.append({"label": f"Total · {label}", "value": inr(float(gross)), "emphasis": True})

    total_str = inr(float(gross))
    last_span = spans[-1]
    rule_desc = _describe_rule(last_span["rules"])
    effective_from = last_span["effective_from"]

    if rule_source == "memory":
        provenance = (
            f"This uses the method you told me previously ({rule_note or rule_desc}), because no "
            "pay rule is saved in the salon's settings. Say so plainly and suggest the owner "
            "sets it properly."
        )
    else:
        provenance = f"Set by the owner{f' on {effective_from}' if effective_from else ''}."
    if gap_periods:
        ranges = ", ".join(f"{g['gap_from']} to {g['gap_to']}" for g in gap_periods)
        provenance += (
            f" No pay rule was on file at all for {ranges} — {inr(float(gap_value))} of recorded "
            "work in that stretch is NOT included below. That may be correct, or a rule may need "
            "to be backdated to cover it."
        )
    if unmatched:
        provenance += (
            f" {len(unmatched)} service line(s) worth {inr(unmatched_value)} matched no rule and "
            "earned nothing — that may be correct, or the rule may be missing a service."
        )

    spoken = f"For {label}, that comes to {total_str}. " + ". ".join(
        f"{s['formula']}" for s in steps_out
    ) + "."

    result = {
        "ok": True,
        "month": label,
        "user_id": uid,
        "total": str(gross),
        "total_display": total_str,
        "rule_source": rule_source,
        "rule_description": rule_desc,
        "rule_effective_from": effective_from,
        "provenance": provenance,
        "steps": steps_out,
        "services_counted": len(all_rows),
        "unmatched_services": unmatched,
        "unmatched_value": unmatched_value,
        # Pre-composed so the spoken answer and the card carry the same digits. The system
        # prompt instructs the model to use this verbatim rather than restating the numbers.
        "spoken_text": spoken,
        # kind is "staff_pay", NOT "derivation".
        #
        # `derivation` is a specific wire shape owned by services/narration/cards.py
        # (answer/steps/assumptions/groups/disclaimer) and rendered by a component that
        # destructures `answer`. This card is the title/rows shape. Tagging it
        # `derivation` was a shape/kind mismatch, and it was not a cosmetic one: the
        # frontend dispatched on the tag, DerivationCard read `answer.label` off
        # undefined, and the React root unmounted — a blank app, reproducible forever
        # because the card replays from session history on every load.
        #
        # The derivation is still HERE, in rows[].detail (each step's formula) and in
        # the footer. It is carried by the layout that matches the payload, rather than
        # by a tag that claims a layout this payload can't satisfy.
        "ui_card": {
            "kind": "staff_pay",
            "title": f"Your pay · {label}",
            "rows": card_rows,
            "footer": provenance,
        },
    }
    if gap_periods:
        result["rule_gap"] = {"gap_periods": gap_periods, "gap_value": round(float(gap_value), 2)}
    return result
