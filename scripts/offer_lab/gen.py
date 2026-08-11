"""gen.py -- the synthetic archetype x volume generator. P2.

SELECTION_VALIDATION.md §3. Six archetypes (§3.1) x seven volume rungs (§3.4),
seeded and reproducible: same seed -> identical dataset -> identical
selection (§4's closing rule). Ground truth (regularity, churn_hazard,
response_class, true_cycle_days) is written to offer_lab.* tables that
pipeline.py must never read -- see schema.sql's header and
tests/test_no_leak.py.

Deliberately NOT imported by pipeline.py. That import boundary is the single
most important property of this harness (§4 hard rule 1): the moment the
pipeline can see a latent parameter, every downstream number is fiction.
"""
from __future__ import annotations

import argparse
import hashlib
import random
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from db import connect, execute, executemany

# ---------------------------------------------------------------------------
# §3.1 -- six archetypes
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ServiceTrack:
    category: str
    median_cycle_days: float
    cv: float
    weight: float  # fraction of a customer's visits that go to this track


@dataclass(frozen=True)
class Archetype:
    code: str
    salon_type: str          # MENS / WOMENS / UNISEX
    pricing_tier: str        # BUDGET / MID / LUXURY
    ticket: float            # AOV, INR
    tracks: tuple[ServiceTrack, ...]
    heavy_tail: bool = False   # UNISEX_CHAOTIC: a long-gap tail beyond the CV
    bimodal_split: float | None = None  # BIMODAL_MIXED: prob of belonging to the tight cluster
    bimodal_alt_cycle: float | None = None
    bimodal_alt_cv: float | None = None
    acyclic: bool = False       # SEASONAL_BRIDAL: no natural cadence at all
    # §3.3 response-class weights, in the fixed order below.
    response_weights: tuple[float, float, float, float, float] = (0.30, 0.25, 0.15, 0.25, 0.05)


RESPONSE_CLASSES = ("ALWAYS_COMES", "OFFER_MOVED", "OFFER_ONLY", "NEVER_RESPONDS", "ANNOYED")

ARCHETYPES: dict[str, Archetype] = {
    "BARBER_TIGHT": Archetype(
        code="BARBER_TIGHT", salon_type="MENS", pricing_tier="BUDGET", ticket=250.0,
        tracks=(ServiceTrack("HAIR", 26.0, 0.15, 1.0),),
        response_weights=(0.70, 0.10, 0.05, 0.13, 0.02),
    ),
    "UNISEX_CHAOTIC": Archetype(
        code="UNISEX_CHAOTIC", salon_type="UNISEX", pricing_tier="MID", ticket=600.0,
        tracks=(ServiceTrack("HAIR", 45.0, 0.85, 1.0),),
        heavy_tail=True,
        response_weights=(0.15, 0.30, 0.20, 0.30, 0.05),
    ),
    "WOMENS_PREMIUM": Archetype(
        code="WOMENS_PREMIUM", salon_type="WOMENS", pricing_tier="LUXURY", ticket=2200.0,
        tracks=(
            ServiceTrack("HAIR", 35.0, 0.25, 0.5),
            ServiceTrack("COLOUR", 75.0, 0.30, 0.35),
            ServiceTrack("SKIN", 30.0, 0.35, 0.15),
        ),
        response_weights=(0.40, 0.25, 0.08, 0.20, 0.07),
    ),
    "BIMODAL_MIXED": Archetype(
        code="BIMODAL_MIXED", salon_type="UNISEX", pricing_tier="MID", ticket=700.0,
        tracks=(ServiceTrack("HAIR", 30.0, 0.20, 1.0),),
        bimodal_split=0.40, bimodal_alt_cycle=90.0, bimodal_alt_cv=0.70,
        response_weights=(0.30, 0.25, 0.15, 0.25, 0.05),
    ),
    "THIN_NEW": Archetype(
        code="THIN_NEW", salon_type="UNISEX", pricing_tier="MID", ticket=500.0,
        tracks=(ServiceTrack("HAIR", 32.0, 0.30, 1.0),),
        response_weights=(0.30, 0.25, 0.15, 0.25, 0.05),
    ),
    "SEASONAL_BRIDAL": Archetype(
        code="SEASONAL_BRIDAL", salon_type="WOMENS", pricing_tier="LUXURY", ticket=8000.0,
        tracks=(ServiceTrack("COLOUR", 999.0, 0.90, 1.0),),
        acyclic=True,
        response_weights=(0.20, 0.05, 0.05, 0.60, 0.10),
    ),
}

# ---------------------------------------------------------------------------
# §3.4 -- the volume ladder
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Rung:
    code: str
    age_days: int
    customers: int
    visits_per_customer: float


VOLUME_LADDER: tuple[Rung, ...] = (
    Rung("V0", 1, 0, 0.0),
    Rung("V1", 14, 12, 1.0),
    Rung("V2", 42, 40, 1.4),
    Rung("V3", 90, 80, 2.5),
    Rung("V4", 180, 150, 4.0),
    Rung("V5", 365, 250, 7.0),
    Rung("V6", 730, 400, 12.0),
)

# ---------------------------------------------------------------------------
# generation
# ---------------------------------------------------------------------------


def _sample_gap(rng: random.Random, median: float, cv: float, heavy_tail: bool = False) -> float:
    """A positive gap in days with the given median and coefficient of variation.

    Lognormal is the natural choice for inter-visit gaps: always positive,
    right-skewed (people are early sometimes, very late other times, never
    "negative-late"). sigma is derived from the target CV via the standard
    lognormal identity, not tuned by eye.
    """
    sigma = max((cv ** 2 + 1) ** 0.5, 1e-6)
    sigma = (sigma - 1) ** 0.5 if sigma > 1 else 0.05
    # A closed-form CV->sigma solve for lognormal: CV^2 = exp(sigma^2) - 1.
    import math
    sigma = math.sqrt(math.log(1.0 + cv ** 2))
    mu = math.log(median)
    gap = rng.lognormvariate(mu, sigma)
    if heavy_tail and rng.random() < 0.08:
        gap *= rng.uniform(2.5, 5.0)  # the "heavy tail" UNISEX_CHAOTIC needs
    return max(gap, 1.0)


def _customer_track_cycles(rng: random.Random, arche: Archetype) -> list[tuple[str, float, float]]:
    """Per-track (category, this customer's true cycle, this customer's CV).

    Draws each customer's own cycle around the track's population median so
    customers are not clones of each other -- otherwise every synthetic
    result would be a statement about one number, not a distribution.
    """
    out = []
    for track in arche.tracks:
        if arche.bimodal_split is not None:
            # BIMODAL_MIXED: this customer belongs to the tight cluster or the
            # churny tail, not a blend of both -- that's the point of the
            # archetype (§3.1: "does the population prior get dragged").
            if rng.random() < arche.bimodal_split:
                cust_median, cust_cv = track.median_cycle_days, track.cv
            else:
                cust_median, cust_cv = arche.bimodal_alt_cycle, arche.bimodal_alt_cv
        else:
            cust_median = track.median_cycle_days * rng.uniform(0.85, 1.15)
            cust_cv = max(track.cv * rng.uniform(0.8, 1.2), 0.05)
        out.append((track.category, cust_median, cust_cv))
    return out


def _draw_response_class(
    rng: random.Random, weights: tuple[float, ...], regularity: float, churn_hazard: float
) -> str:
    """Draw a response class, TILTED by this customer's own regularity and
    churn_hazard -- not just the archetype's population base rate.

    §3.3's weight table is explicitly "invented... not measurements," and
    §0 lists "reaction to being messaged" as an axis separate from
    "loyalty" on purpose. But drawing response_class with NO dependence at
    all on regularity/churn_hazard makes every selection signal available
    to a selector (which only ever sees gaps and timing) uncorrelated with
    the ground truth being scored against -- precision could then never
    exceed the population base rate for ANY selector, oracle included, and
    the bake-off (P6) would not be measuring anything. This tilt is a
    disclosed extension of the already-invented model, not a re-derivation
    of a locked decision: clockwork + attached customers lean ALWAYS_COMES,
    irregular + detached customers lean OFFER_ONLY/NEVER_RESPONDS/ANNOYED,
    and OFFER_MOVED -- "the only class where messaging creates value" --
    needs a REAL schedule to pull forward, so it leans toward moderate
    regularity rather than either extreme.
    """
    reg_score = 1.0 - (regularity - 0.08) / (0.90 - 0.08)  # 1.0 = clockwork, 0.0 = chaotic
    reg_score = min(max(reg_score, 0.0), 1.0)
    attach_score = 1.0 - churn_hazard  # 1.0 = very attached, 0.0 = about to churn

    always, moved, only, never, annoyed = weights
    tilted = (
        always * (0.4 + 0.8 * reg_score) * (0.4 + 0.8 * attach_score),
        moved * (0.5 + reg_score * (1.0 - reg_score) * 2.0) * (0.4 + 0.8 * attach_score),
        only * (0.4 + 0.8 * (1.0 - attach_score)),
        never * (0.5 + 0.6 * (1.0 - reg_score)),
        annoyed,
    )
    return rng.choices(RESPONSE_CLASSES, weights=tilted, k=1)[0]


@dataclass
class GeneratedCustomer:
    id: str
    full_name: str
    phone_number: str
    accepts_marketing: bool
    birth_month: int | None
    birth_day: int | None
    created_at: datetime
    tracks: list[tuple[str, float, float]]  # (category, cycle_days, cv)
    regularity: float
    churn_hazard: float
    response_class: str
    visit_days_by_category: dict[str, list[datetime]] = field(default_factory=dict)


def generate_dataset(archetype_code: str, rung_code: str, seed: int, now: datetime) -> dict:
    """Build one (archetype, rung, seed) dataset entirely in memory.

    Returns a plain dict the caller writes to Postgres -- kept separate from
    the DB write so a unit test can call this with no database at all.

    The RNG is seeded from (archetype_code, rung_code, seed) together, not
    `seed` alone -- each of the 42 cells needs its own independent branch and
    customer population. `seed` alone still fully determines the whole
    42-cell matrix (same seed -> identical 42 datasets), which is the
    reproducibility property §4 requires; it does not mean every cell draws
    from the same stream.
    """
    arche = ARCHETYPES[archetype_code]
    rung = next(r for r in VOLUME_LADDER if r.code == rung_code)
    cell_seed = f"{archetype_code}|{rung_code}|{seed}"
    rng = random.Random(cell_seed)

    org_id = _det_uuid(rng, "org")
    branch_id = _det_uuid(rng, "branch")

    customers: list[GeneratedCustomer] = []
    for i in range(rung.customers):
        cust_id = _det_uuid(rng, f"cust{i}")
        regularity = rng.uniform(0.08, 0.90)
        churn_hazard = rng.uniform(0.0, 1.0)
        response_class = _draw_response_class(rng, arche.response_weights, regularity, churn_hazard)
        birth_month = rng.randint(1, 12) if rng.random() < 0.6 else None
        birth_day = rng.randint(1, 28) if birth_month else None
        created_at = now - timedelta(days=rng.randint(0, rung.age_days))
        tracks = _customer_track_cycles(rng, arche)

        gc = GeneratedCustomer(
            id=cust_id,
            full_name=f"Customer {i}",
            phone_number=f"9{rng.randint(100000000, 999999999)}",
            accepts_marketing=rng.random() > 0.03,
            birth_month=birth_month,
            birth_day=birth_day,
            created_at=created_at,
            tracks=tracks,
            regularity=regularity,
            churn_hazard=churn_hazard,
            response_class=response_class,
        )
        _simulate_visit_history(rng, gc, arche, rung, now)
        customers.append(gc)

    return {
        "dataset_id": f"{archetype_code}_{rung_code}_seed{seed}",
        "archetype": archetype_code,
        "rung": rung_code,
        "seed": seed,
        "org_id": org_id,
        "branch_id": branch_id,
        "salon_type": arche.salon_type,
        "pricing_tier": arche.pricing_tier,
        "ticket": arche.ticket,
        "customers": customers,
    }


def _det_uuid(rng: random.Random, salt: str) -> str:
    """A UUID drawn from `rng`, not from the OS -- reproducibility requires
    every random byte in the dataset to come from the seeded generator."""
    return "%08x-%04x-%04x-%04x-%012x" % (
        rng.getrandbits(32), rng.getrandbits(16),
        (rng.getrandbits(16) & 0x0FFF) | 0x4000,
        (rng.getrandbits(16) & 0x3FFF) | 0x8000,
        rng.getrandbits(48),
    )


def _hash_uuid(*parts: str) -> str:
    """A UUID derived deterministically from `parts` via a hash, not `rng`.

    Used only for per-invoice ids, where the natural key is (customer,
    category, visit date) rather than a position in the RNG stream --
    hashing keeps two different runs that reach the same visit date
    assigning the same invoice id, which matters for ON CONFLICT DO NOTHING
    idempotency on re-generation.
    """
    digest = hashlib.sha256("|".join(parts).encode()).hexdigest()
    return f"{digest[0:8]}-{digest[8:12]}-4{digest[13:16]}-8{digest[17:20]}-{digest[20:32]}"


def _simulate_visit_history(
    rng: random.Random, gc: GeneratedCustomer, arche: Archetype, rung: Rung, now: datetime
) -> None:
    """Walk each track forward from `created_at`, emitting visit dates.

    The FIRST visit on a customer's primary track is `created_at` itself --
    a walk-in creates the customer row and the founding invoice in the same
    transaction (`upsert_walkin_customer`), so "1 visit" and "account exists"
    are the same event, not two independent draws. This is what makes V1
    (§3.4: "every customer has exactly one visit") land exactly on 1, not on
    a Poisson-ish mix of 0s and 2s.
    """
    target_total = max(int(round(rng.gauss(rung.visits_per_customer, rung.visits_per_customer * 0.3))), 1)
    if arche.acyclic:
        # SEASONAL_BRIDAL: 1-2 visits scattered with NO regular cadence at
        # all -- the point of §3.1's "event-driven, no natural cadence"
        # archetype. Still founds on created_at so it has at least one visit.
        n_extra = rng.randint(0, 1)
        track_cat = arche.tracks[0].category
        days = [gc.created_at]
        cursor = gc.created_at
        for _ in range(n_extra):
            cursor = cursor + timedelta(days=rng.randint(30, 300))
            if cursor >= now:
                break
            days.append(cursor)
        gc.visit_days_by_category[track_cat] = days
        return

    # Allocate the target visit count across this customer's tracks by track
    # weight. The primary (highest-weight) track gets the founding visit;
    # secondary tracks (WOMENS_PREMIUM's colour/skin) start from a clean gap
    # walk of their own -- a customer can have a haircut history going back
    # months before her first colour visit.
    track_weights = [t.weight for t in arche.tracks]
    total_weight = sum(track_weights)
    primary_category = arche.tracks[0].category
    for (category, cycle_days, cv), track in zip(gc.tracks, arche.tracks):
        n_this_track = max(int(round(target_total * (track.weight / total_weight))), 1)
        days: list[datetime] = []
        cursor = gc.created_at
        if category == primary_category:
            days.append(cursor)
            n_this_track -= 1
        for _ in range(n_this_track):
            gap = _sample_gap(rng, cycle_days, cv, heavy_tail=arche.heavy_tail)
            cursor = cursor + timedelta(days=gap)
            if cursor >= now:
                break
            days.append(cursor)
        gc.visit_days_by_category[category] = days


def write_dataset(conn, dataset: dict) -> None:
    """Persist a generated dataset into the public mirror + offer_lab ground truth."""
    execute(
        conn,
        "INSERT INTO organizations (id, is_active) VALUES (%s, TRUE) ON CONFLICT DO NOTHING",
        (dataset["org_id"],),
    )
    execute(
        conn,
        """
        INSERT INTO branches (id, org_id, is_active, enable_whatsapp, timezone,
                               message_wallet_balance, salon_type, pricing_tier,
                               max_concurrent_bookings)
        VALUES (%s, %s, TRUE, TRUE, 'Asia/Kolkata', 300, %s, %s, 2)
        ON CONFLICT DO NOTHING
        """,
        (dataset["branch_id"], dataset["org_id"], dataset["salon_type"], dataset["pricing_tier"]),
    )
    execute(
        conn,
        """
        INSERT INTO offer_lab.dataset_manifest (dataset_id, archetype, rung, seed, branch_id)
        VALUES (%s, %s, %s, %s, %s)
        ON CONFLICT (dataset_id) DO NOTHING
        """,
        (dataset["dataset_id"], dataset["archetype"], dataset["rung"], dataset["seed"], dataset["branch_id"]),
    )

    # One catalog item per distinct category across this archetype's tracks.
    category_to_item: dict[str, str] = {}
    seen_categories = {cat for gc in dataset["customers"] for cat in gc.visit_days_by_category} or {"HAIR"}
    for cat in sorted(seen_categories):
        item_id = _hash_uuid(dataset["dataset_id"], "catalog_item", cat)
        category_to_item[cat] = item_id
        execute(
            conn,
            """
            INSERT INTO catalog_items (id, branch_id, type, category, default_price, duration_minutes, is_active)
            VALUES (%s, %s, 'SERVICE', %s, %s, 30, TRUE)
            ON CONFLICT DO NOTHING
            """,
            (item_id, dataset["branch_id"], cat, dataset["ticket"]),
        )

    customer_rows = []
    latent_rows = []
    track_rows = []
    invoice_rows = []
    line_rows = []
    for gc in dataset["customers"]:
        customer_rows.append((
            gc.id, dataset["org_id"], dataset["branch_id"], gc.phone_number, gc.full_name,
            gc.accepts_marketing, gc.birth_month, gc.birth_day, gc.created_at,
        ))
        latent_rows.append((gc.id, dataset["dataset_id"], round(gc.regularity, 3),
                             round(gc.churn_hazard, 3), gc.response_class))
        for category, cycle_days, cv in gc.tracks:
            track_rows.append((gc.id, category, round(cycle_days, 2), round(cv, 3)))

        for category, days in gc.visit_days_by_category.items():
            item_id = category_to_item.get(category)
            for d in days:
                inv_id = _hash_uuid(gc.id, category, d.isoformat())
                invoice_rows.append((inv_id, dataset["org_id"], dataset["branch_id"], gc.id,
                                      "COMPLETED", dataset["ticket"], 0.0, dataset["ticket"], d))
                line_rows.append((inv_id, item_id, category, dataset["ticket"], 0.0, 0.0))

    executemany(
        conn,
        """INSERT INTO customers (id, org_id, branch_id, phone_number, full_name,
                                   accepts_marketing, birth_month, birth_day, created_at)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
        customer_rows,
    )
    executemany(
        conn,
        """INSERT INTO offer_lab.customer_latent (customer_id, dataset_id, regularity, churn_hazard, response_class)
           VALUES (%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
        latent_rows,
    )
    executemany(
        conn,
        """INSERT INTO offer_lab.customer_service_latent (customer_id, category, true_cycle_days, true_cv)
           VALUES (%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
        track_rows,
    )
    executemany(
        conn,
        """INSERT INTO invoices (id, org_id, branch_id, customer_id, status, subtotal_amount,
                                  discount_amount, total_amount, created_at)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
        invoice_rows,
    )
    executemany(
        conn,
        """INSERT INTO invoice_line_items (invoice_id, catalog_item_id, item_name, unit_price,
                                            line_discount_amount, commission_earned)
           VALUES (%s,%s,%s,%s,%s,%s)""",
        line_rows,
    )


def generate_all(seed: int = 42, now: datetime | None = None) -> list[str]:
    """Generate and persist all 6 archetypes x 7 rungs = 42 datasets. Returns dataset_ids."""
    now = now or datetime(2026, 8, 8, tzinfo=timezone.utc)
    ids = []
    with connect() as conn:
        for arche_code in ARCHETYPES:
            for rung in VOLUME_LADDER:
                ds = generate_dataset(arche_code, rung.code, seed, now)
                write_dataset(conn, ds)
                ids.append(ds["dataset_id"])
    return ids


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Generate the Phase 0 synthetic archetype x volume matrix.")
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()
    ids = generate_all(seed=args.seed)
    print(f"generated {len(ids)} datasets, seed={args.seed}")
