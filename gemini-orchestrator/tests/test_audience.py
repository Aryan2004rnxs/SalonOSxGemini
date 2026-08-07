"""Audience scope filter — the four branches of `filter_to_branch`.

Reference: docs/architecture/DECISIONS.md D-050, docs/architecture/09-data-contracts.md §8

No database. That is the point of splitting the async SQL derivation
(`attribute_branches`) from the pure decision (`filter_to_branch`): the decision is
where the bugs are, and it is testable without a connection string.

Run: python -m pytest gemini-orchestrator/tests/test_audience.py -q
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.data.audience import (  # noqa: E402
    DEFAULT_SCOPE,
    NO_ATTRIBUTION,
    OTHER_BRANCH,
    AudienceScope,
    BranchAttribution,
    filter_to_branch,
)

BRANCH_A = "aaaaaaaa-0000-0000-0000-000000000001"
BRANCH_B = "bbbbbbbb-0000-0000-0000-000000000002"


def _attr(customer_id: str, branch_id: str, visits: int = 3) -> BranchAttribution:
    return BranchAttribution(
        customer_id=customer_id,
        attributed_branch_id=branch_id,
        visits_at_branch=visits,
        last_seen_at_branch=None,
    )


ATTRIBUTION = {
    "c-own": _attr("c-own", BRANCH_A),
    "c-other": _attr("c-other", BRANCH_B, visits=9),
    # "c-unbilled" deliberately absent: no COMPLETED invoice anywhere in the org.
}


def test_default_is_branch_only():
    """The safe direction of error. Flipping this default is a product decision."""
    assert DEFAULT_SCOPE is AudienceScope.BRANCH_ONLY


def test_branch_only_keeps_own_and_drops_others_with_reasons():
    kept, dropped = filter_to_branch(
        ["c-own", "c-other", "c-unbilled"],
        ATTRIBUTION,
        branch_id=BRANCH_A,
        scope=AudienceScope.BRANCH_ONLY,
    )
    assert kept == ["c-own"]
    # Every exclusion carries a reason. A silent drop is the bug this guards:
    # the funnel must be able to tell the owner *why* 12 people vanished.
    assert dropped == {"c-other": OTHER_BRANCH, "c-unbilled": NO_ATTRIBUTION}


def test_org_wide_drops_nothing_including_unattributed():
    """`ORG_WIDE` is a genuine no-op, not "org-wide except the ones we can't place".

    The owner has said the branches share an audience, so "we don't know where they
    were served" is not a reason to skip someone.
    """
    kept, dropped = filter_to_branch(
        ["c-own", "c-other", "c-unbilled"],
        ATTRIBUTION,
        branch_id=BRANCH_A,
        scope=AudienceScope.ORG_WIDE,
    )
    assert kept == ["c-own", "c-other", "c-unbilled"]
    assert dropped == {}


def test_order_is_preserved():
    """The caller has already ranked. A filter that reshuffles silently re-ranks."""
    attribution = {
        "c3": _attr("c3", BRANCH_A),
        "c1": _attr("c1", BRANCH_A),
        "c2": _attr("c2", BRANCH_A),
    }
    kept, _ = filter_to_branch(
        ["c3", "c1", "c2"],
        attribution,
        branch_id=BRANCH_A,
        scope=AudienceScope.BRANCH_ONLY,
    )
    assert kept == ["c3", "c1", "c2"]


def test_single_branch_org_is_unaffected():
    """The common case: one branch, so BRANCH_ONLY must not cost anything."""
    attribution = {f"c{i}": _attr(f"c{i}", BRANCH_A) for i in range(5)}
    kept, dropped = filter_to_branch(
        list(attribution),
        attribution,
        branch_id=BRANCH_A,
        scope=AudienceScope.BRANCH_ONLY,
    )
    assert len(kept) == 5
    assert dropped == {}


def test_empty_candidate_list_is_normal():
    """Most finders return nothing most weeks — not an error path."""
    assert filter_to_branch([], ATTRIBUTION, branch_id=BRANCH_A, scope=DEFAULT_SCOPE) == (
        [],
        {},
    )


def test_scope_accepts_the_stored_string_values():
    """The column stores TEXT; the enum must round-trip what SQL hands back."""
    assert AudienceScope("BRANCH_ONLY") is AudienceScope.BRANCH_ONLY
    assert AudienceScope("ORG_WIDE") is AudienceScope.ORG_WIDE


if __name__ == "__main__":  # allow running without pytest installed
    import traceback

    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print(f"  [PASS] {name}")
            except Exception:  # noqa: BLE001
                failures += 1
                print(f"  [FAIL] {name}")
                traceback.print_exc()
    print(f"\n{'FAILED' if failures else 'OK'} — {failures} failure(s)")
    sys.exit(1 if failures else 0)
