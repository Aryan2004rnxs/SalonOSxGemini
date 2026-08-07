"""app/db/ — the only package that owns a Postgres connection.

See docs/architecture/02-identity-and-data-access.md. Nothing outside this
package opens a connection, switches a role, or injects claims.
"""
from __future__ import annotations
