# 06 — Fast-path tools

Single-lookup FunctionTools the master calls directly. **Their reason for existing is
latency and cost**: one model call plus one query, ~2–4 seconds, for the questions
owners ask most.

Implementation: `app/tools/` (already built).

---

## 1. When a question belongs here

A question is fast-path if **all four** hold:

1. One entity, one period, no derivation
2. No hypothetical ("what if…")
3. No comparison across periods
4. The answer is a small table or a handful of figures

Anything else goes to the analyst. The test is not "is it simple" — it is "does
answering it require a plan".

| Fast path | Analyst |
|---|---|
| "Today's revenue?" | "How does this month compare to last?" |
| "What's our facial price?" | "Which services lost money after discounts?" |
| "What did Rahul do today?" | "What would Rahul earn on a ₹2,000 base?" |
| "Birthdays this month?" | "Which birthday customers also lapsed?" |

---

## 2. Current inventory

| Tool | File | Purpose |
|---|---|---|
| `get_financial_summary` | `financial.py:10` | revenue, bills, average bill, payment mix |
| `get_service_analytics` | `services.py:38` | top services by volume and revenue |
| `get_staff_service_breakdown` | `services.py:105` | what each stylist did |
| `get_stylist_metrics` | `stylist.py:10` | per-stylist revenue and commission |
| `calculate_commissions` | `commission.py:10` | monthly payout per stylist |
| `get_customer_insights` | `customers.py:31` | lapsed · birthdays · callbacks · new |
| `get_catalog_pricing` | `catalog.py:24` | the menu with prices, durations, margins |
| `generate_or_edit_image` | `imagegen.py:125` | posters and photo edits |
| `remember_preference` · `recall_preferences` · `forget_preference` | `memory.py` | T3 user memory |

---

## 3. The envelope

Every tool returns this shape. No exceptions.

```python
{
  "ok": True,
  "summary": "Today: ₹12,400 across 18 bills. Average ₹689.",   # model sees this
  "ui_card": {"kind": "financial_summary", "period": "today", "rows": [...]},
  "state": {},                                                   # optional → T2
}
```

Failure:

```python
{"ok": False, "error": {"code": "NO_DATA", "message": "No completed bills for today."}}
```

Rules, each mapping to an invariant:

- `summary` ≤ ~200 chars, may name 2–3 salient figures (I6)
- **All numbers computed server-side** — the model never adds, averages, or rounds (I1)
- `ui_card.kind` from the closed enum in [09](09-data-contracts.md)
- >20 rows without a `ui_card` is an architecture violation
- Never raise; return a typed error (I7)

---

## 4. The docstring is the API

The model chooses tools from docstrings. A vague docstring is a routing bug that no
amount of prompt tuning fixes.

`get_customer_insights` (`customers.py:36-53`) is the standard to match:

```
"""Customer retention & engagement insights for the signed-in user's salon.

This is an Owner/Manager capability (customer records are not visible to staff).
Pick ONE focus per call:

- "lapsed":    customers who have not visited in `lapsed_days` days …
- "birthdays": customers with a birthday in the current month …

Args:
    focus: One of "lapsed", "birthdays", "callbacks", "new".
    lapsed_days: For focus="lapsed", the inactivity threshold in days
        (e.g. 30, 60, 90). Ignored for other focuses; pass 60 if unsure.
"""
```

Four things it gets right, and all four are required:

1. States the **permission level** up front
2. Enumerates the **exact** valid values
3. Says what to pass when a parameter **doesn't apply** — the model must never guess
4. Names what the tool is **not** for, where confusable

Every parameter needs a stated default for the irrelevant case. `lapsed_days` matters
only for one focus; without "pass 60 if unsure" the model invents a value and the tool's
behaviour becomes non-deterministic across identical questions.

---

## 5. Permission checks go first

**Check role before querying.** RLS returning zero rows is not a permission signal — it
is indistinguishable from an empty result.

```python
role = role_from_state(tool_context.state)
if role not in ("OWNER", "MANAGER"):
    return err("NOT_PERMITTED", "Customer lists are available to owners and managers.")
```

`customers.py:1-15` documents the current ambiguity honestly; the fix is this check. It
turns one confusing message into two clear ones (F2 vs F3 in
[04](04-failure-and-observability.md#1-failure-taxonomy)).

`imagegen.py` already sets the precedent for role gating in a tool body. Follow it.
**Never gate in prompt text** — the model decides whether to call the tool, so a prompt
gate is advisory.

---

## 6. Known defect to fix

`customers.py:71-80` (`_lapsed`) filters on `customers.last_visit_date`.

That column is a **cache**, written only by `upsert_walkin_customer` (migration 018)
when `p_stamp_visit = TRUE`. If an appointment-sourced invoice doesn't stamp it, those
customers are silently missing from or misplaced in the lapsed list — and the tool looks
like it worked.

**Fix:** derive recency from `invoices` where `status = 'COMPLETED'`, owned by one
module (`data/recency.py`) per [00](00-principles.md#r2--one-concept-one-home). The
opportunity finder needs the same derivation, and two implementations will diverge.

Confirm 018's actual stamping behaviour before relying on either path.

---

## 7. Migration posture

These tools use `supabase-py` over PostgREST. That is fine — RLS is enforced either way,
so this is two transports with one identity model.

- **Do not rewrite working tools** for consistency. Churn with regression risk and no
  user-visible gain.
- **New tools use the gateway** ([02](02-identity-and-data-access.md#7-two-transports-one-identity-model)).
- **Migrate a tool when you're changing it anyway**, and when it needs a join,
  aggregation, or window function PostgREST can't express without a view per question.

---

## 8. Testable properties

1. Every registered tool returns the envelope for both success and failure — a
   parameterised test over the registry, so a new tool cannot skip it.
2. Every tool with a permission requirement returns `NOT_PERMITTED` for an
   under-privileged role, and that is asserted **separately** from the empty-data case.
3. No tool raises. Inject a DB error; assert a typed envelope comes back.
4. Every docstring names its permission level and enumerates its valid values (lintable).
5. Cross-tenant: org A's context never returns org B's rows.
