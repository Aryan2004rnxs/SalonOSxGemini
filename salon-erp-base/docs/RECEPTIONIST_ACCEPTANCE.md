# Receptionist seat — go-live checks

Everything to do, in order, to prove the front-desk seat works and is contained, before you put
it on a real counter in a real salon.

The database side is applied and verified (migrations 041–046). The code is on `main`. What has
**never** been done is exercising any of it as a real signed-in session — no `RECEPTIONIST`
membership has ever existed. That is what this document is for.

Budget about 45 minutes. Work in order: Part 0 first, because if it fails, nothing after it
matters.

---

## Why you can't skip Part 0

Migration 046 narrowed a grant that **every screen in the app touches**. It replaced the
table-wide `SELECT` on `memberships` with an explicit list of eight columns, to stop a shared
counter reading `base_salary` for the whole branch roster.

I checked every `memberships` read in every deployable before doing it, and verified the eight
columns afterwards by running the real queries as the `authenticated` role. But a grant change is
the one kind of change that breaks things I cannot see from here — a screen I did not know
existed, a query built at runtime. Part 0 is fifteen minutes that rules that out.

**If Part 0 fails, stop and send me the error.** The fix is one line (add the missing column to
migration 046's `GRANT` list), but it needs doing before anything else.

---

## Before you start

**A phone number for the counter — not a person's.** This is the one decision worth slowing down
for. In this system a phone number *is* an identity: Firebase OTP → `auth-bridge` → the JWT that
every policy in the database trusts. Putting the owner's number on the counter does not mean "a
bit too much access", it means **the counter is the owner** — org-wide bills, payroll, the price
list. A cheap second SIM, or any number that can receive one OTP while you set the device up, is
the correct answer. It never needs to receive anything again.

**Two browsers, or two devices.** You cannot be the owner and the desk at the same time in the
same browser profile: the session lives in `localStorage` under a single key (`hivance-auth`), so
signing in as the desk signs the owner out. Use your phone as the desk and your laptop as the
owner, or a normal window and a private window.

**Pick one shop.** A desk seat is pinned to exactly one branch and the database refuses an invite
naming more than one. If you have several shops, each counter needs its own seat and its own
number.

**Some bills from yesterday, at that shop.** Part 4 checks that the desk cannot see history, and
with an empty yesterday there is nothing to fail on. If yesterday is empty, note it and treat
those checks as unproven rather than passed.

**Have `salon-erp-base/.env` to hand** for Appendix A.

---

## Part 0 — nothing else broke

Do all of this as **OWNER**, on the branch you use most.

| # | Do this | Expect | ✓ |
|---|---|---|---|
| 0.1 | Open the **Staff** tab | The team list renders: every name, role badge, active/inactive state | ☐ |
| 0.2 | Tap a team member | The profile panel opens; revenue, customers, services all populate | ☐ |
| 0.3 | Open **Finance** | The bill feed loads as it always did | ☐ |
| 0.4 | Open one bill's detail | Line items **and** payment rows both appear | ☐ |
| 0.5 | Ring up a walk-in, end to end | Completes; appears in Finance | ☐ |
| 0.6 | On a DRAFT bill: change a line, change a payment, delete a line | All three succeed | ☐ |
| 0.7 | Switch branch, then switch salon | Both work; the header follows | ☐ |
| 0.8 | Open **Settings → Salary rules** (or payroll) | The list of people is the same as before | ☐ |

Then as **STAFF** (any stylist), on a second device:

| # | Do this | Expect | ✓ |
|---|---|---|---|
| 0.9 | Sign in, open the app | Lands normally; their own bills visible | ☐ |
| 0.10 | Search a customer by name and by phone | Results appear, phone number **masked** to last 4 | ☐ |
| 0.11 | Ring up a walk-in | Completes | ☐ |
| 0.12 | Open "My pay" | Loads as before | ☐ |

**0.1 and 0.2 are the column grant.** If the team list is empty or errors, that is migration 046
and nothing else. **0.4 and 0.6** are the four new restrictive policies on the invoice children —
they are written to be provable no-ops for every role except a drawer-scoped desk, and this is
where you'd see it if that reasoning were wrong.

---

## Part 1 — create the seat

As **OWNER**, on your laptop.

**1.1 — Refuse more than one shop.** Staff → **Add** → set role to **Front desk (shared
counter)** → tick **two** branches.

> The second tick should *replace* the first rather than adding to it — a counter is one shop, so
> the checkbox behaves that way instead of letting you make a mistake and then telling you off.
> If you somehow submit two, expect: *"A front desk belongs to one shop…"*

☐ Only one branch can ever be selected.

**1.2 — Read the two settings.** With the role still on Front desk, you should see:

- **Money this counter can see** — default *Cash to hand over, today only*
- **Customer records** — default *Find one customer, phone number hidden*

☐ Both dropdowns appear, with those defaults.

**1.3 — Create it.** Name it something honest like `Front Desk — <shop name>`. Enter the
**counter's** phone number. Leave both settings on their defaults — you'll change them in Part 5.
Generate the code.

☐ A code appears. **It is valid for one hour**; if you get interrupted, generate a new one.

**1.4 — Confirm nothing has changed yet.** In the Supabase SQL editor:

```sql
select role, is_active, finance_scope, customer_scope
  from public.memberships where role = 'RECEPTIONIST';
```

☐ **Zero rows.** The invite exists; the seat does not. Nobody holds the role until the code is
redeemed.

---

## Part 2 — first sign-in on the counter

On the **counter device** (or a private window).

**2.1** Sign in with the counter's phone number, receive the OTP, set a name.

**2.2** When asked whether to create a salon or join one, choose **join**, and enter the code.

☐ It accepts and says you're in.

**2.3 — Wait for the branch to resolve.** Redemption stamps the org and the role but *not* the
branch. The app then walks the org's branches, asking the server to place you at each one, and
lands on the only one it is allowed to stand at. On a multi-shop salon this takes a moment and a
few refusals along the way — that is correct behaviour, not an error.

☐ The header shows the right shop name.

**2.4 — Confirm what it became.** SQL editor:

```sql
select m.role, m.is_active, m.finance_scope, m.customer_scope,
       (select count(*) from public.staff_branch_assignments s where s.user_id = m.user_id) as shops
  from public.memberships m where m.role = 'RECEPTIONIST';
```

☐ One row · `RECEPTIONIST` · active · scopes `NULL`/`NULL` (meaning *use the role default*) ·
**`shops` = 1**.

> `NULL` is correct and is not a missing value. It means "whatever the role defaults to", which
> the server and the screen both resolve to DRAWER and SEARCH. Part 5 makes them explicit.

**2.5 — The shell.** The desk gets the counter layout, not the owner dashboard. Along the bottom:

- **Today** — the shift figure and the bills it raised
- **Customers** — *only on a Full-plan shop, and only while customer access is not "None"*
- a big **bill** button, dead centre
- **Services**, **Settings**

☐ Counter shell, with **Today** as the landing screen. ☐ No revenue headline, no campaigns.
☐ **No "Ask AI"** anywhere.

> If you're setting this up on a Counter-plan shop, there is no **Customers** tab at all — that
> plan has no customer records. Not a fault.

---

## Part 3 — can it do the job?

Still on the counter device. This part is about the seat being *usable* — every failure here is a
seat that cannot trade.

| # | Do this | Expect | ✓ |
|---|---|---|---|
| 3.1 | Start a bill and open the stylist picker | **The branch's stylists are listed** | ☐ |
| 3.2 | Look for the front desk in that picker | It is **not** there — a till performs no services | ☐ |
| 3.3 | Bill a walk-in: 2+ lines, different stylists, split payment (cash + UPI) | Completes; totals add up | ☐ |
| 3.4 | Reprint that receipt | Works | ☐ |
| 3.5 | Search a customer by name, then by phone | Found; phone shows **last 4 digits only** | ☐ |
| 3.6 | Attach that customer to a bill and complete it | Works | ☐ |
| 3.7 | Open the **Today** tab | Shows **cash to hand over** and a bill count for today | ☐ |
| 3.8 | Compare 3.7 against the cash actually taken | They match | ☐ |

**3.1 is the one to watch.** It is the check that fails as an *empty dropdown* rather than an
error message, and with no stylist a bill cannot be raised at all. It depends on the branch's
stylists having a branch assignment row. If it's empty, go to Appendix B.

---

## Part 4 — is it contained?

The interesting half. Some of these can only be proven from a real desk session — see
Appendix A for how, and do that once, now, before the rest of Part 4.

### 4a — In the app

| # | Do this | Expect | ✓ |
|---|---|---|---|
| 4.1 | Look for any total for yesterday, the week, or the month | Nothing. No date-range picker at all | ☐ |
| 4.2 | Look for revenue, or a card/UPI day total | Nothing. Cash-to-hand-over only | ☐ |
| 4.3 | Look for "My pay" / salary | Absent — a desk draws no salary | ☐ |
| 4.4 | Look for Campaigns, WhatsApp, Payroll | Absent | ☐ |
| 4.5 | Open **Customers** and try to browse without searching | **Empty list.** Search finds a person; browsing shows nobody | ☐ |
| 4.6 | Type `/ai` into the address bar | Sent back to the home screen | ☐ |
| 4.7 | Type `/staff/<any-id>/access` into the address bar | Sent back to the home screen | ☐ |

### 4b — As the real desk session (Appendix A)

| # | Run | Expect | ✓ |
|---|---|---|---|
| 4.8 | `memberships?select=base_salary` | **Refused** — permission denied for that column | ☐ |
| 4.9 | `memberships?select=user_id,role,is_active` | The branch roster, fine | ☐ |
| 4.10 | `invoices?select=id,created_at&order=created_at.asc` | **Today only.** Nothing from yesterday | ☐ |
| 4.11 | `invoice_line_items?select=id` | Today's lines only | ☐ |
| 4.12 | `invoice_payments?select=id` | Today's payments only | ☐ |
| 4.13 | DELETE a payment row of **yesterday's** bill (id from the owner session) | **0 rows deleted** | ☐ |
| 4.14 | PATCH a line item of **yesterday's** bill | **0 rows updated** | ☐ |
| 4.15 | PATCH a line item of **today's** bill | 1 row — today is still editable | ☐ |

> 4.13 and 4.14 are the hole migration 046 closed. Before 046 both **succeeded**: the desk could
> delete the payment rows and line items of any bill it had ever raised — destroying the record of
> what was collected and who earned it — while being unable to read those rows. Confirming these
> two return nothing is the single most valuable check in this document.

### 4c — Discount ceilings, on both billing paths

A desk may discount up to **10%**, and past that it has to ask.

| # | Do this on the counter | Expect | ✓ |
|---|---|---|---|
| 4.16 | ₹1000 bill, take ₹80 off the **bill** | Succeeds | ☐ |
| 4.17 | ₹1000 bill, take ₹300 off the **bill** | *DISCOUNT TOO LARGE … on a ₹1000 bill* | ☐ |
| 4.18 | ₹1000 line, take ₹80 off the **line** | Succeeds | ☐ |
| 4.19 | ₹1000 line, take ₹900 off the **line** | *DISCOUNT TOO LARGE … on a ₹1000 line* | ☐ |
| 4.20 | As **STAFF**, ₹900 off a ₹1000 line | **Succeeds** — the cap is desk-only | ☐ |

> **4.19 is the second hole 046 closed.** Before it, the cap only looked at the bill-level
> discount, while the subtotal was computed *after* line discounts were subtracted — so a ₹1000
> service could be sold for ₹100 with the cap reporting no discount at all. 4.20 matters just as
> much in the other direction: this must not have become everybody's cap.

### 4d — Pinned to one shop

☐ **4.21** With the desk signed in, try to switch to another shop. Refused: *you are not assigned
to work at this branch*.

---

## Part 5 — you can change its access afterwards

Back on the **owner** device. Staff → tap the front desk → **Access & administration**.

**5.1 — Read the page.** ☐ It shows: who this is · the two settings, each marked *Role default* ·
which shop they can work at · why role can't be changed here · employment status at the bottom.

**5.2 — Grant more money.** Set **Money** to *The whole branch ledger* → Save.

☐ Saved, and the badge changes from *Role default* to *Set for this seat*.

On the counter device, reload. ☐ History and a date range now appear. **This is the check that the
old build could not do at all** — before this page existed, scopes could only be set at invite
time, and changing one needed raw SQL.

**5.3 — Take it away again.** Set **Money** back to *Cash to hand over, today only* → Save →
reload the counter. ☐ History is gone again.

**5.4 — Customer records off.** Set **Customer records** to *None* → Save → reload the counter.

☐ The **Customers** tab **disappears from the bottom bar entirely.** ☐ Customer search refuses if
you reach it another way. ☐ Bills can still be raised, without a customer attached.

**5.5 — Customer records full.** Set it to *Browse the full customer list* → Save → reload.

☐ The **Customers** tab is back, and now the list actually **populates** instead of being empty.
☐ Phone numbers show in full rather than last-4.

> The empty-vs-populated list is the clearest single demonstration of the whole scope mechanism:
> *Find one customer* reaches customers only through a search function that masks the number,
> while *Browse everyone* grants a real read on the table. Same screen, two different grants.

**5.6 — Reset.** Press **Reset to defaults**. ☐ Both badges return to *Role default*, and the
counter behaves as it did in Part 3.

**5.7 — Revocation, and this is the important one.** Press **Deactivate this account**.

☐ You get a confirmation that lists what actually happens — including that a device already
signed in may keep working until its login refreshes (**up to 48 hours**), so for an urgent
removal you take the device away too.

☐ Confirm. On the counter device, sign out and try to sign back in: **refused**.

> This is worth understanding rather than just ticking. Before migration 043, "deactivate" was a
> no-op that reported success — the client update matched zero rows and PostgREST does not treat a
> zero-row update as an error, so the toggle flipped and the database was untouched. Every owner
> who thought they had locked out a departed employee had not. If 5.7 refuses the sign-in, that
> bug is genuinely fixed.

**5.8 — Undo.** Press **Let them sign in again**. ☐ The counter can sign in.

**5.9 — Two refusals worth seeing.** ☐ Open **your own** access page: it says you cannot
deactivate yourself. ☐ On a stylist's access page, the front-desk settings are absent with an
explanation.

---

## Part 6 — known and accepted: do not report these as bugs

Four things behave in ways that look wrong and are deliberate. I found each one during the audit
and chose to document rather than change it.

**6.1 — The real discount ceiling is 19%, not 10%.** Both caps are 10%, but they compose: 10% off
a line, then 10% of what remains at bill level, is 19% of the original. Bounding the *sum* at 10%
needs a trigger that fires after every line exists, which is a riskier change to the one code path
a salon cannot trade without. Bounded beats unbounded. Tell me if you want the tighter version.

**6.2 — "No money at all" and "Cash to hand over" see the same bills.** Both stop at the start of
today; the difference is only whether a total is *displayed*. That is what lets a desk reprint a
receipt it raised twenty minutes ago under either setting. So *No money at all* is a display
choice, **not a data boundary** — the access page says so on the page.

**6.3 — On a Counter-plan shop, "Browse everyone" still unmasks phone numbers.** The customer
*list* is plan-gated away, but the masking lives inside a function that bypasses the plan gate by
long-standing design. So the setting is not inert on a Counter shop, and the page explains
exactly what does and doesn't differ there.

**6.4 — "Browse everyone" spans the whole salon, not just that shop.** A desk with full customer
access at shop A can see shop B's clients, matching how owner and manager access already works.

---

## Part 7 — before a real counter goes live

☐ The counter device is one you control — not a personal phone that leaves with someone.
☐ The counter's phone number is not a person's, and is not reused anywhere else.
☐ You know how to reach **Access & administration** without being told again.
☐ Somebody other than you knows how to deactivate the seat.
☐ You have decided what happens to the seat when the person operating it leaves. *(Deactivating
the seat is usually wrong — the counter still needs to work. Rotating the number is the answer if
you think the number has walked.)*

---

## Appendix A — running a query as the real desk

The Supabase SQL editor connects as a superuser and **bypasses row-level security entirely**. It
can prove the shape of the schema and can never prove that a session is restricted. Every check in
Part 4b needs the desk's own token.

**Step 1 — get the token.** On the counter device, signed in as the desk, open developer tools →
Console:

```js
JSON.parse(localStorage.getItem('hivance-auth')).access_token
```

Copy the string.

**Step 2 — set up a shell.** `SUPABASE_URL` and the anon/publishable key are in
`salon-erp-base/.env`.

```bash
export SB_URL='<VITE_SUPABASE_URL from .env>'
export SB_ANON='<VITE_SUPABASE_ANON_KEY (or PUBLISHABLE) from .env>'
export DESK='<the token from step 1>'

desk() { curl -s "$SB_URL/rest/v1/$1" \
  -H "apikey: $SB_ANON" -H "Authorization: Bearer $DESK" "${@:2}"; }
```

**Step 3 — the checks.**

```bash
# 4.8  must be REFUSED
desk "memberships?select=base_salary"

# 4.9  must return the branch roster
desk "memberships?select=user_id,role,is_active"

# 4.10-4.12  must be TODAY ONLY
desk "invoices?select=id,created_at&order=created_at.asc"
desk "invoice_line_items?select=id,invoice_id"
desk "invoice_payments?select=id,invoice_id"

# 4.13  must delete NOTHING  (get OLD_ID from the owner session — a bill the desk raised yesterday)
desk "invoice_payments?invoice_id=eq.$OLD_ID" -X DELETE -H "Prefer: return=representation"

# 4.14  must update NOTHING
desk "invoice_line_items?invoice_id=eq.$OLD_ID" -X PATCH \
     -H "Content-Type: application/json" -H "Prefer: return=representation" \
     -d '{"unit_price": 1}'

# 4.15  control: today's bill IS editable
desk "invoice_line_items?invoice_id=eq.$TODAY_ID" -X PATCH \
     -H "Content-Type: application/json" -H "Prefer: return=representation" \
     -d '{"quantity": 2}'
```

`[]` means zero rows touched, which is the pass for 4.13 and 4.14. A row coming back from either
is a **failure — stop and tell me.**

The token expires; if calls start returning 401, reload the counter and take a fresh one.

---

## Appendix B — symptom → cause → fix

**The stylist picker is empty, so no bill can be raised.**
The desk can only see colleagues who have a branch-assignment row for *its* shop. Check:

```sql
select u.full_name, m.role,
       (select count(*) from public.staff_branch_assignments s
         where s.user_id = m.user_id and s.branch_id = '<the desk shop id>') as assigned_here
  from public.memberships m join public.users u on u.id = m.user_id
 where m.org_id = '<org id>' and m.is_active and m.role <> 'OWNER';
```

Any stylist with `assigned_here = 0` will not appear. Assignments are created when an invite is
redeemed, so a stylist who predates that, or who was moved between shops by hand, may have none.
Re-inviting them to the right shop is the current fix — there is no screen for editing assignments
yet, which is a gap worth closing if you hit this more than once.

**The desk sees no shop / everything is empty.**
Its branch never resolved. Sign out and back in; the app re-walks the branches. If it persists,
its assignment row points at a different shop than you think — the query above tells you which.

**"You are not assigned to work at this branch" on the desk's own shop.**
The assignment row is missing or points elsewhere. Same query.

**The team list is empty for the owner, or a screen 403s after 046.**
A query is asking for a `memberships` column that migration 046 no longer grants. Send me the
failing screen and the network error; the fix is adding that column to 046's `GRANT`.

**The desk can see yesterday's bills.**
`finance_scope` is `BRANCH`. Check the access page, or:
`select finance_scope from public.memberships where role='RECEPTIONIST';`
If it is `NULL` or `DRAWER` and history is still visible, that is a real failure — tell me.

**Invite code rejected.**
Codes last one hour and are single-use. Generate a fresh one.

---

## Appendix C — if something fails

Send me:

1. The check number (e.g. "4.13").
2. What you expected and what happened.
3. For a screen: the browser console error and the failing request from the Network tab.
4. For a query: the command and its full response.
5. `select role, is_active, finance_scope, customer_scope from public.memberships where role='RECEPTIONIST';`

If **Part 0** fails, say so first and stop — that affects everyone, not just the desk, and it is
the one thing here that could disrupt a salon already trading.

---

## What this document does not cover

**The attendance module is a separate problem and it is currently worse than anything here.** Its
row-level security was replaced with "any signed-in user", with no salon and no branch check, on
`attendance`, `attendance_settings`, `attendance_sessions`, `holidays` and `leave_requests`. Any
signed-in user of any salon can read and write every salon's attendance, and that data feeds
payroll. Separately, Structured Leave cannot be used at all, because nobody can create a leave
type. None of that is affected by the receptionist work and none of it is fixed by these checks.

Reference: migrations `041_role_enumeration_hardening`, `042_receptionist_enum`,
`043_receptionist_seat`, `044_receptionist_function_widening`, `045_invoice_indexes`,
`046_receptionist_audit_fixes`. Each ends with its own post-run checks; this document is the
human-facing version of all six.
