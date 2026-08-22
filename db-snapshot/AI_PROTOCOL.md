# AI_PROTOCOL — how to work on this database without breaking it

This file is the working agreement for any AI (or person) reasoning about or changing
Hivance's Postgres. It is not style guidance. It exists because this schema has
properties that make ordinary confident reasoning produce wrong answers, and because the
cost of a wrong answer is a live salon that cannot bill.

Read this before touching SQL. Everything it asks for is cheap; every rule below is here
because the failure it prevents has already happened at least once in this repo.

---

## A. Prime directive

**The snapshot is the only admissible evidence about database state.**

The 58 SQL files under `salon-erp-base/docs/migrations/` are *history* — a record of what
was attempted, in the order it was attempted. They are not state. A migration file can be
unapplied, half-applied, or entirely superseded by a later file, and nothing in the file
says which.

This is not hypothetical. As of the current snapshot, `09-drift.md` reports one migration
whose objects do not exist at all, and five that are only partly reflected. Migration
027's own header makes the same point about the previous attempt at a schema document:
its silence "proves nothing either way."

So:

- **Never** state what a policy or function does from memory.
- **Never** state what a policy or function does from a migration file.
- Quote it from `02-policies.md` or `03b-function-bodies.sql`, then reason about the quote.

If something is not in the snapshot, it does not exist. If you need to know something the
snapshot does not cover, run a read-only query and say that you did.

---

## B. Freshness gate

```bash
python scripts/snapshot_db.py --check      # exit 0 = current, exit 1 = drifted
```

Run this before any database work. It compares live counts and per-file hashes against
the committed `manifest.json`, and also detects hand-edits to the generated files.

On drift, regenerate (`python scripts/snapshot_db.py`) — do not work around it. When you
assert something about the database, cite `manifest.json.generated_at` so the reader knows
how old the evidence is.

---

## C. What an AI is reliable at here — use freely

- **Verbatim quoting and cross-referencing.** Pulling the exact text of a policy, then
  finding every other object that names the same table or function.
- **Exhaustive enumeration from a supplied list.** Given `07-role-matrix.md`, producing the
  complete set of sites a change must touch. This is where the leverage is: a human skims
  and misses two of seventeen.
- **Spotting the odd one out.** "Eight sibling policies gate on `OWNER, MANAGER`; this
  ninth one has no role predicate at all" is exactly the shape of the `catalog_items` hole
  that migration 037 closed.
- **Classifying the *shape* of a test** — allow-list vs guard vs else-branch — once the
  snippet is in front of it.

## D. What an AI is NOT reliable at here — verify, never assert

| Do not trust | Use instead |
|---|---|
| Whether a migration was applied | `09-drift.md`, and note the confidence label |
| Any count ("there are N functions") | `manifest.json.counts` |
| Whether a function is unused | `10-reuse.md` — and read the caveat below |
| RLS cascade semantics inside a policy subquery | test as a real signed-in session |
| Whether `SECURITY DEFINER` bypasses a given gate | `03-functions.md` for `prosecdef`, then the specific policy |
| Line numbers, after any edit | object names (see §I) |
| "This is additive" about an enum | `07-role-matrix.md` |

Two of these deserve spelling out.

**"No known caller" is not "dead."** `10-reuse.md`'s list is built from static scanning:
other function bodies, policies, triggers, views, and quoted identifiers in app source. An
RPC name assembled at runtime is invisible to all of that. Treat the list as a review
queue, never as a delete list.

**Counting is where models quietly fail.** This database contains 373 functions in
`public` + `ai`, of which **223 belong to extensions** (`btree_gist` 188, `pg_trgm` 31,
`unaccent` 4) because that is where Supabase installs them. Only **150 are
hand-written.** Any statement of the form "this project has 361 functions" is false and
has already misled one planning conversation. The snapshot separates the two everywhere;
keep them separate.

---

## E. Reuse-first gate

This schema has 150 hand-written functions for 68 tables. The way that number grew is
one new function per new requirement. Before proposing a new function, trigger, or policy,
state three things explicitly:

1. **The capability searched for** — in plain words, e.g. "resolve which branch a user's
   pay belongs to".
2. **What the search returned** — from `03-functions.md` (the index and its comments) and
   `10-reuse.md` (name clusters, identical bodies).
3. **Why the closest existing object cannot be extended.**

If it can be extended, extend it. `CREATE OR REPLACE` with an **unchanged signature
preserves grants**, which is exactly how migration 034 wrapped `compute_payroll` without
re-granting anything — it renamed the original to `compute_payroll_core` via
`ALTER FUNCTION ... RENAME TO` (which moves it intact, grants and all) and layered the new
behaviour on top.

Worked example, so the standard is concrete: asked to "find the branch for a user", the
correct answer is **not** a new helper. `03-functions.md` lists `payroll_branch_for(uuid,
uuid)`, whose comment explains it already solves the org-scoping and determinism problems
a naive version gets wrong. Extend or call it.

---

## F. Blast-radius gate

Before changing object X, read its entry in `08-impact.md` and enumerate every dependent.
The change is not finished until each dependent has been checked.

`08-impact.md` gives, per function: what it calls, what calls it, which policies use it,
which triggers use it, which views use it, which tables it touches, and which application
source files reference it by name. Per table: its policies, triggers, the functions that
touch it, its foreign keys in both directions, and its app-source references.

Two specific traps:

- **Function→function edges are not in `pg_depend`.** Postgres does not record calls made
  from inside a plpgsql body. `08-impact.md` derives them by scanning bodies. This is why
  the catalog cannot tell you that `compute_payroll` depends on `attendance_summary`.
- **Signature changes are not `CREATE OR REPLACE`.** You cannot change a function's
  arguments with `OR REPLACE`. Changing them means `DROP` + `CREATE`, which **drops every
  grant** and leaves the function unreachable through PostgREST until re-granted. If you
  must change a signature, the migration has to re-issue the `GRANT` statements — check
  `06-grants.md` for what they were.

---

## G. Change classes, and what each one breaks

| Change | What it can break | Verify |
|---|---|---|
| Add a function | Nothing, but it is unreachable without a grant | `06-grants.md` after; PostgREST needs `EXECUTE` to `authenticated` |
| Replace a body, same signature | Every caller in `08-impact.md` | Each listed caller and policy |
| **Widen a policy** | Screens that took their meaning from the old narrowness | See below |
| **Narrow a policy** | Any live write path that relied on the old width | Audit every caller first |
| **Add an enum value** | Positive enumerations escalate or refuse | `07-role-matrix.md`, every row |
| Add a column | Nothing — unless it is an entitlement | Does it need a write-guard trigger, as `plan_code` has? |
| Add a trigger | Every `INSERT`/`UPDATE` on that table, including from `SECURITY DEFINER` functions that bypass RLS | Exercise the busiest write path |
| `DROP` + `CREATE` a function | Grants, and the PostgREST schema cache | Re-`GRANT`; reload the schema cache |

**Widening a policy is the most dangerous entry in this table**, and migration 036's header
is the case study. Three screens read `invoices` with no predicate of their own and take
their entire meaning from `Invoices_Select`. Widen that policy to fix one screen and
Dashboard's "My Revenue" silently starts counting the full value of every bill a stylist
merely touched — wrong money, no error, no way to notice. The correct move there was an
*additive*, explicitly-shaped `SECURITY DEFINER` read (`get_my_bill_feed`) that left every
existing policy byte-for-byte alone.

**Adding an enum value is not additive.** `07-role-matrix.md` classifies every role test by
shape, because the same rule spelled two ways fails in opposite directions:

- `IF v_role = 'OWNER' THEN ... ELSE <restrict>` — a new role falls to the restrictive
  branch. Fails closed. Safe.
- `IF v_role IN ('MANAGER','STAFF','APPRENTICE') THEN <enforce check>` — a new role is not
  enumerated, so **the check does not run.** Fails open. This is an escalation produced by
  adding an enum value and touching nothing else.

The snapshot currently classifies seven functions as `GUARD_POSITIVE` (the unsafe shape)
and five as `DENY_WHITELIST` (enumerate all four roles and refuse anything else, so a new
role breaks the feature outright). Read the snippets; the labels are heuristics and the
snippets are the evidence.

---

## H. Verification rule

**The Supabase SQL editor runs as superuser and bypasses RLS entirely.** It can prove the
*shape* of the schema. It can never prove that a session is restricted. A query that
returns rows there tells you nothing about what a stylist can see.

Role- and policy-dependent behaviour must be exercised as a **real signed-in session**,
through the app or a Supabase client holding an actual user JWT. Every well-written
migration in this repo ends with post-run checks phrased that way; follow it.

Corollary, easy to forget: `SECURITY DEFINER` functions bypass RLS *and* bypass the
`Plan_Gate_Billing_Only` restrictive policies. Migration 027's header records this as a
known, accepted bypass for `upsert_walkin_customer`. Do not "fix" a gate by routing
through a definer function.

---

## I. Citation format

Cite objects, never line numbers:

> `db-snapshot/02-policies.md → public.invoices → Invoices_Select`

Line numbers in generated files move on every regeneration, and line numbers in source
files move on every edit. An object name stays correct and is greppable.

---

## J. Migration conventions

Migrations 027, 034 and 037 are the models. Match them:

- **Idempotent**, runnable as one whole-file execution, safe to re-run.
- **A header that explains *why***, what was considered and rejected, and what the file is
  *not*. This corpus's headers are the reason a stranger can reconstruct intent; keep that.
- **State the risk before the SQL.** 037's "BEFORE YOU RUN THIS — THE ONE RISK" section is
  the pattern: name the thing most likely to break and say how you checked it.
- **A verification `DO` block** at the end that raises if the migration did not take.
- **Post-run sanity checks written as real sessions**, per §H, in comments.
- **Never renumber or edit an applied migration.** Add a new file.

Then: apply, re-run `python scripts/snapshot_db.py`, and commit the migration together
with the resulting snapshot diff. The diff is the proof of what actually changed.

---

## K. Standing facts worth not re-deriving

Stable properties of this system that shape almost every decision:

- **A phone number is an identity.** Firebase OTP → `services/auth-bridge` mints a Supabase
  ES256 JWT. There is no other credential path, and `users.phone_number` is unique.
- **Access tokens live 48 hours.** Any policy reading a claim from `app_metadata` therefore
  honours a revoked grant for up to two days, with no error. This is why migration 037
  introduced `is_current_org_owner()`, which reads `memberships` instead of the `role`
  claim. `11-security.md` counts both kinds. Prefer table reads for anything revocable.
- **RLS is enabled on every table** in `public` and `ai`. A restrictive policy added to a
  table with RLS *off* would not be enforced at all — 027 refuses rather than skips for
  exactly this reason.
- **The AI orchestrator runs as the user.** Tools execute via PostgREST on the end user's
  JWT and inherit that user's RLS exactly. Widening a policy widens what the copilot will
  narrate. Treat a data-visibility change and an AI-access change as one decision.
- **`plan_code` is an entitlement, not a setting.** It is writable on `INSERT` (so signup
  can set it) and blocked on `UPDATE` by `guard_branch_plan_code`. Any *new* paid flag needs
  its own guard — that trigger only checks `plan_code`.
