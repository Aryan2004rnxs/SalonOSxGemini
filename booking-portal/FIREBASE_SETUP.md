# Firebase Setup — Customer Phone Verification

A complete walkthrough for creating the **second** Firebase project, used only for salon
customers. Roughly 20 minutes.

---

## Why a second project (read this first)

Your staff app uses Firebase project **`salonos-500214`**. Its auth-bridge does this to
any phone that verifies against that project:

```js
// services/auth-bridge/index.js
await supabase.auth.admin.createUser({ phone, phone_confirm: true });
await supabase.from('users').upsert({ id, phone_number, full_name: 'New User' });
```

And `salon-erp-base/src/App.tsx` routes a user with no membership to **`OrgSetupPage`** —
the "create your salon" wizard.

So if customers verified against the staff project, **every customer who books a haircut
could create a salon organisation inside your ERP.** That is privilege escalation, not
just untidy data.

Two projects make the separation **structural**: `verifyIdToken()` checks the token's
issuer against its own project and rejects anything else. No forgotten `if` can bridge
them. `src/lib/firebase-admin.ts` also refuses to boot if it detects the staff project ID.

| | Staff (`salonos-500214`) | Customers (`hivance-bookings`) |
|---|---|---|
| Who | Owners, managers, stylists | People booking haircuts |
| Becomes a Supabase auth user | **Yes** | **No — never** |
| Identity lives in | `public.users` + `memberships` | `public.customers` |
| Population | Hundreds | Tens of thousands |
| Can reach `hub.hivance.app` | Yes | **No** |

Firebase here is a **verification oracle** — "is this person holding this SIM?" — not an
identity provider. We verify the token, read the phone number, and discard the token.

---

## Step 1 — Create the project

1. Go to <https://console.firebase.google.com>
2. **Add project**
3. Name: `hivance-bookings`
4. Google Analytics: **disable** (no use here, and it adds a data-processing dependency)
5. **Create project**

> Note the project ID Firebase assigns — if `hivance-bookings` is taken it becomes
> something like `hivance-bookings-a1b2c`. Use the actual ID everywhere below.

---

## Step 2 — Enable Phone sign-in

1. **Build → Authentication → Get started**
2. **Sign-in method** tab → **Phone** → **Enable** → **Save**

Nothing else needs enabling. Do not add Email/Password or Google — customers have exactly
one way in, and a smaller surface is easier to reason about.

---

## Step 3 — Authorise your domains

**Authentication → Settings → Authorized domains**

`localhost` is present by default. Add:

```
booking.hivance.app
```

Also add your Vercel preview domain so PR previews work. Vercel preview URLs are
per-deployment, so add the wildcard-capable root:

```
vercel.app
```

> If you would rather not authorise all of `vercel.app`, add each preview domain manually
> when you need it. Phone auth fails with `auth/captcha-check-failed` or
> `auth/unauthorized-domain` on an unlisted domain — that error means this step.

---

## Step 4 — Register a Web app

1. **Project settings** (gear icon) → **General**
2. Under *Your apps*, click the **Web** icon (`</>`)
3. Nickname: `booking-portal`
4. **Do not** tick Firebase Hosting — the portal deploys to Vercel
5. **Register app**

Copy the config values shown. You need four:

```js
apiKey:     "AIza..."                              → NEXT_PUBLIC_FIREBASE_API_KEY
authDomain: "hivance-bookings.firebaseapp.com"     → NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN
projectId:  "hivance-bookings"                     → NEXT_PUBLIC_FIREBASE_PROJECT_ID
appId:      "1:123456789:web:abc123"               → NEXT_PUBLIC_FIREBASE_APP_ID
```

These are **public identifiers, not secrets.** They ship in the browser bundle by design —
access is controlled by the authorised domains above, App Check, and Security Rules. That
is why they carry the `NEXT_PUBLIC_` prefix.

---

## Step 5 — Create the Admin service account

This one **is** a secret. It lets the server verify tokens.

1. **Project settings → Service accounts**
2. **Generate new private key** → **Generate key**
3. A JSON file downloads. Treat it like a password: never commit it.

Convert it to base64 — Vercel's env UI mangles multi-line values, and the private key
contains newlines:

**macOS / Linux**
```bash
base64 -w0 hivance-bookings-firebase-adminsdk-xxxxx.json > admin-b64.txt
```

**Windows (PowerShell)**
```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("hivance-bookings-firebase-adminsdk-xxxxx.json")) | Set-Content admin-b64.txt
```

The contents of `admin-b64.txt` become `FIREBASE_ADMIN_CREDENTIALS`.

> `firebase-admin.ts` accepts raw JSON too, so if you are only running locally you can
> paste the single-line JSON directly. Base64 is safer for anything shared.

Delete the JSON file and `admin-b64.txt` once the value is stored.

---

## Step 6 — Enable App Check (recommended)

Customer traffic is anonymous and high-volume, which makes SMS quota abuse a real risk.
App Check adds bot attestation on top of reCAPTCHA.

1. **Build → App Check → Get started**
2. Select the `booking-portal` web app
3. Provider: **reCAPTCHA Enterprise** or **reCAPTCHA v3** → register
4. Leave **enforcement off** initially, watch the metrics for a few days, then enforce

Enforcing too early can block real customers, so the "monitor first" order matters.

---

## Step 7 — Set the billing plan

Phone Auth needs the **Blaze** (pay-as-you-go) plan beyond a small free allowance.

1. Bottom-left → **Upgrade** → Blaze
2. **Set a budget alert** — this is the important part. Billing → Budgets & alerts →
   create one at, say, ₹2,000/month so a spike in SMS costs reaches you as an email
   rather than a surprise invoice.

Rough sizing: 50 salons × 20 bookings/day is ~30,000 verifications/month. **Verify current
Firebase Phone Auth pricing before launch** — it has changed before, and the free tier is
per-project per-month. The 30-day remembered-verification cookie is what keeps this cost
down: a returning customer costs nothing.

---

## Step 8 — Generate the cookie secret

```bash
openssl rand -hex 32
```

That value becomes `PHONE_SESSION_SECRET`. It signs the 30-day verification cookie.
Rotating it just makes everyone verify once more, so rotate freely if you ever suspect a
leak.

---

## Step 9 — Fill in your environment

```bash
cd booking-portal
cp .env.example .env.local
```

Complete these:

| Variable | Where it comes from |
|---|---|
| `SUPABASE_URL` | Supabase → Settings → API |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Settings → API → service_role |
| `PHONE_SESSION_SECRET` | Step 8 |
| `NEXT_PUBLIC_FIREBASE_API_KEY` | Step 4 |
| `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` | Step 4 |
| `NEXT_PUBLIC_FIREBASE_PROJECT_ID` | Step 4 |
| `NEXT_PUBLIC_FIREBASE_APP_ID` | Step 4 |
| `FIREBASE_ADMIN_CREDENTIALS` | Step 5 (base64) |
| `WHATSAPP_BRIDGE_URL` | Optional — confirmations only |

---

## Step 10 — Test locally

```bash
npm install
npm run dev
# → http://localhost:3100/rockys-salon
```

Walk the flow: pick a service → pick a time → **Book now** → enter your real mobile → you
should receive an SMS within seconds.

### Then test the 30-day cookie

Complete one booking, then reload the page and start another. The sheet should open saying
**"Welcome back"** with your number pre-filled and marked **· verified** — no SMS, one tap
to book. That is the returning-customer path working.

To test as a new customer again, clear the `hv_phone` cookie (DevTools → Application →
Cookies) or use a private window.

### Test numbers, to avoid burning SMS quota

**Authentication → Sign-in method → Phone → Phone numbers for testing**

Add e.g. `+91 9876543210` with code `123456`. That pair verifies without sending an SMS —
ideal for repeated local testing and for CI.

---

## Troubleshooting

| Symptom | Cause |
|---|---|
| `auth/unauthorized-domain` | Domain missing from Step 3 |
| `auth/captcha-check-failed` | Domain not authorised, or reCAPTCHA blocked by an ad-blocker |
| `auth/invalid-app-credential` | `NEXT_PUBLIC_FIREBASE_API_KEY` wrong or from the other project |
| `auth/quota-exceeded` | SMS limit hit — use test numbers, or check billing |
| `auth/too-many-requests` | Firebase rate-limited that number. Wait, or use a test number |
| Server: `FATAL: booking portal is configured with the STAFF Firebase project` | `FIREBASE_ADMIN_CREDENTIALS` is the staff service account. Use the new project's |
| Server: `FIREBASE_ADMIN_CREDENTIALS is neither valid JSON nor base64` | Value truncated on paste — re-copy the base64 in full |
| Server: `PHONE_SESSION_SECRET must be at least 32 characters` | Step 8 not done |
| "Welcome back" never appears | Cookie blocked. In production it needs HTTPS (`secure` flag) |

---

## What this replaced, and why

The first implementation sent OTPs over **WhatsApp**, via the existing bridge. That was
wrong for one decisive reason:

```js
// services/whatsapp-bridge/controllers/whatsappController.js:113
const hasCredit = await db.deductWalletCredit(branchId, 1);
if (!hasCredit) return res.status(402).json({ error: 'Insufficient message wallet balance.' });
```

Every OTP — including retries — consumed a credit from the salon's **marketing** wallet
(`branches.message_wallet_balance`, default 300). At ~20 bookings/day that wallet empties
in under a week, and once empty **customers simply cannot book**. Phone verification would
have been gated behind a salon's marketing budget.

WhatsApp is still used for the booking **confirmation**, which is a nice-to-have and
degrades gracefully when credits run out.

The Firebase approach is also cryptographically stronger: the phone number is attested by
Google in a signed token, rather than "we found a matching hash in our own table."
