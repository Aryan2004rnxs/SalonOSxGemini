"""app/rebook.py — the "suggest their next visit" endpoint.

Reference: salon-erp-base/docs/migrations/040_rebook_ai_context.sql.

What is tested here is everything that happens AROUND the model call, because that is where the
correctness lives. The model's judgement ("colour today, so roots in three weeks") cannot be
unit-tested and is not tried; what can and must be tested is that a bad answer from it cannot
reach a booking:

  * the role gate admits exactly who can act on a suggestion, and no more
  * the ledger is not touched by anything that refuses for free
  * an invented service id, an out-of-range interval and a closed-hours time are all corrected
    rather than passed through
  * every failure path still returns a usable proposal, and hands the claim back

Plus one structural check: that this module has not quietly grown an import of the agent, which
is the property its whole separate existence rests on.

Run: python -m pytest gemini-orchestrator/tests/test_rebook.py -q
"""
from __future__ import annotations

import ast
import sys
from datetime import date
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import rebook  # noqa: E402
from app.auth import AuthContext  # noqa: E402

TODAY = date(2026, 8, 13)


def _auth(role="STAFF", plan="FULL"):
    return AuthContext(
        token="tok", user_id="u1", org_id="o1", branch_id="b1", role=role, plan_code=plan
    )


CATALOG = {
    "svc-colour": {"id": "svc-colour", "name": "Global colour", "price": 2400, "duration_minutes": 90},
    "svc-roots": {"id": "svc-roots", "name": "Root touch-up", "price": 1200, "duration_minutes": 45},
    "svc-cut": {"id": "svc-cut", "name": "Haircut", "price": 400, "duration_minutes": 30},
}


def _ctx(visits=None, *, found=True, phone=True, visit_count=None):
    visits = visits if visits is not None else []
    return {
        "found": found,
        "phone_bookable": phone,
        "today": TODAY.isoformat(),
        "timezone": "Asia/Kolkata",
        "horizon_days": 180,
        "visit_count": visit_count if visit_count is not None else len(visits),
        "visits": visits,
        "catalog": list(CATALOG.values()),
    }


def _visit(day, items, *, booked=None, billed="17:30"):
    return {
        "date": day,
        "weekday": "Thu",
        "is_today": day == TODAY.isoformat(),
        "days_ago": (TODAY - date.fromisoformat(day)).days,
        "billed_time": billed,
        "booked_time": booked,
        "items": [
            {
                "catalog_item_id": sid,
                "name": CATALOG[sid]["name"] if sid in CATALOG else "Custom",
                "price": 100,
                "duration_minutes": CATALOG[sid]["duration_minutes"] if sid in CATALOG else None,
                "bookable": sid in CATALOG,
            }
            for sid in items
        ],
    }


# ── Structure: the separation this module exists for ────────────────────────────────────────


def test_rebook_imports_no_agent_module():
    """The property the whole "separate endpoint" decision rests on.

    A single `from .agent import ...` would drag in the ADK runner, the session service, the tool
    declarations and the master prompt — at which point this stops being one cheap model turn and
    starts being the copilot with a different URL. Nothing about that failure would be visible in
    a passing suggestion, which is exactly why it is asserted statically rather than trusted.

    auth / ratelimit / supa / observability are the request boundary and ARE shared on purpose:
    duplicating a token check or a usage ledger is how one copy ends up missing a check.
    """
    tree = ast.parse((Path(rebook.__file__)).read_text(encoding="utf-8"))
    imported: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module:
            imported.append(node.module)
        elif isinstance(node, ast.Import):
            imported.extend(alias.name for alias in node.names)

    forbidden = [m for m in imported if m.split(".")[-1] in {"agent", "agents", "session", "live"}]
    assert not forbidden, f"app/rebook.py must stay independent of the agent: {forbidden}"


# ── The role gate ───────────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("role", ["OWNER", "MANAGER", "STAFF", "staff", " Owner "])
def test_roles_that_can_book_are_admitted(role):
    """Exactly create_staff_booking()'s list (migration 019) — anyone who can book can ask."""
    rebook._require_role(_auth(role=role))


@pytest.mark.parametrize("role", ["APPRENTICE", "", None, "ADMIN"])
def test_roles_that_cannot_book_are_refused(role):
    with pytest.raises(rebook.RebookError) as exc:
        rebook._require_role(_auth(role=role))
    assert exc.value.status == 403
    assert exc.value.reason == "not_permitted"


def test_apprentice_refusal_does_not_offer_a_retry_or_an_upgrade():
    """An apprentice cannot create a booking at all, so "try again" and "upgrade" are both lies.

    The message has to point at the only thing that actually works: ask somebody who can book.
    """
    with pytest.raises(rebook.RebookError) as exc:
        rebook._require_role(_auth(role="APPRENTICE"))
    message = str(exc.value).lower()
    assert "owner or manager" in message
    assert "upgrade" not in message and "try again" not in message


def test_staff_are_admitted_here_but_not_by_the_copilot():
    """The one intentional divergence from main.py's _AI_ALLOWED_ROLES, asserted so that a future
    "tidy-up" that unifies the two gates fails here and has to read the reasoning first."""
    from app.main import _AI_ALLOWED_ROLES

    assert "STAFF" not in _AI_ALLOWED_ROLES
    assert "STAFF" in rebook._ALLOWED_ROLES


# ── Preconditions refuse BEFORE the ledger is touched ───────────────────────────────────────


class _SpyLedger:
    """Records claims and releases so a test can assert nothing was billed."""

    def __init__(self):
        self.claims: list[str] = []
        self.releases: list[tuple[str, str]] = []

    def claim(self, auth, kind, **kw):
        self.claims.append(kind)
        return {"allowed": True, "ledger_id": "led-1"}

    def release(self, auth, kind, ledger_id):
        self.releases.append((kind, ledger_id))
        return True


@pytest.fixture
def ledger(monkeypatch):
    spy = _SpyLedger()
    monkeypatch.setattr(rebook.ratelimit, "claim", spy.claim)
    monkeypatch.setattr(rebook.ratelimit, "release", spy.release)
    return spy


def test_a_client_with_no_valid_phone_is_refused_without_being_billed(monkeypatch, ledger):
    """The gap this closes is real and it is at the far end of the flow.

    appointments.customer_phone has a CHECK for '^[0-9]{10,15}$' (migration 001) and
    create_staff_booking() forwards p_customer_phone to that INSERT unvalidated. So without this
    check the whole flow — the model call included — runs to completion and then dies on a raw
    constraint violation at the last step.
    """
    monkeypatch.setattr(rebook, "_context", lambda *a, **k: _ctx(phone=False))

    with pytest.raises(rebook.RebookError) as exc:
        rebook.suggest(_auth(), "cust-1", "b1")

    assert exc.value.reason == "no_phone"
    assert "10-digit" in str(exc.value)
    assert ledger.claims == [], "a refusal must not consume an AI action"


def test_an_unknown_customer_is_refused_without_being_billed(monkeypatch, ledger):
    monkeypatch.setattr(rebook, "_context", lambda *a, **k: _ctx(found=False))
    with pytest.raises(rebook.RebookError) as exc:
        rebook.suggest(_auth(), "cust-other-org", "b1")
    assert exc.value.status == 404
    assert ledger.claims == []


def test_a_branch_with_no_services_is_refused_without_being_billed(monkeypatch, ledger):
    ctx = _ctx()
    ctx["catalog"] = []
    monkeypatch.setattr(rebook, "_context", lambda *a, **k: ctx)
    with pytest.raises(rebook.RebookError) as exc:
        rebook.suggest(_auth(), "cust-1", "b1")
    assert exc.value.reason == "no_catalog"
    assert ledger.claims == []


def test_an_apprentice_is_refused_before_the_history_is_even_read(monkeypatch, ledger):
    def _boom(*a, **k):
        raise AssertionError("the role gate must run before any read")

    monkeypatch.setattr(rebook, "_context", _boom)
    with pytest.raises(rebook.RebookError):
        rebook.suggest(_auth(role="APPRENTICE"), "cust-1", "b1")
    assert ledger.claims == []


# ── Arithmetic: the answer every failure path falls back to ─────────────────────────────────


def test_median_ignores_one_forgotten_long_gap():
    """Migration 020's stated reason for median over mean, as a property.

    Gaps of 30, 32, 35 and one of 150: a mean says ~62 days, a median says ~33. Real salon data is
    full of exactly this outlier, and 62 would put a five-week client two months out.
    """
    visits = [
        {"date": "2026-08-13"},
        {"date": "2026-07-14"},  # 30
        {"date": "2026-06-12"},  # 32
        {"date": "2026-05-08"},  # 35
        {"date": "2025-12-09"},  # 150
    ]
    median, basis = rebook._median_interval(visits)
    assert basis == "CUSTOMER_MEDIAN"
    assert 30 <= median <= 35, median


def test_one_visit_has_no_measurable_rhythm():
    assert rebook._median_interval([{"date": "2026-08-13"}]) == (None, "FIRST_VISIT")
    assert rebook._median_interval([]) == (None, "NO_HISTORY")


def test_two_bills_on_one_day_do_not_become_a_zero_day_gap():
    """Migration 040 groups by date in SQL; this guards the Python half of the same decision."""
    median, basis = rebook._median_interval(
        [{"date": "2026-08-13"}, {"date": "2026-08-13"}, {"date": "2026-07-09"}]
    )
    assert median == 35 and basis == "SINGLE_GAP"


def test_booked_time_is_preferred_over_billed_time():
    """billed_time is a CHECKOUT — the end of a visit. Reading it as an arrival time would drift
    every suggestion later by the length of the service."""
    visits = [_visit("2026-08-13", ["svc-cut"], booked="16:30", billed="17:30")]
    assert rebook._usual_hour(visits) == "16:30"


def test_billed_time_is_used_only_when_nothing_was_ever_booked():
    visits = [_visit("2026-08-13", ["svc-cut"], booked=None, billed="19:00")]
    assert rebook._usual_hour(visits) == "19:00"


def test_the_usual_slot_survives_menu_thinning():
    """A 16:45 client must not be shown a menu that forces the model to move them."""
    slots = ["10:00", "10:15", "10:30", "16:30", "16:45", "17:00"]
    assert "16:45" in rebook._slot_menu(slots, "16:45")


def test_ties_break_later_not_earlier():
    assert rebook._nearest(["15:30", "16:30"], "16:00") == "16:30"


def test_a_reason_is_never_blank():
    """customerService.ts's rule 4: an unexplainable suggestion gets blind acceptance or blanket
    distrust, so `reason` is required rather than optional — including on the fallback path."""
    assert rebook._history_reason(_ctx(visit_count=4), 41).strip()
    assert rebook._history_reason(_ctx(visit_count=1), 28).strip()
    assert "no pattern" in rebook._history_reason(_ctx(visit_count=1), 28)


# ── Validation: the model is not trusted ────────────────────────────────────────────────────


def _resolve(suggestion, *, slots=("16:00", "16:30", "17:00"), visits=None, **kw):
    """Run _resolve with availability stubbed to a fixed grid."""
    visits = visits if visits is not None else [_visit("2026-08-13", ["svc-colour"], booked="16:30")]
    calls: list[tuple[str, int]] = []

    def _avail(auth, branch_id, day, duration):
        calls.append((day, duration))
        return list(slots)

    original = rebook._availability
    rebook._availability = _avail
    try:
        out = rebook._resolve(
            _auth(),
            "b1",
            suggestion,
            ctx=_ctx(visits),
            fallback_days=kw.get("fallback_days", 41),
            fallback_services=kw.get("fallback_services", ["svc-colour"]),
            catalog=CATALOG,
            today=TODAY,
            horizon=180,
            usual="16:30",
        )
    finally:
        rebook._availability = original
    return out, calls


def _sugg(**kw):
    kw.setdefault("interval_days", 21)
    kw.setdefault("service_ids", ["svc-roots"])
    kw.setdefault("reason", "Colour done today, so roots need evening out in about three weeks.")
    return rebook._Suggestion(**kw)


def test_a_good_answer_is_passed_through():
    out, _ = _resolve(_sugg(preferred_time="16:30"))
    assert out["date"] == "2026-09-03"  # 13 Aug + 21 days
    assert out["time"] == "16:30"
    assert out["serviceIds"] == ["svc-roots"]
    assert out["durationMinutes"] == 45
    assert out["source"] == "AI"
    assert out["intervalDays"] == 21


def test_an_invented_service_id_is_dropped():
    out, _ = _resolve(_sugg(service_ids=["svc-roots", "svc-does-not-exist"]))
    assert out["serviceIds"] == ["svc-roots"]


def test_an_answer_of_only_invented_ids_falls_back_to_same_again():
    """Not an error: "same again" is what migration 020 would have said, and it is right more
    often than anything clever. But the source must stop claiming to be AI."""
    out, _ = _resolve(_sugg(service_ids=["nope", "also-nope"]))
    assert out["serviceIds"] == ["svc-colour"]
    assert out["source"] == "HISTORY"


def test_duplicate_service_ids_are_collapsed():
    out, _ = _resolve(_sugg(service_ids=["svc-cut", "svc-cut", "svc-roots"]))
    assert out["serviceIds"] == ["svc-cut", "svc-roots"]
    assert out["durationMinutes"] == 75


@pytest.mark.parametrize("days,expected", [(0, 1), (-5, 1), (900, 180), (1, 1), (180, 180)])
def test_the_interval_is_clamped_to_the_booking_horizon(days, expected):
    """An unclamped interval suggests a date create_staff_booking() refuses, which surfaces as
    "that time was just taken" for a day the salon is wide open on — the exact bug migration 019
    was written to fix."""
    out, _ = _resolve(_sugg(interval_days=days))
    assert out["intervalDays"] == expected


def test_a_time_the_salon_is_not_open_at_is_snapped_to_a_real_slot():
    """The model cannot invent 19:45 at a salon that shuts at seven."""
    out, _ = _resolve(_sugg(preferred_time="19:45"), slots=("16:00", "16:30", "17:00"))
    assert out["time"] == "17:00"


def test_a_missing_time_falls_back_to_their_usual_hour():
    out, _ = _resolve(_sugg(preferred_time=None), slots=("10:00", "16:30", "18:00"))
    assert out["time"] == "16:30"


def test_availability_is_rechecked_at_the_real_duration_not_the_probed_one():
    """The menu the model saw was built from the fallback services' duration. A longer proposal
    can legitimately have fewer slots open than it was offered, and a slot that no longer fits is
    not a slot — so the second probe must use the chosen services' total."""
    out, calls = _resolve(_sugg(service_ids=["svc-cut", "svc-roots"]))
    assert out["durationMinutes"] == 75
    assert calls and calls[0][1] == 75, calls


def test_a_fully_booked_day_moves_to_a_neighbour():
    day_slots = {"2026-09-03": [], "2026-08-31": ["11:00"]}

    def _avail(auth, branch_id, day, duration):
        return list(day_slots.get(day, []))

    original = rebook._availability
    rebook._availability = _avail
    try:
        out = rebook._resolve(
            _auth(), "b1", _sugg(interval_days=21),
            ctx=_ctx([_visit("2026-08-13", ["svc-colour"])]),
            fallback_days=41, fallback_services=["svc-colour"], catalog=CATALOG,
            today=TODAY, horizon=180, usual="16:30",
        )
    finally:
        rebook._availability = original

    assert out["date"] == "2026-08-31"  # 21 - 3 days
    assert out["time"] == "11:00"


def test_no_slots_anywhere_still_returns_a_usable_date():
    """A refusal here would make the stylist start from scratch. The sheet's own slot grid shows
    the truth for the day, so a date with no time is strictly more useful than an error."""
    out, _ = _resolve(_sugg(interval_days=21), slots=())
    assert out["date"] == "2026-09-03"
    assert out["time"] is None


def test_a_dead_model_still_produces_the_arithmetic_answer():
    """Rule 1 from customerService.ts: a stylist at the till cannot wait on an inference, so
    history's answer must survive the model being absent entirely."""
    out, _ = _resolve(None, visits=[_visit("2026-08-13", ["svc-colour"], booked="16:30")])
    assert out["source"] == "HISTORY"
    assert out["serviceIds"] == ["svc-colour"]
    assert out["intervalDays"] == 41
    assert out["reason"].strip()


def test_an_overlong_reason_is_truncated_rather_than_dropped():
    out, _ = _resolve(_sugg(reason="x" * 500))
    assert len(out["reason"]) <= 160


# ── The ledger, end to end ──────────────────────────────────────────────────────────────────


def _suggest_with(monkeypatch, ledger, *, model_returns, slots=("16:00", "16:30")):
    monkeypatch.setattr(
        rebook, "_context", lambda *a, **k: _ctx([_visit("2026-08-13", ["svc-colour"], booked="16:30")])
    )
    monkeypatch.setattr(rebook, "_availability", lambda *a, **k: list(slots))
    monkeypatch.setattr(rebook, "_ask_model", lambda payload: model_returns)
    return rebook.suggest(_auth(), "cust-1", "b1")


def test_a_successful_suggestion_claims_once_and_releases_nothing(monkeypatch, ledger):
    out = _suggest_with(monkeypatch, ledger, model_returns=_sugg(preferred_time="16:30"))
    assert ledger.claims == ["rebook_suggest"]
    assert ledger.releases == []
    assert out["source"] == "AI"


def test_a_failed_model_call_hands_the_claim_back(monkeypatch, ledger):
    """Migration 038's invariant, applied to this endpoint: Google billed nothing for a call that
    did not happen, so the salon must not lose an action either. Without this, a broken suggestion
    feature reports itself as "you've reached today's limit" after thirty taps."""
    out = _suggest_with(monkeypatch, ledger, model_returns=None)
    assert ledger.claims == ["rebook_suggest"]
    assert ledger.releases == [("rebook_suggest", "led-1")]
    assert out["source"] == "HISTORY"
    assert out["reason"].strip(), "the fallback still has to explain itself"


def test_a_salon_closed_on_every_candidate_date_is_never_billed(monkeypatch, ledger):
    """No open slots means no menu, which means the model was never called at all."""
    called = []
    monkeypatch.setattr(
        rebook, "_context", lambda *a, **k: _ctx([_visit("2026-08-13", ["svc-colour"])])
    )
    monkeypatch.setattr(rebook, "_availability", lambda *a, **k: [])
    monkeypatch.setattr(rebook, "_ask_model", lambda payload: called.append(payload))

    out = rebook.suggest(_auth(), "cust-1", "b1")

    assert called == [], "no slots to offer means nothing to ask"
    assert ledger.releases == [("rebook_suggest", "led-1")]
    assert out["date"] and out["source"] == "HISTORY"


def test_the_model_never_sees_a_customer_id_or_a_phone_number(monkeypatch, ledger):
    """The prompt carries visits, a service menu and open slots. It does not need to know who the
    client is, so it is not told — the least it can leak is what it was never given."""
    seen: dict = {}
    monkeypatch.setattr(
        rebook, "_context", lambda *a, **k: _ctx([_visit("2026-08-13", ["svc-colour"], booked="16:30")])
    )
    monkeypatch.setattr(rebook, "_availability", lambda *a, **k: ["16:00", "16:30"])

    def _capture(payload):
        seen.update(payload)
        return _sugg(preferred_time="16:30")

    monkeypatch.setattr(rebook, "_ask_model", _capture)
    rebook.suggest(_auth(), "cust-1", "b1")

    blob = str(seen).lower()
    assert "cust-1" not in blob
    assert "phone" not in blob
    assert "customer_id" not in blob
