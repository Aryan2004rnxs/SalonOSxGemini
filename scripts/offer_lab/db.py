"""Shared Postgres connection helper for the offer_lab harness.

Not itself one of SELECTION_VALIDATION.md §4's named files -- it exists so
gen.py, pipeline.py, baselines.py, load_real.py and report.py don't each
reimplement connection setup. Deliberately thin: no ORM, no connection pool
(this is a batch script, not a service).
"""
from __future__ import annotations

import os
from contextlib import contextmanager
from typing import Iterator

import psycopg2
import psycopg2.extras

DEFAULT_DSN = "postgresql://offer_lab:offer_lab_local_only@localhost:55432/offer_lab"


def dsn() -> str:
    return os.environ.get("OFFER_LAB_DSN", DEFAULT_DSN)


@contextmanager
def connect(read_only: bool = False) -> Iterator[psycopg2.extensions.connection]:
    """Yield a connection. Commits on clean exit, rolls back on exception.

    `read_only=True` sets the session to READ ONLY at the Postgres level --
    used by load_real.py, which must prove (not just promise) that it cannot
    write to a real database (SELECTION_VALIDATION.md §4 hard rule 2).
    """
    conn = psycopg2.connect(dsn())
    try:
        if read_only:
            conn.set_session(readonly=True)
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def fetch_all(conn, query: str, params: tuple = ()) -> list[dict]:
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(query, params)
        return [dict(r) for r in cur.fetchall()]


def fetch_one(conn, query: str, params: tuple = ()) -> dict | None:
    rows = fetch_all(conn, query, params)
    return rows[0] if rows else None


def execute(conn, query: str, params: tuple = ()) -> None:
    with conn.cursor() as cur:
        cur.execute(query, params)


def executemany(conn, query: str, seq_of_params: list[tuple]) -> None:
    if not seq_of_params:
        return
    with conn.cursor() as cur:
        cur.executemany(query, seq_of_params)
