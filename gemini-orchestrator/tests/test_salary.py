"""get_my_salary — the staff-facing pay answer, and the gates around it.

Reference: docs/architecture/07-analyst-agent.md §6; 00-principles.md I1, I7;
salon-erp-base/docs/migrations/028_salary_rules.sql.

No database and no LLM: the Supabase client and the ADK ToolContext are both stubbed, so every
test here asserts a decision this code makes rather than something Postgres does. The SQL half
(get_my_earnings actually returning a colleague-rung-up line) is verified by migration 028's
own verification block, which needs two real sessions and cannot be faked here.

Run: python -m pytest gemini-orchestrator/tests/test_salary.py -q
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.supa import (  # noqa: E402
    USER_ID_STATE_KEY,
    USER_ORG_STATE_KEY,
    USER_PLAN_STATE_KEY,
    USER_ROLE_STATE_KEY,
    USER_TOKEN_STATE_KEY,
    is_counter_plan,
    plan_from_state,
)
from app.tools.salary import _describe_rule, _month_bounds, _rules_from_memory, _tag_rows  # noqa: E402


# ── Stubs ───────────────────────────────────────────────────────────────────────────────


class _Ctx:
    """Minimal stand-in for ADK's ToolContext — tools only ever read `.state`."""

    def __init__(self, **state):
        self.state = state


def _state(role="STAFF", plan="BILLING_ONLY", uid="staff-1"):
    return {
        USER_TOKEN_STATE_KEY: "tok",
        USER_ORG_STATE_KEY: "org-1",
        USER_ID_STATE_KEY: uid,
        USER_ROLE_STATE_KEY: role,
        USER_PLAN_STATE_KEY: plan,
    }


class _Table:
    """Chainable no-op query builder. Every PostgREST modifier returns self, so a tool can
    call .select().gte().lt().order().limit() in any combination and still get its canned rows."""

    def __init__(self, rows):
        self._rows = rows

    def __getattr__(self, _name):
        return lambda *_a, **_k: self

    def execute(self):
        return type("Res", (), {"data": self._rows})()


class _Rpc:
    def __init__(self, rows):
        self._rows = rows

    def execute(self):
        return type("Res", (), {"data": self._rows})()


class _Client:
    """Records what was asked for, and replays canned RPC/table responses.

    `rules` is the legacy single-always-open-rule shape ({"rules", "effective_from", "note"}) —
    get_salary_rule_segments (migration 039) is emulated by clipping it to whatever
    [p_from, p_to] the caller actually asks for, exactly like the real SQL function does for an
    open (effective_to IS NULL) row. `segments` lets a test supply multiple explicit segments
    directly, for multi-segment/cycle/gap scenarios.
    """

    def __init__(self, *, rules=None, segments=None, earnings=None, memory=None, tables=None):
        self._rules = rules
        self._segments = segments
        self._earnings = earnings or []
        self._memory = memory or []
        self._tables = tables or {}
        self.rpc_calls: list[tuple[str, dict]] = []
        self.tables_read: list[str] = []

    def rpc(self, name, params):
        self.rpc_calls.append((name, params))
        if name == "get_salary_rule_segments":
            p_from, p_to = params["p_from"], params["p_to"]
            if self._segments is not None:
                return _Rpc([
                    s for s in self._segments
                    if max(s["segment_from"], p_from) <= min(s["segment_to"], p_to)
                ])
            if not self._rules:
                return _Rpc([])
            eff_from = self._rules.get("effective_from") or p_from
            seg_from = max(eff_from, p_from)
            if seg_from > p_to:
                return _Rpc([])
            return _Rpc([{
                "segment_from": seg_from, "segment_to": p_to,
                "effective_from": self._rules.get("effective_from"), "effective_to": None,
                "rules": self._rules.get("rules") or [],
                "pay_cycle_type": self._rules.get("pay_cycle_type", "NONE"),
                "pay_cycle_days": self._rules.get("pay_cycle_days"),
            }])
        if name == "get_my_earnings":
            return _Rpc(self._earnings)
        raise AssertionError(f"unexpected rpc {name}")

    def table(self, name):
        self.tables_read.append(name)
        if name == "ai_user_memory":
            return _Table(self._memory)
        return _Table(self._tables.get(name, []))


@pytest.fixture
def salary_tool(monkeypatch):
    """get_my_salary with client_from_state patched to return our stub."""
    import app.tools.salary as mod

    holder = {}

    def _install(client):
        monkeypatch.setattr(mod, "client_from_state", lambda _s: client)
        holder["client"] = client
        return mod.get_my_salary

    return _install


# Doc 07 §6's worked example, in the shape get_my_earnings returns (NUMERIC comes back from
# PostgREST as a string, which is exactly what to_decimal wants).
_EARNINGS = [
    {"service_group": "haircut", "item_name": "Haircut", "quantity": "10", "revenue": "2000"},
    {"service_group": "kids haircut", "item_name": "Kids Haircut", "quantity": "4", "revenue": "600"},
    {"service_group": "facial", "item_name": "Facial", "quantity": "8", "revenue": "6400"},
]

_RULES = [
    {"kind": "flat_base", "amount": 2000},
    {"kind": "per_item", "group": "haircut", "amount": 20},
    {"kind": "percent_of_value", "group": "facial", "percent": 50},
]


# ── The number ──────────────────────────────────────────────────────────────────────────


def test_worked_example_matches_doc_07_and_the_frontend_mirror(salary_tool):
    """2000 + (20 × 14) + (50% × 6400) = 5480.

    The same vector as test_compute.py's salary test and
    salon-erp-base/src/lib/salary.ts's salaryDevSelfCheck(). Three implementations, one
    number — if this test and that self-check ever disagree, the owner's preview screen and
    what the assistant tells the stylist have drifted.
    """
    tool = salary_tool(_Client(
        rules={"rules": _RULES, "effective_from": "2026-08-01", "note": None},
        earnings=_EARNINGS,
    ))
    out = tool("2026-08", _Ctx(**_state()))

    assert out["ok"] is True
    assert out["total"] == "5480"
    assert out["rule_source"] == "rules"
    # 14 haircuts, not 10: "Kids Haircut" contains "haircut", so the group covers both rows.
    assert out["steps"][1]["amount"] == "280"
    assert out["steps"][2]["amount"] == "3200"


def test_which_services_were_counted_is_answerable(salary_tool):
    """doc 07 §6: "an owner asking 'which 14 haircuts?' gets the list"."""
    tool = salary_tool(_Client(
        rules={"rules": _RULES, "effective_from": "2026-08-01", "note": None},
        earnings=_EARNINGS,
    ))
    out = tool("2026-08", _Ctx(**_state()))

    names = [i["item_name"] for i in out["steps"][1]["items"]]
    assert names == ["Haircut", "Kids Haircut"]
    assert [i["item_name"] for i in out["steps"][2]["items"]] == ["Facial"]


def test_partial_match_traces_the_right_rows(salary_tool):
    """Regression: compute_rules runs over _tag_rows's filtered/reordered output, so a step's
    matched_row_indices used to be positions in THAT list, then got used to index the REAL
    `rows` list here (:258-269) — wrong rows the moment the match set is partial. Two Haircut
    rows and one Facial row, but only a haircut rule: the per_item step's items must be the
    two real Haircut rows, not whatever happens to sit at those positions in the filtered list."""
    tool = salary_tool(_Client(
        rules={"rules": [{"kind": "per_item", "group": "haircut", "amount": 20}],
               "effective_from": "2026-08-01", "note": None},
        earnings=[
            {"service_group": "haircut", "item_name": "Haircut", "quantity": "1", "revenue": "200"},
            {"service_group": "facial", "item_name": "Facial", "quantity": "1", "revenue": "400"},
            {"service_group": "haircut", "item_name": "Haircut", "quantity": "1", "revenue": "200"},
        ],
    ))
    out = tool("2026-08", _Ctx(**_state()))

    names = [i["item_name"] for i in out["steps"][0]["items"]]
    assert names == ["Haircut", "Haircut"]


def test_mid_month_rule_change_is_split_into_segments(salary_tool):
    """Migration 039 parity: a raise mid-month must be applied from the date it took effect,
    not retroactively (the old rule) or too early (the new one) across the whole month —
    mirrors compute_payroll_core's segment-splitting (SQL, migrations 033/034/039)."""
    tool = salary_tool(_Client(
        segments=[
            {"segment_from": "2026-08-01", "segment_to": "2026-08-15",
             "rules": [{"kind": "flat_base", "amount": 3000}],
             "pay_cycle_type": "NONE", "pay_cycle_days": None, "effective_from": "2026-08-01"},
            {"segment_from": "2026-08-16", "segment_to": "2026-08-31",
             "rules": [{"kind": "flat_base", "amount": 6200}],
             "pay_cycle_type": "NONE", "pay_cycle_days": None, "effective_from": "2026-08-16"},
        ],
        earnings=[],
    ))
    out = tool("2026-08", _Ctx(**_state()))

    assert out["ok"] is True
    assert out["total"] == "9200"
    assert len(out["steps"]) == 2
    assert out["steps"][0]["segment_from"] == "2026-08-01" and out["steps"][0]["segment_to"] == "2026-08-15"
    assert out["steps"][1]["segment_from"] == "2026-08-16" and out["steps"][1]["segment_to"] == "2026-08-31"


def test_fixed_days_cycle_prorates_the_base(salary_tool):
    """A ₹6,000 base on a 30-day cycle, computed over an exact 15-day segment, must come out to
    exactly half — the same fixture verified live against the database and against
    salary.ts's self-check this session."""
    tool = salary_tool(_Client(
        segments=[{
            "segment_from": "2026-08-01", "segment_to": "2026-08-15",
            "rules": [{"kind": "flat_base", "amount": 6000}],
            "pay_cycle_type": "FIXED_DAYS", "pay_cycle_days": 30, "effective_from": "2026-08-01",
        }],
        earnings=[],
    ))
    out = tool("2026-08", _Ctx(**_state()))
    assert out["total"] == "3000.00"


def test_rule_gap_is_disclosed_and_excluded_never_silently_dropped(salary_tool):
    """A rule closed with no successor covering part of the range — newly possible since
    migration 039 — must be disclosed as a GAP, and the real work inside it must not be folded
    into the total or silently vanish."""
    tool = salary_tool(_Client(
        segments=[{
            "segment_from": "2026-08-10", "segment_to": "2026-08-31",
            "rules": [{"kind": "flat_base", "amount": 5000}],
            "pay_cycle_type": "NONE", "pay_cycle_days": None, "effective_from": "2026-08-10",
        }],
        earnings=[],
    ))
    out = tool("2026-08", _Ctx(**_state()))

    assert out["ok"] is True
    assert out["total"] == "5000"
    assert out["rule_gap"]["gap_periods"] == [{"gap_from": "2026-08-01", "gap_to": "2026-08-09"}]
    assert "2026-08-01 to 2026-08-09" in out["provenance"]


def test_spoken_text_contains_only_computed_digits(salary_tool):
    """The spoken line is what the model reads out verbatim, so it must come from compute.

    Guards invariant I1 at its most dangerous point: whatever is spoken aloud has to be the
    same figure the card shows.
    """
    tool = salary_tool(_Client(
        rules={"rules": _RULES, "effective_from": "2026-08-01", "note": None},
        earnings=_EARNINGS,
    ))
    out = tool("2026-08", _Ctx(**_state()))

    assert "5,480" in out["spoken_text"]
    # staff_pay, not derivation: this is the title/rows shape, and `derivation` names
    # the answer/steps shape in services/narration/cards.py. Claiming the wrong kind
    # crashed the frontend's kind-dispatch on `answer.label` and blanked the app.
    assert out["ui_card"]["kind"] == "staff_pay"
    assert "answer" not in out["ui_card"], "a staff_pay card must not pretend to be a derivation"
    assert out["ui_card"]["rows"][-1]["emphasis"] is True
    assert "5,480" in out["ui_card"]["rows"][-1]["value"]
    # The working, per row — the half of doc 07 §6's question that isn't the number.
    assert all("detail" in r for r in out["ui_card"]["rows"][:-1])


# ── Rule precedence: rules → memory → ask. Never ₹0. ────────────────────────────────────


def test_falls_back_to_remembered_method_and_discloses_it(salary_tool):
    tool = salary_tool(_Client(
        rules=None,
        earnings=_EARNINGS,
        memory=[{
            "key": "commission_rule",
            "value": json.dumps([{"kind": "per_item", "group": "haircut", "amount": 20}]),
            "label": "Pays ₹20 flat per haircut",
        }],
    ))
    out = tool("2026-08", _Ctx(**_state()))

    assert out["ok"] is True
    assert out["rule_source"] == "memory"
    assert out["total"] == "280"
    # The disclosure is not optional: a figure derived from a remembered sentence must say so.
    assert "previously" in out["provenance"]


def test_no_rule_anywhere_asks_and_never_reports_zero(salary_tool):
    """The single worst possible output of this feature is "you earned ₹0"."""
    tool = salary_tool(_Client(rules=None, earnings=_EARNINGS, memory=[]))
    out = tool("2026-08", _Ctx(**_state()))

    assert out["ok"] is False
    assert out["reason"] == "no_rule"
    assert "total" not in out
    assert "0" not in out.get("total_display", "")
    # And the model is told, in the payload itself, not to invent one.
    assert "do NOT say they earned zero" in out["message"]


def test_prose_memory_is_not_treated_as_a_pay_rule(salary_tool):
    """"I pay him well" is not a rule. Guessing a number out of prose is the failure mode."""
    tool = salary_tool(_Client(
        rules=None,
        earnings=_EARNINGS,
        memory=[{"key": "commission_rule", "value": "I pay him well", "label": "pays well"}],
    ))
    out = tool("2026-08", _Ctx(**_state()))
    assert out["reason"] == "no_rule"


def test_unknown_rule_kind_is_rejected_not_skipped(salary_tool):
    """A dropped rule is a short payout. compute_rules raises; the tool surfaces it."""
    tool = salary_tool(_Client(
        rules={"rules": [{"kind": "bonus", "amount": 500}], "effective_from": "2026-08-01", "note": None},
        earnings=_EARNINGS,
    ))
    out = tool("2026-08", _Ctx(**_state()))
    assert out["ok"] is False
    assert out["reason"] == "bad_rule"


def test_no_recorded_services_still_pays_the_base(salary_tool):
    """A stylist off sick all month on a fixed salary is owed their base, not nothing."""
    tool = salary_tool(_Client(
        rules={"rules": _RULES, "effective_from": "2026-08-01", "note": None},
        earnings=[],
    ))
    out = tool("2026-08", _Ctx(**_state()))
    assert out["ok"] is True
    assert out["total"] == "2000"
    assert out["services_counted"] == 0


# ── The read is self-scoped by construction ─────────────────────────────────────────────


def test_rpcs_carry_no_user_id_parameter(salary_tool):
    """get_my_earnings takes dates only; get_salary_rule_segments takes p_user_id explicitly
    (it is RLS-scoped, not a self-only wrapper) — but that argument is always the CALLER's own
    id (auth.uid() from state), never something the model could point elsewhere.

    This is the structural half of "a stylist cannot ask about a colleague": get_my_earnings
    has no argument to tamper with at all, so it cannot be pointed elsewhere even by a
    compromised client.
    """
    client = _Client(
        rules={"rules": _RULES, "effective_from": "2026-08-01", "note": None},
        earnings=_EARNINGS,
    )
    salary_tool(client)("2026-08", _Ctx(**_state()))

    assert {n for n, _ in client.rpc_calls} == {"get_salary_rule_segments", "get_my_earnings"}
    for name, params in client.rpc_calls:
        if name == "get_my_earnings":
            assert not any("user" in k for k in params), params
        else:
            assert params["p_user_id"] == "staff-1", params  # _state()'s default uid


# ── Group tagging ───────────────────────────────────────────────────────────────────────


def test_tagging_is_case_insensitive_substring():
    rows = [{"service_group": "gold facial", "item_name": "Gold Facial", "quantity": "2", "revenue": "3000"}]
    tagged = _tag_rows(rows, [{"kind": "percent_of_value", "group": "Facial", "percent": 50}])
    assert len(tagged) == 1
    assert tagged[0]["group"] == "facial"


def test_a_row_matching_two_groups_is_counted_under_both():
    """Overlapping rules both apply and both stay visible, rather than one silently winning."""
    rows = [{"service_group": "haircut and facial", "item_name": "Combo", "quantity": "1", "revenue": "900"}]
    tagged = _tag_rows(rows, [
        {"kind": "per_item", "group": "haircut", "amount": 20},
        {"kind": "per_item", "group": "facial", "amount": 30},
    ])
    assert sorted(t["group"] for t in tagged) == ["facial", "haircut"]


def test_numerics_stay_strings_so_to_decimal_accepts_them():
    """money.to_decimal refuses floats outright, so nothing here may cast to float."""
    tagged = _tag_rows(_EARNINGS, _RULES)
    for row in tagged:
        assert isinstance(row["quantity"], str)
        assert isinstance(row["revenue"], str)


# ── Period bounds ───────────────────────────────────────────────────────────────────────


def test_month_bounds_are_dates_not_utc_instants():
    """get_my_earnings takes DATEs and resolves the timezone itself via org_timezone().

    Passing a UTC instant would re-introduce the salon-midnight boundary bug that function
    exists to avoid.
    """
    first, last, label = _month_bounds("2026-02")
    assert first.isoformat() == "2026-02-01"
    assert last.isoformat() == "2026-02-28"
    assert label == "February 2026"


def test_month_bounds_handle_december_rollover():
    first, last, _ = _month_bounds("2026-12")
    assert (first.isoformat(), last.isoformat()) == ("2026-12-01", "2026-12-31")


def test_month_bounds_fall_back_to_current_month_on_garbage():
    first, _last, _ = _month_bounds("not-a-month")
    assert first.day == 1


# ── Plan gating ─────────────────────────────────────────────────────────────────────────


def test_plan_defaults_to_full_when_the_claim_is_absent():
    """A token minted before migration 027 belongs to a salon that has the whole product."""
    assert plan_from_state({}) == "FULL"
    assert is_counter_plan({}) is False
    assert is_counter_plan({USER_PLAN_STATE_KEY: "BILLING_ONLY"}) is True


def test_counter_plan_refuses_customer_insights_as_not_permitted_not_empty():
    """doc 00 I7. The alternative — zero rows read as "you have no lapsed customers" — is a
    false statement about the salon's own business."""
    from app.tools.customers import get_customer_insights

    out = get_customer_insights("lapsed", 60, _Ctx(**_state(role="OWNER", plan="BILLING_ONLY")))
    assert out["ok"] is False
    assert out["reason"] == "not_permitted"


def test_full_plan_does_not_trip_the_customer_gate(monkeypatch):
    """The gate must be about the plan, not about being an unusual caller."""
    import app.tools.customers as mod

    monkeypatch.setattr(mod, "client_from_state", lambda _s: _Client())
    monkeypatch.setattr(mod, "_lapsed", lambda *_a, **_k: {"ok": True, "reached": True})
    out = mod.get_customer_insights("lapsed", 60, _Ctx(**_state(role="OWNER", plan="FULL")))
    assert out.get("reached") is True


# ── Role gating on the team-wide money tools ────────────────────────────────────────────


@pytest.mark.parametrize("role", ["STAFF", "APPRENTICE"])
def test_team_pay_tools_refuse_staff(role):
    """/ai has always been route-ungated, so before this these returned every colleague's pay
    to anyone who asked."""
    from app.tools.commission import calculate_commissions
    from app.tools.stylist import get_stylist_metrics

    ctx = _Ctx(**_state(role=role, plan="FULL"))

    out = get_stylist_metrics("this_month", ctx)
    assert out["ok"] is False and out["reason"] == "not_permitted"
    assert "get_my_salary" in out["message"]

    out = calculate_commissions("2026-08", 0, "", ctx)
    assert out["ok"] is False and out["reason"] == "not_permitted"


@pytest.mark.parametrize("role", ["OWNER", "MANAGER"])
def test_team_pay_tools_still_work_for_owner_and_manager(role, monkeypatch):
    import app.tools.stylist as mod

    monkeypatch.setattr(mod, "client_from_state", lambda _s: _Client())
    out = mod.get_stylist_metrics("this_month", _Ctx(**_state(role=role, plan="FULL")))
    assert out.get("reason") != "not_permitted"


# ── Rule description ────────────────────────────────────────────────────────────────────


def test_describe_rule_reads_like_a_sentence_an_owner_wrote():
    assert _describe_rule(_RULES) == "₹2,000 base, ₹20 per haircut, 50% of facial"


def test_memory_parser_accepts_a_single_rule_object():
    client = _Client(memory=[{
        "key": "salary_rule",
        "value": json.dumps({"kind": "flat_base", "amount": 3000}),
        "label": "Fixed ₹3,000",
    }])
    rules, label = _rules_from_memory(client)
    assert rules == [{"kind": "flat_base", "amount": 3000}]
    assert label == "Fixed ₹3,000"


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))
