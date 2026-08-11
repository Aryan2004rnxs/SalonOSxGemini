"""The shared result shape and Decimal discipline for every compute operation.

Reference: docs/architecture/07-analyst-agent.md §4, §9.5; 00-principles.md I1.

Every operation in aggregate.py / commission_calc.py returns a `ComputeResult`
so a derivation is a **data structure**, not a sentence the model composed
(07 §4) — that is what makes the `derivation` card (doc 09 §3) possible: its
`steps[]` are these results, verbatim, never re-typed by an LLM.

Money is `Decimal`, never `float` (07 §4, §9.5 "no float anywhere in
compute. Lintable."). `to_decimal` is the one narrow gate a float can enter
this package through, and it refuses rather than silently widening — a float
that already lost precision upstream (e.g. `0.1 + 0.2`) must be caught at the
boundary, not laundered into a Decimal that looks exact but isn't.

Rounding happens ONCE, at presentation (07 §4) — every intermediate value in
`inputs`/`value` stays full precision so a chain of operations doesn't
compound rounding error.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Optional, Union

Numeric = Union[Decimal, int, str]


class ComputeError(Exception):
    """Raised for a malformed compute call — e.g. an unimplemented rule kind
    (doc 07 §8: "typed error naming supported kinds", never an improvisation)."""


def to_decimal(value: Numeric) -> Decimal:
    """The only entry point for turning caller input into a Decimal.

    Explicitly rejects `float` — a float has already lost precision by the
    time it reaches here, and converting it (rather than refusing it) would
    launder that loss into something that looks exact. `int` and numeric
    `str` are exact and safe to accept directly. `Decimal` passes through
    unchanged (asyncpg already returns NUMERIC columns as Decimal).
    """
    if isinstance(value, bool):  # bool is an int subclass; not a number here
        raise ComputeError(f"to_decimal() refuses bool: {value!r}")
    if isinstance(value, float):
        raise ComputeError(
            f"to_decimal() refuses float ({value!r}) — money is Decimal-only "
            "(doc 07 §4, §9.5). Pass a Decimal, int, or numeric str instead."
        )
    if isinstance(value, Decimal):
        return value
    if isinstance(value, int):
        return Decimal(value)
    if isinstance(value, str):
        try:
            return Decimal(value)
        except Exception as exc:  # noqa: BLE001 - re-raise as our own typed error
            raise ComputeError(f"to_decimal() could not parse {value!r} as a Decimal") from exc
    raise ComputeError(f"to_decimal() does not accept {type(value).__name__}: {value!r}")


def round_money(value: Decimal, *, places: int = 2) -> Decimal:
    """The ONE place rounding happens — at presentation, never mid-chain.

    Callers building a derivation keep every intermediate `ComputeResult`
    unrounded; only the final figure shown to the owner (or a card's display
    value) is rounded, and always half-up — the convention an Indian salon
    owner expects on a bill, not banker's rounding.
    """
    quantum = Decimal(1).scaleb(-places)
    return value.quantize(quantum, rounding=ROUND_HALF_UP)


@dataclass(frozen=True)
class ComputeResult:
    """{value, inputs, formula} — doc 07 §4's contract for every operation.

    `value`: the Decimal result. `None` only for a guarded operation that
        legitimately has no answer (e.g. `ratio` dividing by zero).
    `inputs`: every value the formula consumed, so the derivation card
        (doc 09 §3) can show its work without re-deriving anything.
    `formula`: a short, human-readable description of what ran — e.g.
        "20 × 14 (haircut)" — never a full sentence; narration.py composes
        the sentence around it.
    """

    value: Optional[Decimal]
    inputs: dict[str, Any] = field(default_factory=dict)
    formula: str = ""
