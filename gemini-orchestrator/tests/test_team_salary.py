"""get_staff_salary — "what is Rahul's salary this month", the question that started this.

No database and no LLM: the Supabase client and ADK ToolContext are both stubbed, so these
tests drive the real resolution, rule lookup, tagging and arithmetic.

The ₹5,480 vector is deliberately the SAME one used by test_compute.py, test_salary.py and
salon-erp-base/src/lib/salary.ts's salaryDevSelfCheck. Four implementations, one number — if
this file ever disagrees with those, the owner's preview screen and the AI's answer have
diverged, which is worse than having no preview at all.
"""
from __future__ import annotations

import pytest

from app.supa import USER_ROLE_STATE_KEY, USER_TOKEN_STATE_KEY
from app.tools.team_salary import get_staff_salary


# ── stubs ───────────────────────────────────────────────────────────────────────────────────

class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    """Chainable PostgREST-alike. Every filter is a no-op — the fixture decides the rows."""

    def __init__(self, data):
        self._data = data

    def select(self, *_a, **_k):
        return self

    def eq(self, *_a, **_k):
        return self

    def in_(self, *_a, **_k):
        return self

    def gte(self, *_a, **_k):
        return self

    def lte(self, *_a, **_k):
        return self

    def execute(self):
        return _Result(self._data)


class _Client:
    """`rules` is the legacy single-always-open-rule shape ({"rules", "effective_from"}) per
    uid — get_salary_rule_segments (migration 039) is emulated by clipping it to whatever
    [p_from, p_to] the caller actually asks for, exactly like the real SQL function does for an
    open (effective_to IS NULL) row. `segments` (also keyed by uid) lets a test supply multiple
    explicit segments directly, for multi-segment/cycle/gap scenarios.
    """

    def __init__(self, *, members=None, earnings=None, rules=None, segments=None,
                 economics=None, economics_raises=False):
        self._members = members or []
        self._earnings = earnings or {}
        self._rules = rules or {}
        self._segments = segments or {}
        self._economics = economics or []
        self._economics_raises = economics_raises
        self.rpc_calls: list[tuple[str, dict]] = []

    def table(self, name):
        if name == "memberships":
            return _Query(self._members)
        if name == "line_economics":
            if self._economics_raises:
                raise RuntimeError("view not exposed")
            return _Query(self._economics)
        return _Query([])

    def rpc(self, name, params):
        self.rpc_calls.append((name, params))
        uid = params.get("p_user_id")
        if name == "get_salary_rule_segments":
            p_from, p_to = params["p_from"], params["p_to"]
            if uid in self._segments:
                return _Query([
                    s for s in self._segments[uid]
                    if max(s["segment_from"], p_from) <= min(s["segment_to"], p_to)
                ])
            rule = self._rules.get(uid)
            if not rule:
                return _Query([])
            eff_from = rule.get("effective_from") or p_from
            seg_from = max(eff_from, p_from)
            if seg_from > p_to:
                return _Query([])
            return _Query([{
                "segment_from": seg_from, "segment_to": p_to,
                "effective_from": rule.get("effective_from"), "effective_to": None,
                "rules": rule.get("rules") or [],
                "pay_cycle_type": rule.get("pay_cycle_type", "NONE"),
                "pay_cycle_days": rule.get("pay_cycle_days"),
            }])
        if name == "get_staff_earnings":
            return _Query(self._earnings.get(uid, []))
        return _Query([])


class _Ctx:
    def __init__(self, role="OWNER"):
        self.state = {USER_ROLE_STATE_KEY: role, USER_TOKEN_STATE_KEY: "tok"}


@pytest.fixture(autouse=True)
def _patch_client(monkeypatch):
    """Swap client_from_state for whatever the test set on the module global."""
    holder: dict = {}

    def fake(_state):
        return holder["client"]

    monkeypatch.setattr("app.tools.team_salary.client_from_state", fake)
    return holder


RIO = {"user_id": "u-rio", "role": "STAFF", "users": {"full_name": "Rio Fernandes"}}
SAHIL = {"user_id": "u-sahil", "role": "STAFF", "users": {"full_name": "Sahil Kadam"}}
OWNER = {"user_id": "u-own", "role": "OWNER", "users": {"full_name": "Sayali Patil"}}

# doc 07 §6's worked example: ₹2,000 base + ₹20 x 14 haircuts + 50% of ₹6,400 facials.
VECTOR_RULES = {
    "rules": [
        {"kind": "flat_base", "amount": 2000},
        {"kind": "per_item", "group": "haircut", "amount": 20},
        {"kind": "percent_of_value", "group": "facial", "percent": 50},
    ],
    "effective_from": "2026-08-01",
    "note": None,
}
VECTOR_EARNINGS = [
    {"service_group": "haircut", "item_name": "Haircut", "quantity": 14, "revenue": 7000},
    {"service_group": "gold facial", "item_name": "Gold Facial", "quantity": 4, "revenue": 6400},
]


# ── the answer ──────────────────────────────────────────────────────────────────────────────

def test_named_person_with_a_rule_reproduces_the_shared_vector(_patch_client):
    _patch_client["client"] = _Client(
        members=[RIO, OWNER],
        rules={"u-rio": VECTOR_RULES},
        earnings={"u-rio": VECTOR_EARNINGS},
    )
    out = get_staff_salary("rio", "", "", [], _Ctx())
    assert out["ok"] is True
    person = out["people"][0]
    assert person["name"] == "Rio Fernandes"
    assert person["total"] == "5480", "must match test_compute, test_salary and salary.ts"
    assert person["total_display"] == "₹5,480"
    kinds = {s["kind"]: s["amount"] for s in person["steps"]}
    assert kinds["flat_base"] == "2000"
    assert kinds["per_item"] == "280"          # 20 x 14
    assert kinds["percent_of_value"] == "3200"  # 50% of 6400


def test_partial_name_matches():
    """Owners type "rio", not "Rio Fernandes"."""
    pass  # covered by the test above, which searches "rio"


def test_which_services_were_counted_is_answerable(_patch_client):
    """"which 14 haircuts?" must not need a second query (doc 07 §6)."""
    _patch_client["client"] = _Client(
        members=[RIO], rules={"u-rio": VECTOR_RULES}, earnings={"u-rio": VECTOR_EARNINGS})
    person = get_staff_salary("rio", "", "", [], _Ctx())["people"][0]
    per_item = next(s for s in person["steps"] if s["kind"] == "per_item")
    assert per_item["items"], "the matched rows must come back with the step"
    assert per_item["items"][0]["item_name"] == "Haircut"


# ── the absence of a rule is not zero ───────────────────────────────────────────────────────

def test_no_rule_reports_the_WORK_and_no_figure(_patch_client):
    """The single most important behaviour. Before this tool existed the owner got "₹0
    commission" for exactly this case, which is a false statement about their business."""
    _patch_client["client"] = _Client(
        members=[RIO], rules={}, earnings={"u-rio": VECTOR_EARNINGS})
    out = get_staff_salary("rio", "", "", [], _Ctx())
    person = out["people"][0]

    assert person["ok"] is False
    assert person["reason"] == "no_rule"
    assert "total" not in person, "there must be no figure at all, not a zero"
    # Ordered by value, highest first — what the owner most needs to see.
    assert person["services_summary"] == "14 Haircut, 4 Gold Facial"
    assert "NOT say they earned ₹0" in person["message"]
    assert out["people_without_a_rule"] == 1
    assert out["total"] is None


def test_spoken_text_never_invents_a_figure_when_no_rule_exists(_patch_client):
    _patch_client["client"] = _Client(
        members=[RIO], rules={}, earnings={"u-rio": VECTOR_EARNINGS})
    out = get_staff_salary("rio", "", "", [], _Ctx())
    assert "no figure" in out["spoken_text"]
    assert "₹0" not in out["spoken_text"]


# ── resolution ──────────────────────────────────────────────────────────────────────────────

def test_unknown_name_offers_the_roster_in_one_turn(_patch_client):
    """The original conversation cost three round trips to discover there was no Rahul."""
    _patch_client["client"] = _Client(members=[RIO, SAHIL, OWNER])
    out = get_staff_salary("rahul", "", "", [], _Ctx())
    assert out["ok"] is False
    assert out["reason"] == "no_such_staff"
    assert set(out["people_here"]) == {"Rio Fernandes", "Sahil Kadam"}
    assert "Sayali Patil" not in out["people_here"], "the owner draws profit, not salary"


def test_ambiguous_name_asks_rather_than_guessing(_patch_client):
    _patch_client["client"] = _Client(members=[
        {"user_id": "a", "role": "STAFF", "users": {"full_name": "Raj Kumar"}},
        {"user_id": "b", "role": "STAFF", "users": {"full_name": "Raj Malhotra"}},
    ])
    out = get_staff_salary("raj", "", "", [], _Ctx())
    assert out["reason"] == "ambiguous_staff"
    assert len(out["candidates"]) == 2


def test_empty_name_covers_everyone_payable_and_excludes_the_owner(_patch_client):
    _patch_client["client"] = _Client(
        members=[RIO, SAHIL, OWNER],
        rules={"u-rio": VECTOR_RULES},
        earnings={"u-rio": VECTOR_EARNINGS, "u-sahil": []},
    )
    out = get_staff_salary("", "", "", [], _Ctx())
    names = [p["name"] for p in out["people"]]
    assert names == ["Rio Fernandes", "Sahil Kadam"]
    assert out["people_with_a_rule"] == 1
    assert out["people_without_a_rule"] == 1


# ── gating ──────────────────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("role", ["STAFF", "APPRENTICE", "", "staff"])
def test_non_managers_are_refused_in_the_tool_body(_patch_client, role):
    _patch_client["client"] = _Client(members=[RIO])
    out = get_staff_salary("rio", "", "", [], _Ctx(role=role))
    assert out["ok"] is False
    assert out["reason"] == "not_permitted"
    assert "get_my_salary" in out["message"], "point them at the tool that does work for them"


def test_manager_is_allowed(_patch_client):
    _patch_client["client"] = _Client(
        members=[RIO], rules={"u-rio": VECTOR_RULES}, earnings={"u-rio": VECTOR_EARNINGS})
    assert get_staff_salary("rio", "", "", [], _Ctx(role="MANAGER"))["ok"] is True


# ── disclosure ──────────────────────────────────────────────────────────────────────────────

def test_bill_level_discount_is_disclosed_and_attributed_by_share(_patch_client):
    """The gap that made this necessary: 14 of 92 real bills carry a bill-level discount and
    every pay formula ignored it. The share must be described as a SHARE, because the same bill
    may have carried a colleague's service."""
    _patch_client["client"] = _Client(
        members=[RIO], rules={"u-rio": VECTOR_RULES}, earnings={"u-rio": VECTOR_EARNINGS},
        economics=[
            {"staff_user_id": "u-rio", "line_discount": 20, "bill_discount_share": 10,
             "tax_amount": 0, "rate_card_value": 500, "commission_base": 500,
             "price_deviates": False, "is_custom_line": False,
             "item_name": "Haircut", "catalog_price": 500, "unit_price": 500},
        ],
    )
    notes = " ".join(get_staff_salary("rio", "", "", [], _Ctx())["people"][0]["assumptions"])
    assert "₹20 of per-line discount" in notes
    assert "share of bill-level discounts" in notes
    assert "split by line value" in notes


def test_price_anomaly_is_surfaced(_patch_client):
    """A service billed off the rate card is the difference between a bespoke price and a typo,
    and only the owner can say which."""
    _patch_client["client"] = _Client(
        members=[RIO], rules={"u-rio": VECTOR_RULES}, earnings={"u-rio": VECTOR_EARNINGS},
        economics=[
            {"staff_user_id": "u-rio", "line_discount": 0, "bill_discount_share": 0,
             "tax_amount": 0, "rate_card_value": 150, "commission_base": 150,
             "price_deviates": True, "is_custom_line": False,
             "item_name": "Haircut", "catalog_price": 100, "unit_price": 150},
        ],
    )
    notes = " ".join(get_staff_salary("rio", "", "", [], _Ctx())["people"][0]["assumptions"])
    assert "billed at ₹150" in notes and "menu says ₹100" in notes


def test_missing_disclosure_degrades_to_a_caveat_not_a_wrong_number(_patch_client):
    """line_economics is additive. If it cannot be read the figure is still right — only the
    caveat is missing, and the answer must say so rather than implying there were no discounts."""
    _patch_client["client"] = _Client(
        members=[RIO], rules={"u-rio": VECTOR_RULES}, earnings={"u-rio": VECTOR_EARNINGS},
        economics_raises=True,
    )
    person = get_staff_salary("rio", "", "", [], _Ctx())["people"][0]
    assert person["total"] == "5480", "the pay figure must not depend on the disclosure layer"
    assert any("could not be verified" in a for a in person["assumptions"])


def test_no_discounts_says_so_explicitly(_patch_client):
    _patch_client["client"] = _Client(
        members=[RIO], rules={"u-rio": VECTOR_RULES}, earnings={"u-rio": VECTOR_EARNINGS},
        economics=[
            {"staff_user_id": "u-rio", "line_discount": 0, "bill_discount_share": 0,
             "tax_amount": 0, "rate_card_value": 500, "commission_base": 500,
             "price_deviates": False, "is_custom_line": False,
             "item_name": "Haircut", "catalog_price": 500, "unit_price": 500},
        ],
    )
    notes = " ".join(get_staff_salary("rio", "", "", [], _Ctx())["people"][0]["assumptions"])
    assert "No discounts were given" in notes


# ── dates ───────────────────────────────────────────────────────────────────────────────────

def test_custom_range_is_passed_through_to_the_rpc(_patch_client):
    """Arbitrary date ranges are the whole point — an SMB negotiates pay mid-month."""
    client = _Client(members=[RIO], rules={"u-rio": VECTOR_RULES},
                     earnings={"u-rio": VECTOR_EARNINGS})
    _patch_client["client"] = client
    out = get_staff_salary("rio", "2026-06-01", "2026-06-14", [], _Ctx())
    assert out["period_from"] == "2026-06-01"
    assert out["period_to"] == "2026-06-14"
    earnings_call = next(p for n, p in client.rpc_calls if n == "get_staff_earnings")
    assert earnings_call["p_from"] == "2026-06-01"
    assert earnings_call["p_to"] == "2026-06-14"


def test_reversed_range_is_corrected_not_silently_empty(_patch_client):
    _patch_client["client"] = _Client(
        members=[RIO], rules={"u-rio": VECTOR_RULES}, earnings={"u-rio": VECTOR_EARNINGS})
    out = get_staff_salary("rio", "2026-06-30", "2026-06-01", [], _Ctx())
    assert out["period_from"] == "2026-06-01" and out["period_to"] == "2026-06-30"


def test_garbage_dates_fall_back_to_month_to_date(_patch_client):
    _patch_client["client"] = _Client(
        members=[RIO], rules={"u-rio": VECTOR_RULES}, earnings={"u-rio": VECTOR_EARNINGS})
    out = get_staff_salary("rio", "not-a-date", "also-bad", [], _Ctx())
    assert out["period_from"].endswith("-01"), "defaults to the 1st of the current month"


def test_segments_are_requested_for_the_whole_range(_patch_client):
    """Migration 039 parity: the rule resolution asks for every segment covering
    [period_from, period_to] (get_salary_rule_segments), not a single "rule as of the end"
    snapshot — a raise or a cycle change mid-period must be picked up, not silently ignored in
    favour of whichever rule happened to be in force on the last day."""
    client = _Client(members=[RIO], rules={"u-rio": VECTOR_RULES},
                     earnings={"u-rio": VECTOR_EARNINGS})
    _patch_client["client"] = client
    get_staff_salary("rio", "2026-06-01", "2026-06-14", [], _Ctx())
    seg_call = next(p for n, p in client.rpc_calls if n == "get_salary_rule_segments")
    assert seg_call["p_from"] == "2026-06-01"
    assert seg_call["p_to"] == "2026-06-14"


def test_mid_period_rule_change_is_split_into_segments(_patch_client):
    """A raise mid-period is applied from the date it took effect, not retroactively (the old
    rule) or too early (the new one) across the whole span — mirrors compute_payroll_core's
    segment-splitting (SQL, migrations 033/034/039)."""
    _patch_client["client"] = _Client(
        members=[RIO],
        segments={"u-rio": [
            {"segment_from": "2026-08-01", "segment_to": "2026-08-15",
             "rules": [{"kind": "flat_base", "amount": 3000}],
             "pay_cycle_type": "NONE", "pay_cycle_days": None, "effective_from": "2026-08-01"},
            {"segment_from": "2026-08-16", "segment_to": "2026-08-31",
             "rules": [{"kind": "flat_base", "amount": 6200}],
             "pay_cycle_type": "NONE", "pay_cycle_days": None, "effective_from": "2026-08-16"},
        ]},
        earnings={"u-rio": []},
    )
    person = get_staff_salary("rio", "2026-08-01", "2026-08-31", [], _Ctx())["people"][0]

    assert person["total"] == "9200"
    assert len(person["steps"]) == 2
    assert person["steps"][0]["segment_from"] == "2026-08-01"
    assert person["steps"][1]["segment_from"] == "2026-08-16"


def test_fixed_days_cycle_prorates_the_base(_patch_client):
    """Same fixture verified live against the database and against salary.ts's self-check this
    session: a ₹6,000 base on a 30-day cycle, over an exact 15-day segment, is exactly half."""
    _patch_client["client"] = _Client(
        members=[RIO],
        segments={"u-rio": [{
            "segment_from": "2026-08-01", "segment_to": "2026-08-15",
            "rules": [{"kind": "flat_base", "amount": 6000}],
            "pay_cycle_type": "FIXED_DAYS", "pay_cycle_days": 30, "effective_from": "2026-08-01",
        }]},
        earnings={"u-rio": []},
    )
    person = get_staff_salary("rio", "2026-08-01", "2026-08-15", [], _Ctx())["people"][0]
    assert person["total"] == "3000.00"


def test_rule_gap_is_disclosed_and_excluded_never_silently_dropped(_patch_client):
    """A rule closed with no successor covering part of the range — newly possible since
    migration 039 — must be disclosed as a GAP, and the real work inside it must not be folded
    into the total or silently vanish."""
    _patch_client["client"] = _Client(
        members=[RIO],
        segments={"u-rio": [{
            "segment_from": "2026-08-10", "segment_to": "2026-08-31",
            "rules": [{"kind": "flat_base", "amount": 5000}],
            "pay_cycle_type": "NONE", "pay_cycle_days": None, "effective_from": "2026-08-10",
        }]},
        earnings={"u-rio": []},
    )
    person = get_staff_salary("rio", "2026-08-01", "2026-08-31", [], _Ctx())["people"][0]

    assert person["total"] == "5000"
    assert person["rule_gap"]["gap_periods"] == [{"gap_from": "2026-08-01", "gap_to": "2026-08-09"}]
    notes = " ".join(person["assumptions"])
    assert "2026-08-01 to 2026-08-09" in notes
    assert "NOT included" in notes


# ── resilience ──────────────────────────────────────────────────────────────────────────────

def test_no_staff_at_all_is_a_typed_refusal(_patch_client):
    _patch_client["client"] = _Client(members=[OWNER])
    out = get_staff_salary("", "", "", [], _Ctx())
    assert out["reason"] == "no_staff"


def test_earnings_read_failure_is_reported_not_swallowed(_patch_client):
    class Boom(_Client):
        def rpc(self, name, params):
            if name == "get_staff_earnings":
                raise RuntimeError("timeout")
            return super().rpc(name, params)

    _patch_client["client"] = Boom(members=[RIO], rules={"u-rio": VECTOR_RULES})
    person = get_staff_salary("rio", "", "", [], _Ctx())["people"][0]
    assert person["reason"] == "read_failed"
    assert "total" not in person


def test_work_that_no_rule_covers_is_surfaced(_patch_client):
    """The real-data case that prompted this: Rio's saved rule is {flat_base 5000, per_item
    "haircut" 10} and the only service recorded was a Beard Trim. So ₹100 of real work matched
    nothing. Correct per the rule as written — and invisible unless it is stated, which is how a
    renamed catalog item silently drops out of a group forever."""
    _patch_client["client"] = _Client(
        members=[RIO],
        rules={"u-rio": {"rules": [{"kind": "flat_base", "amount": 5000},
                                   {"kind": "per_item", "group": "haircut", "amount": 10}],
                         "effective_from": "2026-08-11"}},
        earnings={"u-rio": [
            {"service_group": "beard trim", "item_name": "Beard Trim",
             "quantity": 1, "revenue": 100},
        ]},
    )
    person = get_staff_salary("rio", "", "", [], _Ctx())["people"][0]

    assert person["total"] == "5000", "base only — the trim matches no rule"
    assert len(person["unmatched_services"]) == 1
    assert person["unmatched_services"][0]["item_name"] == "Beard Trim"
    assert person["unmatched_value"] == 100.0
    notes = " ".join(person["assumptions"])
    assert "matched NO rule" in notes
    assert "1x Beard Trim" in notes


def test_partial_match_names_the_actually_unmatched_rows(_patch_client):
    """Regression: `compute_rules` runs over `_tag_rows`'s output, which drops non-matching rows
    and duplicates multi-group matches — neither the same length nor order as the real earnings
    list. `matched_row_indices` used to be positions in THAT list, then got used to index the
    REAL list here — so with a partial match (the normal case: some services match a rule,
    some don't, exactly Rio's real 9-service situation) this could name the wrong rows as
    matched/unmatched. Three real rows, only the two Haircut ones matching "haircut": the
    Facial row (position 1) must be the one and only unmatched row, and the per_item step must
    trace back to the two real Haircut rows, not whichever rows happened to land at those
    positions in the filtered list."""
    _patch_client["client"] = _Client(
        members=[RIO],
        rules={"u-rio": {"rules": [{"kind": "per_item", "group": "haircut", "amount": 10}],
                         "effective_from": "2026-08-01"}},
        earnings={"u-rio": [
            {"service_group": "haircut", "item_name": "Haircut", "quantity": 1, "revenue": 200},
            {"service_group": "facial", "item_name": "Facial", "quantity": 1, "revenue": 400},
            {"service_group": "haircut", "item_name": "Haircut", "quantity": 1, "revenue": 200},
        ]},
    )
    person = get_staff_salary("rio", "", "", [], _Ctx())["people"][0]

    assert len(person["unmatched_services"]) == 1
    assert person["unmatched_services"][0]["item_name"] == "Facial"
    assert person["unmatched_value"] == 400.0

    per_item = next(s for s in person["steps"] if s["kind"] == "per_item")
    assert len(per_item["items"]) == 2
    assert all(i["item_name"] == "Haircut" for i in per_item["items"])


def test_fully_matched_work_produces_no_unmatched_warning(_patch_client):
    _patch_client["client"] = _Client(
        members=[RIO], rules={"u-rio": VECTOR_RULES}, earnings={"u-rio": VECTOR_EARNINGS})
    person = get_staff_salary("rio", "", "", [], _Ctx())["people"][0]
    assert person["unmatched_services"] == []
    assert "matched NO rule" not in " ".join(person["assumptions"])


# ── the what-if: the owner describes a rule out loud ────────────────────────────────────────

WHAT_IF = [
    {"kind": "flat_base", "amount": 5000},
    {"kind": "percent_of_value", "group": "haircut", "percent": 50},
    {"kind": "per_item", "group": "facial", "amount": 10},
]


def test_what_if_computes_without_a_saved_rule(_patch_client):
    """"what would Rio make on 50% of haircuts and a ₹5,000 base?" — the person has NO saved rule,
    and the answer must still come out, because nothing is being paid on it."""
    _patch_client["client"] = _Client(
        members=[RIO], rules={}, earnings={"u-rio": VECTOR_EARNINGS})
    out = get_staff_salary("rio", "", "", WHAT_IF, _Ctx())
    person = out["people"][0]
    assert out["is_what_if"] is True
    assert person["ok"] is True
    assert person["rule_source"] == "what_if"
    # 5000 base + 50% of 7000 haircuts + ₹10 × 4 facials = 5000 + 3500 + 40
    assert person["total"] == "8540"


def test_what_if_offers_the_rule_for_saving_without_saving_it(_patch_client):
    """The model proposes; the owner confirms what is on screen; the SERVER writes. The payload the
    client posts back is the same object shown on the card."""
    _patch_client["client"] = _Client(
        members=[RIO], rules={}, earnings={"u-rio": VECTOR_EARNINGS})
    out = get_staff_salary("rio", "2026-06-01", "2026-06-30", WHAT_IF, _Ctx())

    pending = out["people"][0]["pending_rule"]
    assert pending["staff_user_id"] == "u-rio"
    assert pending["rules"] == WHAT_IF
    # The accept endpoint keys off effective_from, so the payload must carry it.
    assert pending["effective_from"] == "2026-06-01"
    # NO card action yet: CardMessage.tsx dispatches action.prompt into the chat send function, so
    # a payload-carrying action would render a button that sends undefined. Pinned by a test so
    # turning it on is a deliberate change made alongside the client wiring.
    assert "actions" not in out["ui_card"], "do not ship a dead button on a pay card"
    assert "Nothing saved yet" in out["ui_card"]["footer"]
    assert "nothing has been saved" in out["guidance"].lower()
    assert "Salaries & commission" in out["guidance"]


def test_saved_rule_path_carries_no_pending_rule(_patch_client):
    """No accept button when the figure came from the rule already on file — there is nothing to
    accept, and offering it would imply the saved rule was a suggestion."""
    _patch_client["client"] = _Client(
        members=[RIO], rules={"u-rio": VECTOR_RULES}, earnings={"u-rio": VECTOR_EARNINGS})
    out = get_staff_salary("rio", "", "", [], _Ctx())
    assert out["is_what_if"] is False
    assert "pending_rule" not in out["people"][0]
    assert "actions" not in out["ui_card"]
    assert out["people"][0]["rule_source"] == "saved"


def test_card_kind_matches_its_shape(_patch_client):
    """"What is Rio's salary" returned a blank app, not a card.

    This card is title/rows, and it was tagged `kind: "derivation"` — a kind that names
    the answer/steps shape in services/narration/cards.py. The frontend dispatches on
    kind, DerivationCard read `answer.label` off undefined, and the TypeError reached the
    React root: no thread list, no composer, and no recovery, because the card replays
    from ADK session history on every reload.

    A multi-person pay card is also not a derivation in any sense — each row is one
    person's total, so it is a table. Hence `staff_pay`.
    """
    _patch_client["client"] = _Client(
        members=[RIO], rules={"u-rio": VECTOR_RULES}, earnings={"u-rio": VECTOR_EARNINGS})
    card = get_staff_salary("rio", "", "", [], _Ctx())["ui_card"]

    assert card["kind"] == "staff_pay"
    for field in ("answer", "steps", "assumptions", "groups", "periods", "delta"):
        assert field not in card, f"a title/rows card must not carry {field!r} from another shape"
    # The fallback layout needs both of these to render at all.
    assert card["title"] and isinstance(card["rows"], list) and card["rows"]
    # The per-person working, which is what makes this card answerable rather than assertive.
    assert card["rows"][0]["detail"]


def test_single_person_card_shows_the_real_derivation_not_one_row(_patch_client):
    """Regression: this card used to be ONE row (the person's total), even when reporting on
    exactly one named person — unlike get_my_salary's card, which is one row per STEP. That
    inconsistency is why "my own pay" already showed a breakdown and "Rio's pay" didn't. For
    the single-person case the card must now be step-by-step, same as get_my_salary's."""
    _patch_client["client"] = _Client(
        members=[RIO], rules={"u-rio": VECTOR_RULES}, earnings={"u-rio": VECTOR_EARNINGS})
    card = get_staff_salary("rio", "", "", [], _Ctx())["ui_card"]

    labels = [r["label"] for r in card["rows"]]
    assert "Base" in labels
    assert any("haircut" in l.lower() for l in labels)
    assert any("facial" in l.lower() for l in labels)
    assert labels[-1].startswith("Total")
    assert card["rows"][-1]["emphasis"] is True


def test_single_person_card_discloses_unmatched_work(_patch_client):
    """The unmatched-work caveat must be visible in the CARD itself, not only buried in the
    model's prose — an owner scanning the card should see it without reading a word."""
    _patch_client["client"] = _Client(
        members=[RIO],
        rules={"u-rio": {"rules": [{"kind": "flat_base", "amount": 5000},
                                   {"kind": "per_item", "group": "haircut", "amount": 10}],
                         "effective_from": "2026-08-11"}},
        earnings={"u-rio": [
            {"service_group": "beard trim", "item_name": "Beard Trim",
             "quantity": 1, "revenue": 100},
        ]},
    )
    card = get_staff_salary("rio", "", "", [], _Ctx())["ui_card"]
    row = next(r for r in card["rows"] if r["label"] == "Not covered by any rule")
    assert "Beard Trim" in row["detail"]


def test_single_person_card_discloses_a_rule_gap(_patch_client):
    """Same principle as unmatched work, for the more severe case: no rule at all for part of
    the period. Must be visible in the card, not only in the assumptions text."""
    _patch_client["client"] = _Client(
        members=[RIO],
        segments={"u-rio": [{
            "segment_from": "2026-08-10", "segment_to": "2026-08-31",
            "rules": [{"kind": "flat_base", "amount": 5000}],
            "pay_cycle_type": "NONE", "pay_cycle_days": None, "effective_from": "2026-08-10",
        }]},
        earnings={"u-rio": []},
    )
    card = get_staff_salary("rio", "2026-08-01", "2026-08-31", [], _Ctx())["ui_card"]
    row = next(r for r in card["rows"] if r["label"] == "No rule on file for part of this period")
    assert "2026-08-01 to 2026-08-09" in row["detail"]


@pytest.mark.parametrize("bad,needle", [
    ([{"kind": "bonus", "amount": 100}], "Unknown rule kind"),
    ([{"kind": "per_item", "group": "haircut"}], "needs 'amount'"),
    ([{"kind": "percent_of_value", "group": "x", "percent": 150}], "between 0 and 100"),
    ([{"kind": "flat_base"}], "needs 'amount'"),
    ("not a list", "must be a list"),
])
def test_a_malformed_what_if_is_refused_with_the_reason(_patch_client, bad, needle):
    """The model is told which field it left out, not that arithmetic failed — otherwise it guesses
    at the missing part, which on a pay rule is how a wrong number gets saved."""
    _patch_client["client"] = _Client(members=[RIO])
    out = get_staff_salary("rio", "", "", bad, _Ctx())
    assert out["ok"] is False
    assert out["reason"] == "bad_rule"
    assert needle in out["message"]


def test_a_what_if_across_the_whole_team_is_refused(_patch_client):
    """One proposed rule applied to everybody would produce figures whose scope nobody agreed, and
    the accept payload could only name one of them."""
    _patch_client["client"] = _Client(
        members=[RIO, SAHIL], rules={}, earnings={"u-rio": VECTOR_EARNINGS, "u-sahil": []})
    out = get_staff_salary("", "", "", WHAT_IF, _Ctx())
    assert out["ok"] is False
    assert out["reason"] == "what_if_needs_one_person"
    assert set(out["people_here"]) == {"Rio Fernandes", "Sahil Kadam"}


def test_guidance_forbids_calling_it_payroll(_patch_client):
    _patch_client["client"] = _Client(
        members=[RIO], rules={"u-rio": VECTOR_RULES}, earnings={"u-rio": VECTOR_EARNINGS})
    out = get_staff_salary("rio", "", "", [], _Ctx())
    assert "not a payroll document" in out["guidance"]
