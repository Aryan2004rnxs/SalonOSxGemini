# Hivance — repository root

Hivance is an AI-native salon ERP for Indian salons. Four deployables:

| Path | What | Ships to |
|---|---|---|
| `salon-erp-base/` | React 19 + Vite PWA (the ERP) | Firebase Hosting, from `dist/` |
| `booking-portal/` | Next.js customer booking portal | Vercel |
| `gemini-orchestrator/` | Python AI orchestrator (ADK + Vertex) | Cloud Run, from `app/` |
| `services/` | `auth-bridge` (Cloud Function), `whatsapp-bridge` (Render) | GCP / Render |

`salon-erp-base/CLAUDE.md` holds the frontend's intent and constraints and is
directory-scoped — it does not load for work at this level.

---

## Before touching the database — read `db-snapshot/AI_PROTOCOL.md`

Postgres is the authority for this system, and it has properties that make ordinary
confident reasoning produce wrong answers. `db-snapshot/` is a generated, committed
description of the live database; `AI_PROTOCOL.md` is the working agreement for changing
it. Two rules matter even if nothing else is read:

**1. The snapshot is the only admissible evidence about database state.** The 58 files
under `salon-erp-base/docs/migrations/` are history, not state — some are unapplied, some
half-applied, some superseded. Never describe a policy or function from memory or from a
migration file. Quote it from `db-snapshot/02-policies.md` or
`db-snapshot/03b-function-bodies.sql`, then reason about the quote.

**2. Search before adding.** There are already 150 hand-written functions for 68 tables.
Check `db-snapshot/03-functions.md` and `db-snapshot/10-reuse.md` for something that
already does the job before writing a new function, trigger, or policy. `CREATE OR REPLACE`
with an unchanged signature preserves grants.

Regenerate and gate on freshness:

```bash
python scripts/snapshot_db.py            # regenerate (read-only against production)
python scripts/snapshot_db.py --check    # exit 1 if the committed snapshot is stale
```

Run `--check` before writing a migration. Commit the migration together with the resulting
snapshot diff — that diff is the proof of what changed.

`db-snapshot/00-INDEX.md` routes questions to the right file.
