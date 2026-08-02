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
| `PORT` | no | Defaults to 3001; Render sets this. |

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
