# Deployment — booking.hivance.app

Vercel + GitHub Actions. Roughly 30 minutes end to end.

Prerequisites: migrations 001 → 003a applied, and `FIREBASE_SETUP.md` completed.

--- 

## Architecture

```
hivance.app              → Landing        (Vercel, static)
hub.hivance.app          → Staff PWA      (Firebase Hosting, Vite)
booking.hivance.app      → This portal    (Vercel, Next.js)  ★
```

The portal is **server-rendered**. The browser never receives a Supabase key; every query
runs in a Server Component or Route Handler using the service role. That is what let
migration 002d revoke all anonymous database access.

---

## Step 1 — Create the Vercel project

1. <https://vercel.com/new> → import your GitHub repo
2. ⚠️ **Root Directory: `booking-portal`** — this is the step people miss. The repo is a
   monorepo; without it Vercel builds the wrong thing.
3. Framework: **Next.js** (auto-detected)
4. Leave build settings alone — `vercel.json` handles them
5. **Do not deploy yet.** Add environment variables first, or the build fails on missing
   secrets.

---

## Step 2 — Environment variables

**Project → Settings → Environment Variables.** Add each to **Production, Preview, and
Development**.

| Variable | Secret? | Value |
|---|---|---|
| `SUPABASE_URL` | No | `https://xxx.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | **Yes** | Supabase → Settings → API → service_role |
| `PHONE_SESSION_SECRET` | **Yes** | `openssl rand -hex 32` |
| `FIREBASE_ADMIN_CREDENTIALS` | **Yes** | base64 service-account JSON |
| `NEXT_PUBLIC_FIREBASE_API_KEY` | No | Firebase web config |
| `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` | No | `hivance-bookings.firebaseapp.com` |
| `NEXT_PUBLIC_FIREBASE_PROJECT_ID` | No | `hivance-bookings` |
| `NEXT_PUBLIC_FIREBASE_APP_ID` | No | `1:123...:web:abc` |
| `NEXT_PUBLIC_RECAPTCHA_SITE_KEY` | No | Firebase Console → App Check → reCAPTCHA v3 |
| `WHATSAPP_BRIDGE_URL` | No | `https://...run.app/api/whatsapp` |
| `NEXT_PUBLIC_SITE_URL` | No | `https://booking.hivance.app` |

> **Only the `NEXT_PUBLIC_*` values above may carry that prefix.** Anything
> prefixed `NEXT_PUBLIC_` is inlined into the browser bundle. `supabase-server.ts` throws
> at startup if it finds the service key under such a name, and CI greps the built bundle
> for the secret names as a second check.

---

## Step 3 — Custom domain

1. **Project → Settings → Domains → Add** → `booking.hivance.app`
2. Vercel shows a DNS record. At your DNS provider add:

```
Type: CNAME
Name: booking
Value: cname.vercel-dns.com
TTL:   3600
```

3. Wait for propagation (usually minutes). Vercel provisions TLS automatically.

Verify:
```bash
dig +short booking.hivance.app
curl -sI https://booking.hivance.app | head -3
```

---

## Step 4 — GitHub Actions

### 4a. Get the Vercel IDs

```bash
npm i -g vercel
cd booking-portal
vercel link          # select the project you created in Step 1
cat .vercel/project.json
```

```json
{ "orgId": "team_xxxxx", "projectId": "prj_xxxxx" }
```

### 4b. Create a Vercel token

<https://vercel.com/account/tokens> → **Create** → scope it to this project, not your whole
account.

### 4c. Add repository secrets

**GitHub repo → Settings → Secrets and variables → Actions → New repository secret**

| Secret | Value |
|---|---|
| `VERCEL_TOKEN` | from 4b |
| `VERCEL_ORG_ID` | `orgId` from 4a |
| `VERCEL_PROJECT_ID` | `projectId` from 4a |

### 4d. Disable Vercel's own Git deploys

Otherwise every push deploys twice — once by Vercel, once by the workflow.

**Project → Settings → Git → Ignored Build Step**, set to:

```bash
exit 0
```

This makes Vercel skip its automatic builds and defer to the workflow, which is the one
that runs the verification gate.

---

## Step 5 — First deploy

```bash
git add booking-portal .github/workflows/booking-portal.yml
git commit -m "feat: booking portal with Firebase phone verification"
git push origin main
```

Watch **GitHub → Actions → Booking Portal**.

The workflow (`.github/workflows/booking-portal.yml`):

```
verify  ── npm ci
        ── audit production deps (must be 0)
        ── tsc --noEmit
        ── eslint
        ── next build
        └─ grep built bundle for leaked secret names
              │
      ┌───────┴────────┐
   preview          production
  (on PR)         (on push to main)
      │                 │
  URL commented    deploy + smoke test / and /rockys-salon
   on the PR
```

`verify` is a hard gate — nothing deploys unless it passes. It also builds with
**placeholder** env values on purpose: if the build needs a real secret, something is being
read at module scope that should be read per-request.

Only `booking-portal/**` changes trigger it, so editing `salon-erp-base` or the migrations
does not redeploy the portal.

---

## Step 6 — Verify production

```bash
curl -sI https://booking.hivance.app | head -3            # 200
curl -s https://booking.hivance.app/rockys-salon | grep -o "Rocky's Salon"
```

Then on a real phone:

1. Open `https://booking.hivance.app/rockys-salon`
2. Pick a service and a time → **Book now**
3. Enter your number → receive the SMS → confirm
4. Check the appointment landed:

```sql
SELECT reference_code, customer_phone, appointment_date, start_time, status, source
  FROM appointments ORDER BY created_at DESC LIMIT 1;
```

5. **Reload and book again** — the sheet should say "Welcome back" with your number
   pre-filled and verified. No SMS. That confirms the cookie works over HTTPS.

---

## Step 7 — Redirect legacy links

Customers already have `hub.hivance.app/book/<uuid>` links from WhatsApp.
`BookingPortalRedirect.tsx` in the staff app handles them, but it needs to know where to go:

Add to the **staff app's** environment (Firebase Hosting config or its `.env`):

```
VITE_BOOKING_PORTAL_URL=https://booking.hivance.app
```

And to the **WhatsApp bridge** (Cloud Run env), so new AI replies use the new URLs:

```
BOOKING_PORTAL_URL=https://booking.hivance.app
```

---

## Rollback

```bash
# Fastest: Vercel dashboard → Deployments → pick the last good one → Promote to Production
# Or:
vercel rollback --token=$VERCEL_TOKEN
```

Rolling back the portal does not affect the database. Migrations are separate and are not
run by this workflow — deliberately, since an automated migration on every push is a good
way to lose data.

---

## Operating notes

**Region.** `vercel.json` pins `bom1` (Mumbai), so server functions run close to both your
customers and your Supabase project. Moving Supabase regions without moving this adds a
round trip to every request.

**Cold starts.** Route Handlers are serverless and may cold-start after idle. The salon page
is a Server Component with real content on first paint, so the perceived effect is small.

**Secrets rotation.** Rotating `PHONE_SESSION_SECRET` invalidates every remembered
verification — customers verify once more, nothing breaks. Rotating
`SUPABASE_SERVICE_ROLE_KEY` requires updating it here **and** in the auth-bridge and
whatsapp-bridge, which share it.

**Monitoring worth adding.** Vercel logs surface `[getSalonBySlug] rpc failed` and
`[verifyPhoneToken] rejected` lines. A repeated `token verification failed` is either a
misconfigured project or someone probing the endpoint.

---

## Checklist

- [ ] Migrations 001 → 003a applied
- [ ] Firebase project `hivance-bookings` created, Phone sign-in enabled
- [ ] `booking.hivance.app` + `vercel.app` in Firebase authorised domains
- [ ] App Check registered (monitor mode)
- [ ] Blaze plan + budget alert set
- [ ] Vercel project created with **Root Directory `booking-portal`**
- [ ] All 11 env vars set for Production, Preview, Development
- [ ] Custom domain + CNAME resolving
- [ ] Three GitHub secrets added
- [ ] Vercel Ignored Build Step = `exit 0`
- [ ] Workflow green; production smoke test passing
- [ ] Real booking completed on a real phone
- [ ] "Welcome back" path confirmed on second visit
- [ ] `VITE_BOOKING_PORTAL_URL` set in staff app
- [ ] `BOOKING_PORTAL_URL` set in WhatsApp bridge
- [ ] At least one salon `PUBLISHED` with locality, city, and a service menu
