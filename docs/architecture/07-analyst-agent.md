# 07 — Analyst agent

Answers questions that require a **plan**: comparisons, hypotheticals, multi-step
arithmetic, and derivations nobody wrote a tool for.

Implementation: `app/agents/analyst/`.

---

## 1. The question this component exists for

> *"What will person X's salary be if his base is ₹2,000, he gets ₹20 per haircut, and
> 50% on facials, based on everything he did from the 2nd to the 15th?"*

No pre-built tool answers that. It needs: resolve which catalog items count as
"facial", fetch that stylist's line items in the window, apply three different rules,
sum, and — critically — **state its assumptions**, because "facial" is ambiguous and
rate-card vs discounted price changes the answer.

Also in scope: *"how does this month compare to last?"*, *"which services lost money
after discounts?"*, *"what's my busiest day?"*

---

## 2. Loop shape

```
plan_calculation   →  interpret the question; declare entities, period, rules, assumptions
       ↓
query_data         →  typed semantic layer. NOT SQL from the model.
       ↓
compute            →  deterministic Python. Named, audited operations.
       ↓
narrate            →  answer + derivation + assumptions + exclusions
       ↓
narration linter   →  reject any digit not present in the computed payload
```

`plan_calculation` returns a **structured plan**, not prose:

```json
{
  "entities":   {"staff_name": "Rahul"},
  "period":     {"from": "2026-08-02", "to": "2026-08-15"},
  "service_groups": [
    {"label": "haircut", "match": ["Haircut", "Kids Haircut", "Beard Trim"]},
    {"label": "facial",  "match": ["Clean-up", "Fruit Facial", "Gold Facial"]}
  ],
  "rules": [
    {"kind": "flat_base",        "amount": 2000},
    {"kind": "per_item",         "group": "haircut", "amount": 20},
    {"kind": "percent_of_value", "group": "facial",  "percent": 50}
  ],
  "assumptions": ["rate_card_prices", "completed_invoices_only"],
  "confirm_in_answer": ["service_group_membership", "price_basis"]
}
```

Why structured: it is **auditable and testable**. You can assert the plan for a fixture
question without running the LLM, and `compute` can reject a rule kind it doesn't
implement rather than improvising.

---

## 3. `query_data` — the typed semantic layer

This is the answer to "give the AI database access" that keeps the flexibility and drops
the risk.

```python
query_data(
    entity:   Literal["invoices","line_items","customers","appointments","catalog_items"],
    metrics:  list[Literal["count","revenue","avg_ticket","distinct_customers","quantity"]],
    group_by: list[Literal["service","staff","day","week","month","category","payment_method"]] = [],
    filters:  dict = {},        # validated against a per-entity allowlist
    period:   {"from": date, "to": date} | {"named": "today"|"this_month"|...},
    limit:    int = 500,
) -> QueryResult
```

Compiles to parameterised SQL server-side. The model chooses **dimensions**, never
syntax.

### Why not raw SQL

Four reasons, in severity order:

**a) RLS protects against the wrong query, not the wrong answer.** A generated query can
be semantically wrong and return a confident wrong number with no error. The concrete
case: `invoice_status` is `('COMPLETED','CANCELLED','REFUNDED','DRAFT')`. Omit
`= 'COMPLETED'` and drafts and cancellations become revenue. No exception is raised. The
number just appears, and it's wrong, in front of someone making a pricing decision.

The existing tools encode roughly fifteen such invariants: the COMPLETED filter,
`catalog_items.branch_id IS NULL` meaning org-wide, phone stored two ways, IST vs UTC,
`last_visit_date` being a cache, `appointments.services` not always an array, legacy
`duration_mins`. Each is a landmine, and generated SQL steps on them silently. The
semantic layer encodes each **once**, in a tested place.

**b) "Read-only" cannot be enforced by inspecting a SQL string.** Blocklists lose to
CTEs with `DELETE … RETURNING`, `SELECT … FOR UPDATE`, `COPY`, `pg_sleep` as a DoS, and
calls to our own `VOLATILE` functions — `upsert_walkin_customer` is reachable via RPC.
Real enforcement is a role with no write grants plus `SET TRANSACTION READ ONLY` plus a
statement timeout, which is a different design from "let the model write SQL".

**c) Cost.** Forty tables of schema in context every turn, with a prefix that changes
per question — it destroys the caching discipline in [05](05-master-agent.md).

**d) It breaks invariant I1 structurally.** SQL *is* arithmetic. A model writing
`SUM(...)` is a model producing a number.

What's given up: genuinely exotic one-off questions, maybe 5%. What's gained:
reproducible answers, one place to fix a bug, a cacheable prompt, and no path from model
output to arbitrary SQL. Every BI tool makes this trade for the same reasons.

### Rules

- `filters` keys validated against a **per-entity allowlist**; unknown key → typed
  error, never silently ignored (silently ignoring a filter produces a wrong answer that
  looks right).
- `period` resolved through `org_timezone`, never naked `CURRENT_DATE`.
- The COMPLETED filter is applied by the compiler for revenue metrics — not something
  the caller can forget.
- Hard `limit`; results exceeding it return `TRUNCATED` with the real count, so the
  model can't silently answer from a partial set.
- Every compiled query is logged with its parameters (F6 debugging).

---

## 4. `compute` — deterministic arithmetic

A closed set of named operations. Money never passes through the model.

| Operation | Purpose |
|---|---|
| `sum` / `count` / `avg` | aggregate a column |
| `per_item_rate(rows, group, amount)` | ₹20 × 14 haircuts |
| `percent_of_value(rows, group, pct)` | 50% of ₹6,400 facials |
| `flat(amount)` | base salary |
| `delta(a, b)` | absolute and percentage change |
| `ratio(a, b)` | with `NULLIF` guard |

Every call returns `{value, inputs, formula}` so the derivation is a **data structure**,
not a sentence the model composed. That's what makes §5 possible.

Money is `Decimal`, never float. Rounding happens once, at presentation.

---

## 5. Showing the derivation instead of asking

The best product instinct in this design: **a clarifying question costs a round trip and
the owner often doesn't know what they don't know.** So state the interpretation and let
them correct it.

> Counting these 6 items as **facial**: Clean-up, Fruit Facial, Gold Facial, De-Tan,
> Hydra Glow, Anti-Ageing. **Not** included: Face Threading, Bleach.
> Using **rate-card** prices — 4 of these 23 bills had a counter discount, which I've
> ignored.
>
> Base ₹2,000 + (14 haircuts × ₹20 = ₹280) + (50% × ₹6,400 facials = ₹3,200) = **₹5,480**
>
> *This is an estimate for planning, not a payroll document.*

That is an answer **and** a question in one turn.

Rules:

1. **Always** list service-group membership when a group was inferred — including what
   was excluded, which is where disagreement usually lives.
2. **Always** state the price basis (rate card vs actual billed) and how many bills that
   affected.
3. **Always** state the period actually used.
4. Ask a blocking question only when no reasonable default exists (e.g. a named stylist
   matches two people).

### The narration linter

Model prose is scanned for digits. Any number not present in the computed payload →
**reject and fall back** to the deterministic rendering. This is the backstop for
invariant I1, and it must be a real test with a fixture, not an aspiration.

---

## 6. Salary and commission: highest-stakes output in the system

If the AI says a stylist is owed ₹8,400, the owner pays it, and it's wrong — that is real
financial harm and a trust event you don't recover from.

Non-negotiable:

- Arithmetic in `compute`, never in the model
- Derivation always shown
- Explicit "estimate for planning, not a payroll document"
- Only `status = 'COMPLETED'` line items
- Price basis stated
- Every input row traceable — an owner asking "which 14 haircuts?" gets the list

`get_staff_salary`/`get_my_salary` (`tools/team_salary.py`, `tools/salary.py`) are the
fast-path tools for both the **recorded** model and the **what-if** — one tool, one call,
either the saved rule (`rules_override=[]`) or a hypothetical (`rules_override=[...]`),
always with the derivation shown. `calculate_commissions` (`commission.py:10`) predates
these; it is off the chat router (`tools/__init__.py`) and kept importable only for the
voice bridge (`live.py`) — a flat single-rate subset of what `rules_override` already
covers. The analyst's own `compute_rules_tool`/`render_derivation_card` path exists
for a question that genuinely needs a PLAN (a comparison, a service-group judgement
call) rather than a single lookup — not for "what is Rahul's salary", which the fast
path already answers correctly and more cheaply.

The "every input row traceable" guarantee above depends on `matched_row_indices`
tracing back to the ORIGINAL row list, not a filtered/reordered intermediate one — a
real bug in `commission_calc.py` broke this for any partial match (some rows matching
a rule, some not) until it was fixed; see `services/compute/commission_calc.py`'s
`_original_index` and `tools/salary.py::_tag_rows`'s `_row_index` field.

---

## 7. Cost and latency

3–4 model calls, 6–12 seconds. Real, and the reason the fast path exists.

Controls: cap `query_data` at 3 calls per question; cap the loop at 2 planning rounds;
stream progress ("Working out which services count as facial…"); prefer a fast-path tool
when one covers the question, and say so in the master's routing rules.

---

## 8. Failure modes

| Failure | Response |
|---|---|
| Plan references an unknown entity | Typed error; master relays. No improvisation. |
| Service group matches nothing | "I couldn't find services matching 'facial' in your menu" + the actual menu |
| Ambiguous staff name | **Blocking question** — genuinely unresolvable |
| Query times out | F6; suggest a narrower period |
| `compute` gets an unimplemented rule kind | Typed error naming supported kinds |
| Narration linter rejects | Deterministic rendering, logged as a defect signal |
| Result truncated | Say so explicitly; never answer from a partial set silently |

---

## 9. Testable properties

1. **Plan fixtures** — ~20 questions → expected structured plan. Run on prompt change.
2. **Compiler safety** — no filter combination produces unparameterised SQL; a fuzz test
   over the allowlist.
3. **COMPLETED enforcement** — every revenue metric includes the filter. Assert on
   generated SQL text.
4. **Linter** — a payload of `{total: 5480}` with narration claiming `₹5,490` is rejected.
5. **Decimal discipline** — no float anywhere in `compute`. Lintable.
6. **Timezone** — a period resolved for an IST branch at 23:30 UTC yields the correct
   IST day.
7. **Golden derivations** — the salary example produces a byte-stable derivation
   structure, so a refactor that changes the arithmetic is caught.
