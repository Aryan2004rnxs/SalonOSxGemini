# Hivance WhatsApp Message Design

Nine templates for the shared central number, built on the four-component WhatsApp structure
(Header · Body · Footer · Buttons). Every URL in this document resolves against the real deployment
topology in §1, and every design decision traces to a matrix in §3 or §4.

**Workstream note.** A separate agent owns the reschedule / cancellation flow and template approvals.
T2 and T3 belong to that workstream; §6 defines the interface contract (message type, variable order)
so both sides agree without coordinating on wording.

---

## 1. Deployment topology — where these URLs actually live

| Domain | App | Stack | Host | Server runtime? |
|---|---|---|---|---|
| `hivance.app` | `hivance-landing` | static HTML + Tailwind | Vercel (`outputDirectory: "."`) | **No** |
| `hub.hivance.app` | `salon-erp-base` | React + Vite PWA | Firebase Hosting (`salonos-500214`), SPA rewrite `** → /index.html` | **No** |
| `booking.hivance.app` | `booking-portal` | **Next.js** | Vercel, region `bom1` | **Yes** |
| — | `whatsapp-bridge` | Node | Render (free tier) | Yes |

**My earlier `hivance.app/b/{token}` was wrong.** `hivance.app` is a folder of static `.html` files
with no server runtime and no dynamic routing — it cannot resolve a token. Corrected throughout.

`hub.hivance.app` is equally unsuitable: static Firebase hosting, SPA-rewritten, and auth-gated for
staff. A customer must never need to load the staff app.

**`booking.hivance.app` is the only customer-facing surface with a server runtime.** It already has
the Supabase server client with the service key (`src/lib/supabase-server.ts`, which throws at startup
if that key is ever exposed under a `NEXT_PUBLIC_` name), the Mirror & Brass design system, security
headers, `no-store` on `/api/*`, and `bom1` for Indian latency.

### 1.1 Existing routes (do not invent alternatives)

```
booking.hivance.app/{slug}           →  src/app/[slug]/page.tsx        salon booking page
booking.hivance.app/preview/{token}  →  src/app/preview/[token]/       owner preview (migration 007)
```

The slug page is at the **root**, not under `/s/`. Token routes already follow `/{prefix}/{token}`,
so new ones match that shape.

### 1.2 New routes this design needs

```
booking.hivance.app/r/{token}        receipt / itemised bill        (§2)
booking.hivance.app/m/{token}        magic link — current booking   (in flight, other workstream)
booking.hivance.app/visits           OTP — past bookings + bills    (in flight)
```

---

## 2. Where bills should be hosted

You proposed `bill.hivance.app`. **Recommendation: don't — put bills on
`booking.hivance.app/r/{token}`.**

| | `bill.hivance.app` (new app) | `booking.hivance.app/r/{token}` |
|---|---|---|
| Deploy pipelines | **4th** app, env set, CI | reuses existing |
| Supabase server client + service key | duplicated (2nd key surface) | already exists, already guarded |
| Design system | duplicated or drifts from Mirror & Brass | shared |
| **Shared session with OTP past-bookings portal** | **impossible** without `.hivance.app`-wide cookies | same origin, works |
| Region / latency | configure again | `bom1` already |
| Time to first bill | days | hours |

**The decisive argument is the OTP portal you're building.** A customer who authenticates by OTP to
see past bookings must see their **bills** in the same place — that is the same person, the same
session, the same list. If bills sit on a different origin, either they authenticate twice, or you
scope the session cookie to `.hivance.app` so it is also sent to the landing page. Broadening a
customer session cookie across your whole domain to avoid one route is the wrong trade.

Second argument: one customer-facing domain is one thing for a customer to recognise. Three
sibling domains fragments that for no gain — the WhatsApp button already says `View bill`, so the
domain isn't carrying the label.

**`booking.hivance.app` is no longer "the booking portal" — it is the customer portal.** Bookings,
magic-link management, OTP history, and bills. If you later want the vanity URL, add
`bill.hivance.app` as a Vercel domain alias pointing at the same project. One codebase, two hostnames
— but do that as cosmetics, not as architecture.

### 2.1 Receipt token

Precedent: `booking_preview_tokens` (migration 007) — random bytes, resolved server-side by a
`SECURITY DEFINER` RPC callable by `anon`, gated only on token validity.

- `invoices.public_token TEXT UNIQUE` — ~10 chars base32 (≈50 bits). **Long-lived**, since a customer
  may open it weeks later; a 15-minute expiry is wrong here. Blast radius if guessed: one bill's
  contents. Don't shorten it.
- `resolve_receipt_token(token)` → itemised lines, `billLine`, payment split, salon identity.
- `invoices` has **no human-readable number** — `id` is a frontend-generated UUID
  (`salonos_schema.sql:101`). Do not print it. `public_token` is both the displayed bill reference
  and the URL suffix: one value, two jobs.
- The page must render for **both** access paths — an unauthenticated token hit from WhatsApp, and an
  authenticated hit from the OTP `/visits` list. Same component, two resolvers.

---

## 3. Decision matrix: receipt delivery

| Option | Client friction | Depth | Branding | Analytics | Verdict |
|---|---|---|---|---|---|
| **QR code in message** | **Fails** — cannot scan a code on the phone you're holding; needs screenshot + second app or second device | n/a | n/a | none | ❌ Reject |
| **PDF attachment** | save file → find viewer → pinch-zoom; costs data | full | static | none | ⚠️ Secondary |
| **Web link via CTA button** | one tap | full + interactive | full | click tracking | ✅ **Adopt** |
| **Body text only (today)** | zero | **total only** | none | none | baseline |

**Web link wins.** The body carries the summary; the page carries the detail — itemisation, split
payments, **Download PDF** (keeping the PDF option for anyone who needs a file for expenses), review
prompt, rebook.

The same pattern serves bookings, which is why T1–T4 each need only one button.

---

## 4. Decision matrix: structural proposals

| # | Proposal | Verdict | Reason |
|---|---|---|---|
| 1 | Text **header** component | ✅ Adopt | Bold anchor answers "what is this" before any body text is read. Free. |
| 2 | **Footer** component | ✅ Adopt | Small grey text is where "why am I getting this" belongs. |
| 3 | Footer with variables — `{{2}} • Premium Hair & Beauty`, `See you soon at {{2}}!`, `{{4}} Team` | ❌ **Reject** | **Footers cannot contain variables.** Hard Meta rule; all three would be rejected at submission. Salon name stays in the body. |
| 4 | **CTA URL button**, dynamic suffix | ✅ Adopt | Base URL static + `{{1}}` appended — the one dynamic button type. |
| 5 | **Phone-number button** (`Call Salon`) | ❌ Reject | Call buttons are **static only**; one template serving many salons has no single number to hard-code. Phone stays a body variable. |
| 6 | **Two URL buttons** (`View Bill` + `Rate Experience`) | ❌ Reject | Safe rule is ≤2 CTAs of *different* types. Two URLs invites rejection; both actions live on the page. |
| 7 | **Web receipt** over PDF/QR | ✅ Adopt | §3, extended to bookings. |
| 8 | **Loyalty points earned** | ❌ Reject | **No customer loyalty schema exists** — `memberships` is staff roles. Would send `0 pts` to everyone. |
| 9 | **Preferred stylist** | ⏸ Defer | `appointments.staff_user_id` exists but `allow_stylist_selection` defaults `FALSE` (`001_booking_portal.sql:465`) — NULL for effectively every booking today. |
| 10 | `Invoice No: {{3}}` | 🔧 Modify | No sequential number; `id` is a UUID. Use `public_token` (§2.1). |
| 11 | **Emoji in button labels** | ❌ Reject | 25-char cap, inconsistent rendering. The proposal's own `��️ Rebook` shows the failure mode. |
| 12 | **Effusive tone** — "can't wait to pamper you", "No worries at all!", "You deserve a pampering session! 💆‍♀️✨" | ❌ Reject | Contradicts its own premise. §5. |
| 13 | Image header on offers | ✅ Adopt | A real banner is what separates a designed message from a text blast. |
| 14 | Expiry date on offers | ✅ Adopt | Urgency from a fact, not adjectives. |
| 15 | Opt-out on offers | ✅ Adopt | Static footer line + quick-reply button. §5.2. |
| 16 | Emoji as line markers in body | ✅ Keep | `📅 🕐 💇 💰 🧾 🔖` aid scanning, normal in Indian business WhatsApp. One per line, no faces. |

---

## 5. House style

The brief is *luxurious, friction-free, hyper-professional — clean communication, not spammy
cluttered text walls*. That premise is right, and it is exactly why item 12 is rejected: **"We can't
wait to pamper you" is the cluttered register.** Luxury communicates by restraint. A premium brand
confirming a reservation states the reservation. Enthusiasm is what mass-market marketing uses to
compensate for having nothing specific to say — and on a number the customer doesn't yet recognise it
reads as a blast. The two goals converge.

1. **Answer "who is this?" in the first four words.** Salon name leads the body; the header states the event.
2. **No exclamation marks.**
3. **No emotion words** — cut love, miss, excited, delighted, pamper, "can't wait".
4. **Facts as a scannable block**, one label per line, screenshot-able as proof.
5. **Emoji as line-markers only.** One per line. No faces, hearts, sparkles.
6. **Always give the salon's own phone number** — the number the customer trusts. Offering a human dissolves the block reflex.
7. **One static footer line** saying why they received this.
8. **Passive voice for bad news** — "has been cancelled". Nobody is blamed, because we don't know whose fault it was.
9. **Never render a placeholder.** A literal `-`, `undefined` or `₹0` in a body is a defect.

### 5.1 Language

`en_IN` for phase 1. Don't machine-translate to Devanagari — half-correct Hindi from an unfamiliar
number is worse than clear English. If a salon asks, the answer is **Hinglish in Roman script**
(`Aapki appointment confirm ho gayi hai`), which outperforms both across age groups in tier-2. That's
a separate approved template per language, chosen by a branch setting.

### 5.2 Opt-out

Utility templates carry **no** opt-out: consent came from the transaction, and inviting opt-out on a
booking confirmation produces customers who later miss appointments. T9 carries a static footer line
**and** a quick-reply button.

Label that button exactly **`Stop`**. The handler at `whatsappController.js:64` matches
`/^\s*(stop|unsubscribe)[\s.!]*$/i`, so `Stop` works as-is — but `Stop promotions` would **not
match**, and a customer whose opt-out tap does nothing blocks the number instead. Widening the
pattern to cover typed local phrasings (`stop promotions`, `band karo`, `बंद करो`) costs nothing.

The rest of the STOP handling is already correct: honoured for any number on file or not,
`accepts_marketing = false` across every org row for that phone (right call for a shared number), and
the confirmation reply sent only when a row actually changed — so the unauthenticated webhook can't be
turned into a way to message arbitrary numbers. Keep that reply sentence verbatim.

---

## 6. Reschedule and cancel — what the portal permits, and how templates must respect it

Being built on `booking.hivance.app`: a **magic link** to the current booking, plus an **OTP-gated
past-bookings** view. On the current-booking page the customer can **reschedule**. They can **never
cancel** — cancellation is **per-salon**.

Three consequences for these templates, and they are strict:

**1. No template may promise cancellation.** One approved template serves every salon; some allow
customer cancellation and some don't. So the button label is **`Manage booking`**, never "Reschedule
or cancel", and the body routes cancellation to the phone: *"To change anything, call {{7}}."* The
**page** decides which actions to render. This is the same constraint as the phone button (§4 item 5)
— per-salon variation cannot live in a shared template, only behind a URL.

**2. The permission needs a column that doesn't exist.** `branch_booking_settings.cancellation_policy`
is free **TEXT**, display-only — rendered at `VisitDetails.tsx:130`, edited at `RulesTab.tsx:404`.
There is no boolean. Add:

```sql
ALTER TABLE public.branch_booking_settings
    ADD COLUMN IF NOT EXISTS allow_customer_cancellation BOOLEAN DEFAULT FALSE;
```

`DEFAULT FALSE` matches the stated intent: cancellation is opt-in per salon. Surface it in `RulesTab`
beside the policy text, and return it from the branch resolvers so the magic-link page can gate the
button.

**3. A customer cannot call `reschedule_appointment()` directly.** Migration 011 does
`REVOKE ... FROM PUBLIC, anon` / `GRANT ... TO authenticated` (011:337-338), and the function itself
runs `require_branch_role(branch_id, ['OWNER','MANAGER','STAFF'])` (011:227). A magic-link visitor is
neither. It must go through a **portal Route Handler using the service key**, which lands in the
"no JWT claims = trusted server context" carve-out the migration documents at 011:110-111 — the same
path `create_booking()` already uses. The Route Handler is where the magic-link token is validated and
where `allow_customer_cancellation` is enforced; the RPC will not enforce either for you.

### 6.1 Interface contract for the reschedule/cancel workstream

So the other agent and this document don't collide:

| Event | `messageType` | Template | Variable order |
|---|---|---|---|
| Rescheduled | `booking_rescheduled` | `hivance_booking_rescheduled_v1` | T2 table |
| Cancelled | `booking_cancellation` | `hivance_booking_cancelled_v1` | T3 table |

Both replace `template: null` entries in `MESSAGE_TYPES`, both are `en_IN`, both must be added to
`checkWhatsAppPermissions` (`dbService.js:353`) or they bypass the branch toggle. Whoever holds the
approval queue owns final wording; the contract is the type name and the variable order.

---

## 7. Constraints the templates must obey

### 7.1 From our own code

| Constraint | Source | Consequence |
|---|---|---|
| Variables truncated to **100 chars**, `\r\n\t` stripped | `utils/sanitizer.js:51` | A long service list is chopped mid-word. Needs `serviceSummary()` (§7.3). |
| Only a `body` component is sent | `ycloudService.js:72` | **Header and button parameters are not sent today** — must be extended (§7.2). |
| Language codes inconsistent | `en_IN` in `MESSAGE_TYPES`, `'en'` at `whatsappController.js:423` | A template registered under one code fails when sent with the other. Standardise on `en_IN`. |
| New types default to **allowed** | `dbService.js:400` | Anything not listed in `checkWhatsAppPermissions` escapes the branch toggle. |
| Amounts formatted two ways | raw at `NewWalkInPage.tsx:1327`, `toLocaleString('en-IN')` at `whatsappService.ts:266` | `₹1250` and `₹1,250` both ship today. |

### 7.2 Extending `sendWhatsAppTemplate`

Static buttons need no send-time parameters — **quick-reply and fully-static URL buttons work today,
untouched.** A dynamic URL suffix and an image header need new components:

```js
const components = [];

if (headerImageUrl) {
  components.push({ type: 'header', parameters: [{ type: 'image', image: { link: headerImageUrl } }] });
}

components.push({ type: 'body', parameters });

if (buttonSuffix) {
  // index = the button's position in the approved template, as a string
  components.push({
    type: 'button', sub_type: 'url', index: '0',
    parameters: [{ type: 'text', text: buttonSuffix }]
  });
}
```

The button URL is configured at approval time as a static base plus one variable — e.g.
`https://booking.hivance.app/r/` + `{{1}}`. Only the suffix varies; the path prefix is part of the
approved base. Run the suffix through `sanitizeTemplateVariables` like any other value.

### 7.3 Meta rules that shape wording

- A variable may not sit **adjacent** to another (`{{1}} {{2}}` is rejected).
- Don't start or end the body with a variable. Every body below is wrapped in static text.
- **Footers take no variables.** Headers may take one text variable; ours are static.
- Button labels: **25 chars max**, no emoji.
- Never send an **empty** variable — an empty line reads as broken. Hence pre-composed lines:

```js
// always non-empty, single-line, under 100 chars
const billLine = discount > 0
  ? `Subtotal ₹${inr(subtotal)} · Saved ₹${inr(discount)}`
  : `Subtotal ₹${inr(subtotal)}`;

function serviceSummary(names) {          // "Haircut, Beard Trim +3 more"
  const out = []; let len = 0;
  for (const n of names) {
    if (len + n.length + 2 > 70) break;
    out.push(n); len += n.length + 2;
  }
  const rest = names.length - out.length;
  return rest > 0 ? `${out.join(', ')} +${rest} more` : out.join(', ');
}
```

Templates have no conditionals. Push variation into a variable, where code can own it.

---

## 8. The templates

All `en_IN`. `{{n}}` matches the array order in `templateVariables`; the button suffix is sent
separately (§7.2). Every footer is static.

---

### T1 · `hivance_booking_confirmed_v1` — Utility

**Header:** `Booking confirmed`

```
{{1}} has confirmed your appointment.

Booked for {{2}}
📅 {{3}}
🕐 {{4}}
💇 {{5}}
🔖 {{6}}

Please arrive 5 minutes early. To change anything, call {{7}}.
```

**Footer:** `Sent via Hivance for the salon you booked with.`
**Button:** URL · `Manage booking` → `booking.hivance.app/m/{token}`

| # | Value | Example |
|---|---|---|
| 1 | salon display name | `Sharma Hair Studio` |
| 2 | customer name | `Rahul` |
| 3 | long date | `Saturday, 16 August 2026` |
| 4 | time | `4:00 PM` |
| 5 | `serviceSummary(...)` | `Haircut, Beard Trim` |
| 6 | reference code | `HV-4K2P` |
| 7 | salon public phone | `+91 94227 67020` |
| suffix | magic-link token | `k3n8xq2m` |

"Booked for {{2}}" earns its line in India specifically: one number often serves a whole family, and
naming the person is the difference between a useful message and a confusing one.

`Manage booking` is deliberately generic — the page shows reschedule always, cancel only if the salon
allows it (§6).

---

### T2 · `hivance_booking_rescheduled_v1` — Utility · *reschedule workstream*

**Header:** `Booking moved`

```
{{1}} has moved your appointment.

Earlier: {{2}}
Now:
📅 {{3}}
🕐 {{4}}
💇 {{5}}
🔖 {{6}}

If this time does not suit you, call {{7}} and we will find another.
```

**Footer:** `Sent via Hivance for the salon you booked with.`
**Button:** URL · `Manage booking` → `booking.hivance.app/m/{token}`

`{{2}}` is the old slot as one string — `Sat, 16 Aug, 4:00 PM`. **Both times are mandatory:** a
message carrying only the new time leaves the customer unsure whether they misread the original, and
some will arrive at the old slot anyway.

Sent for a staff-side reschedule. A customer who reschedules themselves on the portal has just seen a
confirmation screen — sending them a WhatsApp message about their own action is a wasted send.

---

### T3 · `hivance_booking_cancelled_v1` — Utility · *cancellation workstream*

**Header:** `Booking cancelled`

```
Your appointment at {{1}} has been cancelled.

Was booked for
📅 {{2}}
🕐 {{3}}
🔖 {{4}}

Nothing further is needed from you. To book again, call {{5}}.
```

**Footer:** `Sent via Hivance for the salon you booked with.`
**Button:** URL · `Book again` → `booking.hivance.app/{slug}`

Assigns no blame, so it serves salon-side and customer-side cancellations alike. "Nothing further is
needed from you" is load-bearing — it answers *do I still turn up?* and *was I charged?* before either
becomes a call to the front desk.

Suffix is the salon **slug**, not a token: the booking is gone, so there is nothing to manage.

---

### T4 · `hivance_booking_reminder_v1` — Utility

**Header:** `Appointment reminder`

```
{{1}}: your appointment is {{2}}.

🕐 {{3}}
💇 {{4}}
🔖 {{5}}

If you cannot make it, please call {{6}} so the slot can be offered to someone else.
```

**Footer:** `Sent via Hivance for the salon you booked with.`
**Button:** URL · `Manage booking` → `booking.hivance.app/m/{token}`

`{{2}}` is **relative** — `tomorrow`, `today`, `on Saturday, 16 August` — because that is how people
hold time in their heads.

The closing line is behavioural design, not politeness: it gives a reason to cancel rather than ghost.
A cancelled slot can be resold; a no-show cannot. That sentence is worth more to the salon than the
reminder itself.

---

### T5 · `hivance_receipt_v1` — Utility

**Header:** `Bill summary`

```
Here is your bill summary from {{1}}.

Bill for {{2}}
💇 {{3}}
🧾 {{4}}
💰 Total: ₹{{5}} ({{6}})
📅 {{7}}

Thank you for your visit. For any questions regarding this bill, call {{8}} for support.
```

**Footer:** `Sent via Hivance for the salon you visited.`
**Button:** URL · `View bill` → `booking.hivance.app/r/{token}`

| # | Value | Example |
|---|---|---|
| 1 | salon display name | `Sharma Hair Studio` |
| 2 | customer name | `Rahul` |
| 3 | `serviceSummary(...)` | `Haircut, Beard Trim` |
| 4 | `billLine` (§7.3) | `Subtotal ₹1,200 · Saved ₹200` |
| 5 | total amount | `1,000` |
| 6 | payment status / method | `Paid via UPI` / `Payment Pending` / `Cash` |
| 7 | date | `3 August 2026` |
| 8 | salon public phone | `+91 94227 67020` |
| suffix | `invoices.public_token` | `r7m2k9xq4p` |

`billLine` stays in the **body** rather than moving to the page: the discount is the most satisfying
line on an Indian salon bill, and a customer who never taps the button should still see it. Today's
`salon_walkin_receipt` sends only name/salon/services/total and throws the saving away.

Per-item pricing, split-payment breakdown, PDF, review prompt and rebook live on the page.

---

### T6 · `hivance_bill_corrected_v1` — Utility

**Header:** `Bill corrected`

```
Your bill at {{1}} has been corrected.

Updated total: ₹{{2}}
📅 Original bill dated {{3}}

If this does not match what you paid, call {{4}} and it will be sorted out.
```

**Footer:** `Sent via Hivance for the salon you visited.`
**Button:** URL · `View bill` → `booking.hivance.app/r/{token}`

---

### T7 · `hivance_bill_cancelled_v1` — Utility

**Header:** `Bill cancelled`

```
A bill at {{1}} has been cancelled.

Cancelled amount: ₹{{2}}
📅 Original bill dated {{3}}

This bill is no longer payable. If you have already paid it, call {{4}} about the refund.
```

**Footer:** `Sent via Hivance for the salon you visited.`
**Button:** URL · `View bill` → `booking.hivance.app/r/{token}`

A voided bill reads as *was I double-charged?*, so it must say what to expect.

---

### T8 · `hivance_refund_issued_v1` — Utility

**Header:** `Refund issued`

```
A refund has been issued at {{1}}.

Refund amount: ₹{{2}}
📅 Against bill dated {{3}}

Bank refunds usually take 3-5 working days. Questions? Call {{4}}.
```

**Footer:** `Sent via Hivance for the salon you visited.`
**Button:** URL · `View bill` → `booking.hivance.app/r/{token}`

The "3-5 working days" line prevents the follow-up call. **Confirm the real window before
submitting** — if refunds are handed back in cash at the counter, this sentence is wrong.

---

### T9 · `hivance_salon_offer_v1` — category `MARKETING` at submission

**Header:** Text · `Special offer`

```
Hello {{1}},

{{2}} is offering {{3}} on your next visit.

⏳ Valid until {{4}}

To book, tap below or call {{5}} today.
```

**Footer:** `T&C apply. You can stop promotional messages any time.`
**Buttons:** URL · `Book now` → `booking.hivance.app/{slug}` · Quick reply · `Stop`

| # | Value | Example |
|---|---|---|
| 1 | customer name | `Rahul` |
| 2 | salon display name | `Texture Salon` |
| 3 | offer terms | `20% off` / `₹300 off` |
| 4 | expiry | `31 August 2026` |
| 5 | salon public phone | `+91 9876543210` |

No "you deserve", no "pamper", no urgency adjectives — the expiry date does that work. Mixing a CTA
and a quick-reply button is permitted but has version-dependent limits; **verify the combination in
the YCloud console before submitting.** Fallback if rejected: drop `Book now`, keep the URL in the body.

Submit as category `MARKETING`. Filing it as Utility gets it re-categorised and billed as Marketing
anyway while docking the number's quality rating for the attempt — no wording changes this.

---

## 9. Two things that are broken right now

### 9.1 Reschedule and cancellation notices are silently failing

`MESSAGE_TYPES` (`whatsappController.js:148`) maps `booking` and `booking_cancellation` to
`template: null`, which falls through to `ycloud.sendWhatsAppMessage()` — **free text**. WhatsApp
permits free-form business messages only inside the 24-hour service window, which opens when the
*customer* messages us. Almost every reschedule happens outside it, so `BookingDetailSheet.tsx:237`
reschedules, the send is rejected, the error goes to a console nobody reads, and the toast still says
"Appointment rescheduled". The customer arrives at the old time.

The wallet refund path is correct (`whatsappController.js:350`), so nobody is being *billed*. T2 and
T3 are the fix — already the other workstream's scope, flagged here so it isn't treated as cosmetic.

### 9.2 Appointment reminders never send

`scheduler/reminderScheduler.js:22` calls `db.getUpcomingAppointments()`, which **does not exist** in
`dbService.js` — it throws hourly into the `catch` on line 26. Meanwhile `db.claimDueReminders()`, the
real implementation backed by migration 012's `claim_due_reminders()`, sits at `dbService.js:247`
with **no caller**. Migration 012 built the whole atomic claim/stamp mechanism and the last wire was
never connected.

---

## 10. The recall / callback workflow

`NewWalkInPage.tsx:1551` writes `customers.next_callback_date` (No Recall / 15 / 45 / custom).
**Nothing reads that column.** It is write-only today.

**Case A — a specific slot was agreed** (*"come back on the 16th at 4"*). That is not a callback, it
is a **booking**. Create a real `appointments` row and send **T1**. Everything then falls out for free:
appointment queue, capacity, T4 reminder, migration 012's overdue sweep, correct marker reset on
reschedule (`012_appointment_lifecycle.sql` §8). A bespoke "recall confirmed" template would have none
of that and would need its own approval cycle. **The "book next sitting" action at billing should
create an appointment, not set a date field.**

**Case B — no date agreed** (*"it's been 6 weeks since your colour"*). That is **T9**, sent only to
opted-in customers via `filterOptedInTargets`.

**Build a staff call list** to give `next_callback_date` the consumer it never had:

```
Recalls due today (6)
Rahul S.  · last visit 14 Jun · Colour   · [ Call ]  [ Book ]  [ Send offer ]  [ Snooze 15d ]
Priya M.  · last visit 20 Jun · Haircut  · [ Call ]  [ Book ]  [ Send offer ]  [ Snooze 15d ]
```

`[ Call ]` costs nothing and converts best — a stylist ringing from the salon's own number beats any
template, especially in tier-2. `[ Book ]` feeds Case A → T1. `[ Send offer ]` sends T9.

---

## 11. The 250 limit

**Almost certainly not 250 messages total.** It is the Meta **messaging tier** for a number whose
business is not yet verified:

| Tier | Limit |
|---|---|
| Unverified | **250 unique recipients / rolling 24h** |
| Tier 1 | 1,000 |
| Tier 2 | 10,000 |
| Tier 3 | 100,000 |
| Tier 4 | Unlimited |

Unique **recipients**, per **24 hours**, and it resets — ten messages to one customer cost one slot.
Confirm the figure and the current quality rating in the YCloud console.

**To raise it:** complete **Meta Business Verification** on the portfolio behind the central number
(this is the gate), get the display name approved, keep the quality rating out of Low. Tiers then step
up automatically as volume grows.

**Why it's urgent:** a salon doing ~20 bills a day generates ~20 receipts + 20 confirmations + 20
reminders, overlapping on the same customers — call it 25–30 unique recipients per salon per day.
Against 250 unique/24h **shared across every salon**, the ceiling is roughly **8–10 active salons**,
after which sends fail — and the failures land on booking confirmations.

**One cost lever:** utility templates sent inside an open 24-hour service window aren't billed as
business-initiated. Don't build for it yet — every inbound message also hits the AI reply path at
`whatsappController.js:118` and costs a Gemini call — but it's why a `Confirm` quick-reply on T1 might
pay for itself later.

---

## 12. Build order

Approval latency is the long pole, so templates are submitted before code is written.

**1 — Submit T1, T4–T8** as **Utility**, `en_IN`. Submit **T9** as `MARKETING`. T2/T3 go through the
reschedule workstream against the §6.1 contract. Rejections are usually category or footer variables
— check §4 and §7.3 before rewording.

**2 — Build the shared formatter.** One module owning `inr()`, `serviceSummary()`, `billLine()` and
the date/time labels, consumed by hub, portal and bridge. Highest-leverage change here: the portal
formats one way (`route.ts:333`) and the hub another (`NewWalkInPage.tsx:1323`), which is why `₹1250`
and `₹1,250` both exist. `salon-erp-base/src/lib/dates.ts` is the precedent.

**3 — Extend `sendWhatsAppTemplate`** for header-image and dynamic-URL-button components (§7.2).
Sanitize the button suffix like any other variable.

**4 — Add `invoices.public_token`** + `resolve_receipt_token()` RPC + the
`booking.hivance.app/r/{token}` route (§2.1). Page carries itemisation, PDF, review, rebook, and
renders for both token and OTP-session access.

**5 — Add `allow_customer_cancellation`** (§6), surface it in `RulesTab`, return it from the branch
resolvers, and enforce it in the magic-link Route Handler — not in the RPC, which won't enforce it.

**6 — Wire the message types** in `MESSAGE_TYPES`:

```js
booking_confirmation:  { template: 'hivance_booking_confirmed_v1',   language: 'en_IN' },
booking_rescheduled:   { template: 'hivance_booking_rescheduled_v1', language: 'en_IN' },
booking_cancellation:  { template: 'hivance_booking_cancelled_v1',   language: 'en_IN' },
booking_reminder:      { template: 'hivance_booking_reminder_v1',    language: 'en_IN' },
billing:               { template: 'hivance_receipt_v1',             language: 'en_IN' },
// invoice_edit / invoice_void / invoice_refund → T6 / T7 / T8
```

Keep `manual: { template: null }` — staff free-text replies from the inbox are legitimate, since that
path only runs inside an open service window. Retire the bare `booking` type once
`BookingDetailSheet` is migrated. **Add every new type to `checkWhatsAppPermissions`**
(`dbService.js:353`) or it bypasses the branch toggle.

**7 — Fix the reminder scheduler** (§9.2). Replace the dead `getUpcomingAppointments()` with
`claimDueReminders()` → send T4 per row. Two notes:

- Reminders are stamped **before** dispatch by design (migration 012 §5, at-most-once). A send failure
  means that reminder is skipped, not retried. Correct trade — don't "fix" it into at-least-once
  without deciding duplicate reminders are acceptable.
- `setInterval` in a container that scales to zero takes the timer with it. Move to an **external cron
  hitting an authenticated bridge endpoint.** On Render's free tier this doubles as the keep-alive
  that prevents the cold starts the 25s portal timeout exists to survive (`route.ts:356`).

**8 — Ship the receipt upgrade.** Both call sites in `NewWalkInPage.tsx` (1320 and 1409) — duplicated,
must not drift.

**9 — Widen the opt-out pattern** (§5.2) before T9 goes live.

**10 — Business verification** (§11). Runs in parallel; it gates salon count.

---

## 13. Pre-submission checklist

- [ ] Footer is **static** — no variables anywhere in it.
- [ ] No variable adjacent to another; body neither starts nor ends with one.
- [ ] No variable can be empty at send time (`billLine`, `serviceSummary` always return content).
- [ ] Every variable under 100 chars after the builders (`sanitizer.js:51`).
- [ ] Button labels ≤25 chars, no emoji. At most one URL button.
- [ ] Button base URL is `booking.hivance.app/...` — **never** `hivance.app` (no server runtime) or `hub.hivance.app` (staff app).
- [ ] No button label or body line promises cancellation (§6).
- [ ] No path renders `-`, `undefined` or `₹0`.
- [ ] Salon name in the first four words; salon phone number present.
- [ ] Zero exclamation marks; zero emotion words; no face/heart/sparkle emoji.
- [ ] Amounts use `en-IN` grouping; dates and times from the shared formatter.
- [ ] T1–T8 registered as Utility; T9 as `MARKETING`; all `en_IN`.
- [ ] Utility carries no opt-out. T9 carries footer line **and** a button labelled exactly `Stop`.
- [ ] Read it once as a customer who did not enjoy their visit. Cut any line that would annoy them.


templates that are gonna be used are these ones 

Here is your **complete, error-free master setup guide** for creating all 9 WhatsApp templates in the **YCloud Console**.

Every template below has been fully updated to comply with Meta's strict validation rules:
- **No variables at the absolute start or end** of the body text.
- **Numbered positional variables (`{{1}}`, `{{2}}`, etc.)** used throughout.
- **Exact Base URLs + `{{1}}` button URLs** pre-filled.
- **Complete Sample Data** included for Meta review.

---

## 📋 General Steps in YCloud Console

1. Open **[YCloud Dashboard](https://dashboard.ycloud.com/)** $\rightarrow$ **WhatsApp** $\rightarrow$ **Templates**.
2. Click **+ Create Template**.
3. Select **Language:** `English (IND)` (`en_IN`) for every template.
4. Copy & paste the exact values from each card below.
5. Provide the **Sample Values** when prompted.
6. Click **Submit**.

---

### 🔹 T1 · Booking Confirmation

- **Template Name:** `hivance_booking_confirmed_v1`
- **Category:** `Utility`
- **Language:** `English (IND)` (`en_IN`)
- **Header Type:** `Text` $\rightarrow$ `Booking confirmed`

**Body Text:** *(Copy & Paste)*
```text
Your appointment at {{1}} has been confirmed.

Booked for {{2}}
📅 {{3}}
🕐 {{4}}
💇 {{5}}
🔖 {{6}}

Please arrive 5 minutes early. To change anything, call {{7}} for support.
```

**Footer Text:** *(Copy & Paste)*
```text
Sent via Hivance for the salon you booked with.
```

**Button Setup:**
- **Type of Action:** `Call to Action` $\rightarrow$ `Visit Website`
- **Button Text:** `Manage booking`
- **URL Type:** `Dynamic`
- **Website URL:** `https://booking.hivance.app/m/{{1}}`

**Sample Variable Values for Meta:**
- Body `{{1}}`: `Sharma Hair Studio`
- Body `{{2}}`: `Rahul`
- Body `{{3}}`: `Saturday, 16 August 2026`
- Body `{{4}}`: `4:00 PM`
- Body `{{5}}`: `Haircut, Beard Trim`
- Body `{{6}}`: `HV-4K2P`
- Body `{{7}}`: `+91 94227 67020`
- Button `{{1}}`: `k3n8xq2m`

---

### 🔹 T2 · Booking Rescheduled

- **Template Name:** `hivance_booking_rescheduled_v1`
- **Category:** `Utility`
- **Language:** `English (IND)` (`en_IN`)
- **Header Type:** `Text` $\rightarrow$ `Booking moved`

**Body Text:** *(Copy & Paste)*
```text
Your appointment at {{1}} has been moved.

Earlier: {{2}}
Now:
📅 {{3}}
🕐 {{4}}
💇 {{5}}
🔖 {{6}}

If this time does not suit you, call {{7}} and we will find another slot.
```

**Footer Text:** *(Copy & Paste)*
```text
Sent via Hivance for the salon you booked with.
```

**Button Setup:**
- **Type of Action:** `Call to Action` $\rightarrow$ `Visit Website`
- **Button Text:** `Manage booking`
- **URL Type:** `Dynamic`
- **Website URL:** `https://booking.hivance.app/m/{{1}}`

**Sample Variable Values for Meta:**
- Body `{{1}}`: `Sharma Hair Studio`
- Body `{{2}}`: `Sat, 16 Aug, 4:00 PM`
- Body `{{3}}`: `Sunday, 17 August 2026`
- Body `{{4}}`: `11:00 AM`
- Body `{{5}}`: `Haircut, Beard Trim`
- Body `{{6}}`: `HV-4K2P`
- Body `{{7}}`: `+91 94227 67020`
- Button `{{1}}`: `k3n8xq2m`

---

### 🔹 T3 · Booking Cancelled

- **Template Name:** `hivance_booking_cancelled_v1`
- **Category:** `Utility`
- **Language:** `English (IND)` (`en_IN`)
- **Header Type:** `Text` $\rightarrow$ `Booking cancelled`

**Body Text:** *(Copy & Paste)*
```text
Your appointment at {{1}} has been cancelled.

Was booked for
📅 {{2}}
🕐 {{3}}
🔖 {{4}}

Nothing further is needed from you. To book again, call {{5}} anytime.
```

**Footer Text:** *(Copy & Paste)*
```text
Sent via Hivance for the salon you booked with.
```

**Button Setup:**
- **Type of Action:** `Call to Action` $\rightarrow$ `Visit Website`
- **Button Text:** `Book again`
- **URL Type:** `Dynamic`
- **Website URL:** `https://booking.hivance.app/{{1}}`

**Sample Variable Values for Meta:**
- Body `{{1}}`: `Sharma Hair Studio`
- Body `{{2}}`: `Saturday, 16 August 2026`
- Body `{{3}}`: `4:00 PM`
- Body `{{4}}`: `HV-4K2P`
- Body `{{5}}`: `+91 94227 67020`
- Button `{{1}}`: `sharma-studio`

---

### 🔹 T4 · Appointment Reminder

- **Template Name:** `hivance_booking_reminder_v1`
- **Category:** `Utility`
- **Language:** `English (IND)` (`en_IN`)
- **Header Type:** `Text` $\rightarrow$ `Appointment reminder`

**Body Text:** *(Copy & Paste)*
```text
Reminder from {{1}}: your appointment is {{2}}.

🕐 {{3}}
💇 {{4}}
🔖 {{5}}

If you cannot make it, please call {{6}} so the slot can be offered to someone else.
```

**Footer Text:** *(Copy & Paste)*
```text
Sent via Hivance for the salon you booked with.
```

**Button Setup:**
- **Type of Action:** `Call to Action` $\rightarrow$ `Visit Website`
- **Button Text:** `Manage booking`
- **URL Type:** `Dynamic`
- **Website URL:** `https://booking.hivance.app/m/{{1}}`

**Sample Variable Values for Meta:**
- Body `{{1}}`: `Sharma Hair Studio`
- Body `{{2}}`: `tomorrow`
- Body `{{3}}`: `4:00 PM`
- Body `{{4}}`: `Haircut, Beard Trim`
- Body `{{5}}`: `HV-4K2P`
- Body `{{6}}`: `+91 94227 67020`
- Button `{{1}}`: `k3n8xq2m`

---

### 🔹 T5 · Bill Summary / Receipt

- **Template Name:** `hivance_receipt_v1`
- **Category:** `Utility`
- **Language:** `English (IND)` (`en_IN`)
- **Header Type:** `Text` $\rightarrow$ `Bill summary`

**Body Text:** *(Copy & Paste)*
```text
Here is your bill summary from {{1}}.

Bill for {{2}}
💇 {{3}}
🧾 {{4}}
💰 Total: ₹{{5}} ({{6}})
📅 {{7}}

Thank you for your visit. For any questions regarding this bill, call {{8}} for support.
```

**Footer Text:** *(Copy & Paste)*
```text
Sent via Hivance for the salon you visited.
```

**Button Setup:**
- **Type of Action:** `Call to Action` $\rightarrow$ `Visit Website`
- **Button Text:** `View bill`
- **URL Type:** `Dynamic`
- **Website URL:** `https://booking.hivance.app/r/{{1}}`

**Sample Variable Values for Meta:**
- Body `{{1}}`: `Sharma Hair Studio`
- Body `{{2}}`: `Rahul`
- Body `{{3}}`: `Haircut, Beard Trim`
- Body `{{4}}`: `Subtotal ₹1,200 · Saved ₹200`
- Body `{{5}}`: `1,000`
- Body `{{6}}`: `Paid via UPI`
- Body `{{7}}`: `3 August 2026`
- Body `{{8}}`: `+91 94227 67020`
- Button `{{1}}`: `r7m2k9xq4p`

---

### 🔹 T6 · Bill Corrected

- **Template Name:** `hivance_bill_corrected_v1`
- **Category:** `Utility`
- **Language:** `English (IND)` (`en_IN`)
- **Header Type:** `Text` $\rightarrow$ `Bill corrected`

**Body Text:** *(Copy & Paste)*
```text
Your bill at {{1}} has been corrected.

Updated total: ₹{{2}}
📅 Original bill dated {{3}}

If this does not match what you paid, call {{4}} and it will be sorted out.
```

**Footer Text:** *(Copy & Paste)*
```text
Sent via Hivance for the salon you visited.
```

**Button Setup:**
- **Type of Action:** `Call to Action` $\rightarrow$ `Visit Website`
- **Button Text:** `View bill`
- **URL Type:** `Dynamic`
- **Website URL:** `https://bill.hivance.app/r/{{1}}`

**Sample Variable Values for Meta:**
- Body `{{1}}`: `Sharma Hair Studio`
- Body `{{2}}`: `1,100`
- Body `{{3}}`: `3 August 2026`
- Body `{{4}}`: `+91 94227 67020`
- Button `{{1}}`: `r7m2k9xq4p`

---

### 🔹 T7 · Bill Cancelled / Voided

- **Template Name:** `hivance_bill_cancelled_v1`
- **Category:** `Utility`
- **Language:** `English (IND)` (`en_IN`)
- **Header Type:** `Text` $\rightarrow$ `Bill cancelled`

**Body Text:** *(Copy & Paste)*
```text
A bill at {{1}} has been cancelled.

Cancelled amount: ₹{{2}}
📅 Original bill dated {{3}}

This bill is no longer payable. If you have already paid it, call {{4}} about the refund.
```

**Footer Text:** *(Copy & Paste)*
```text
Sent via Hivance for the salon you visited.
```

**Button Setup:**
- **Type of Action:** `Call to Action` $\rightarrow$ `Visit Website`
- **Button Text:** `View bill`
- **URL Type:** `Dynamic`
- **Website URL:** `https://bill.hivance.app/r/{{1}}`

**Sample Variable Values for Meta:**
- Body `{{1}}`: `Sharma Hair Studio`
- Body `{{2}}`: `1,000`
- Body `{{3}}`: `3 August 2026`
- Body `{{4}}`: `+91 94227 67020`
- Button `{{1}}`: `r7m2k9xq4p`

---

### 🔹 T8 · Refund Issued

- **Template Name:** `hivance_refund_issued_v1`
- **Category:** `Utility`
- **Language:** `English (IND)` (`en_IN`)
- **Header Type:** `Text` $\rightarrow$ `Refund issued`

**Body Text:** *(Copy & Paste)*
```text
A refund has been issued at {{1}}.

Refund amount: ₹{{2}}
📅 Against bill dated {{3}}

Bank refunds usually take 3-5 working days. Questions? Call {{4}} for assistance.
```

**Footer Text:** *(Copy & Paste)*
```text
Sent via Hivance for the salon you visited.
```

**Button Setup:**
- **Type of Action:** `Call to Action` $\rightarrow$ `Visit Website`
- **Button Text:** `View bill`
- **URL Type:** `Dynamic`
- **Website URL:** `https://bill.hivance.app/r/{{1}}`

**Sample Variable Values for Meta:**
- Body `{{1}}`: `Sharma Hair Studio`
- Body `{{2}}`: `500`
- Body `{{3}}`: `3 August 2026`
- Body `{{4}}`: `+91 94227 67020`
- Button `{{1}}`: `r7m2k9xq4p`

---

### 🔹 T9 · Promotional Salon Offer

- **Template Name:** `hivance_salon_offer_v1`
- **Category:** `Marketing` *(Must select Marketing!)*
- **Language:** `English (IND)` (`en_IN`)
- **Header Type:** `Text` $\rightarrow$ `Special offer`

**Body Text:** *(Copy & Paste)*
```text
Hello {{1}},

{{2}} is offering {{3}} on your next visit.

⏳ Valid until {{4}}

To book, tap below or call {{5}} today.
```

**Footer Text:** *(Copy & Paste)*
```text
T&C apply. You can stop promotional messages any time.
```

**Buttons Setup:**
- **Button 1 (CTA):** `Visit Website` $\rightarrow$ Label: `Book now` | URL Type: `Dynamic` | Website URL: `https://booking.hivance.app/{{1}}`
- **Button 2 (Quick Reply):** `Quick Reply` $\rightarrow$ Label: `Stop`

**Sample Variable Values for Meta:**
- Body `{{1}}`: `Rahul`
- Body `{{2}}`: `Texture Salon`
- Body `{{3}}`: `20% off`
- Body `{{4}}`: `31 August 2026`
- Body `{{5}}`: `+91 9876543210`
- Button 1 `{{1}}`: `texture-salon`

---

## ⚡ What to do after submitting:
As soon as you submit these in YCloud, Meta's AI will review them (usually within 5-15 minutes). Once they show as **Active**, let me know and we will connect them in your app's codebase! 