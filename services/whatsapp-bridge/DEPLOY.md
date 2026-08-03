# Deploying the WhatsApp bridge

## Read this first — the next deploy is a breaking one

Two changes must land together or messaging stops working:

1. **`INTERNAL_SERVICE_KEY` is now required.** The service refuses to boot without it, and
   the old hardcoded fallback (`salonos-internal-bridge-key`) is gone from both sides. The
   same value must be set on the bridge **and** on the booking portal.
2. **`/send` and `/campaign/send` now authenticate every request.** Callers that sent no
   `Authorization` header will get 401. The hub was updated to route every call through
   `bridgePost()` in `src/services/whatsappService.ts`, so deploy the hub together with
   this service.

Migration `010_wallet_and_unread_rpcs.sql` must be applied **before** this deploy — the
wallet debit path calls `decrement_message_wallet()` and will fail closed (no message sent)
if the function does not exist.

## Order of operations

```
1. psql < salon-erp-base/docs/migrations/010_wallet_and_unread_rpcs.sql
2. Set INTERNAL_SERVICE_KEY on the bridge   (Render dashboard)
3. Set INTERNAL_SERVICE_KEY on the portal   (same value, Vercel/host env)
4. Deploy the bridge
5. Deploy the hub (ERP) and the booking portal
6. Smoke test: take one real booking end to end, confirm the WhatsApp arrives
```

Generate the key with:

```sh
openssl rand -hex 32
```

## Environment variables

| Variable | Required | Notes |
|---|---|---|
| `SUPABASE_URL` | yes | Boot fails without it. |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | Root-equivalent. Server-only, never in a client bundle. |
| `INTERNAL_SERVICE_KEY` | yes | ≥32 chars. Shared with the booking portal only. No default. |
| `YCLOUD_API_KEY` | yes in prod | If unset, sends are **mocked** and log a warning — fine locally, silent failure in production. |
| `YCLOUD_WABA_NUMBER` | yes in prod | The sending WhatsApp number. |
| `GEMINI_API_KEY` | for AI replies | Only used by `aiService`. |
| `CRON_TRIGGER_KEY` | for reminders | ≥32 chars, distinct from `INTERNAL_SERVICE_KEY`. Without it `/run-reminders` returns 503 and appointment reminders only fire while an instance happens to be warm. |
| `PORT` | no | Defaults to 3001; Render sets this. |

## Appointment reminders (migration 012)

`claim_due_reminders()` decides who is due; this service sends. Two things trigger a batch:

1. **An in-process interval**, every 15 minutes — free, but only while the instance is awake.
2. **`POST /api/whatsapp/run-reminders`** with header `X-Cron-Key: <CRON_TRIGGER_KEY>`.

The second one is not optional on the free tier. Render sleeps an idle instance and the
interval dies with it — which happens overnight, when the salon is closed and nothing else
is calling us, and that is exactly when the next day's reminders come due. Point any external
scheduler (cron-job.org, GitHub Actions, a Render Cron Job) at the endpoint every 15–30
minutes:

```sh
curl -X POST https://<bridge-host>/api/whatsapp/run-reminders \
     -H "X-Cron-Key: $CRON_TRIGGER_KEY"
```

It is idempotent and cheap to over-call: the claim is atomic, so a redundant hit finds
nothing left to take and returns `{"claimed":0}`. Note the request also wakes a sleeping
instance, which is part of why it works.

Why a separate key rather than `INTERNAL_SERVICE_KEY`: the portal's path mandates a fresh
`X-Timestamp` for replay protection, which a generic cron service cannot compute. Splitting
the credential also bounds the damage if it leaks — the endpoint takes no caller input, so
the only thing it can do is dispatch reminders that were already due.

Per-branch controls: `reminder_lead_hours` (0 disables) and the existing
`branch_whatsapp_settings.enable_booking_messages`. Reminders are **at-most-once** —
`reminder_sent_at` is stamped before dispatch, because a duplicate costs the salon a wallet
debit and annoys their customer, while a missed one is a customer who may still turn up.

## How the two auth paths differ

**Path 1 — staff (hub).** `Authorization: Bearer <supabase access token>`, verified against
Supabase's JWKS (ES256). The branch comes from the token's `app_metadata.branch_id`. A
staff caller can never name a different branch, and if it passes a `conversationId` the
bridge checks that conversation belongs to the token's branch.

**Path 2 — booking portal.** `X-Internal-Service-Key` plus a mandatory `X-Timestamp`
(5-minute window). Restricted to `booking_confirmation` and `booking_cancellation`.

The portal must send `appointmentId`, and must **not** send `branchId` or `to`: the bridge
reads the branch and the recipient phone from the appointment row. This is the key design
point — a shared secret vouches for *the caller*, not for the contents of its request, so
anything security-relevant is looked up rather than accepted. A leaked key can therefore
only re-send a confirmation for a booking that genuinely exists, to the number that made
it, billed to the salon that owns it.

## What is still open

- **`/webhook` is unauthenticated and unsigned.** YCloud's signature scheme has not been
  confirmed, so nothing is verified yet. The reachable damage was reduced (unknown senders
  no longer trigger AI replies, opt-out confirmations only send for numbers on file, inbound
  text is length-capped) but a forged POST can still write message rows and flip
  `accepts_marketing` for a number that is on file. Verify `X-Signature` when the scheme is
  confirmed.
- **The reminder scheduler is a no-op.** `getUpcomingAppointments()` returns `[]` by design
  for now; `initScheduler()` runs hourly and does nothing.
- **Rate limits are per-process, in memory.** They reset on deploy and are not shared
  across instances. The wallet debit in Postgres is the real spend bound.

## Tests

```sh
npm test
```

`test/security.test.js` covers the authorisation holes that were fixed: the `messageType`
allow-list bypass, body-supplied branch and recipient, the optional replay window, the
retired fallback key, and the wallet refund on provider failure. Each test asserts the
specific request that used to succeed now fails.
