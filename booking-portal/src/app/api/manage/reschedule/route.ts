import { NextResponse } from 'next/server';

import { customerReschedule } from '@/lib/manage';
import { manageRescheduleRequestSchema } from '@/lib/schemas';

export const dynamic = 'force-dynamic';

/**
 * POST /api/manage/reschedule — the customer moves their own booking.
 *
 * Trust model: the manage token IS the authorisation, and it is the only one accepted here.
 * There is no appointment id in the request, so a caller cannot aim this at a different
 * booking; customer_reschedule_booking() resolves the token to a row itself.
 *
 * Nothing about the branch's rules is decided in this file. The RPC re-checks the cutoff, the
 * minimum notice, the booking horizon, closures and capacity — all under the same advisory lock
 * create_booking() takes, so a customer moving into the last chair serialises against a staff
 * member booking it. The page's `can_reschedule` flag is for rendering only; a page left open
 * past the cutoff still has a live button, and this is where that gets refused.
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 });
  }

  const parsed = manageRescheduleRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'invalid request' }, { status: 400 });
  }

  const { token, date, startTime } = parsed.data;

  const result = await customerReschedule(token, date, startTime);

  if (!result.ok) {
    // Genuine business refusals (slot taken, cutoff passed, salon closed) are the common case
    // here, not faults. 409 for the ones a different choice would fix, 403 for policy, so the
    // client can tell "pick another time" from "call the salon".
    const status =
      result.code === 'SLOT_UNAVAILABLE'
        ? 409
        : result.code === 'INVALID_TOKEN'
          ? 404
          : result.code === 'NOT_PERMITTED' || result.code === 'CUTOFF_PASSED'
            ? 403
            : result.code === 'SERVER_ERROR' || result.code === 'MALFORMED_RESPONSE'
              ? 500
              : 400;

    return NextResponse.json(
      { error: result.message ?? 'Could not change this booking.', code: result.code },
      { status }
    );
  }

  return NextResponse.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
}
