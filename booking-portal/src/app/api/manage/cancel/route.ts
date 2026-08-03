import { NextResponse } from 'next/server';

import { customerCancel } from '@/lib/manage';
import { manageCancelRequestSchema } from '@/lib/schemas';

export const dynamic = 'force-dynamic';

/**
 * POST /api/manage/cancel — the customer cancels their own booking.
 *
 * Same trust model as reschedule: the token is the only authorisation, and no appointment id is
 * accepted from the client.
 *
 * Refused unless the branch has set allow_customer_cancellation, which defaults FALSE. That
 * default is the point — for a salon running near capacity a self-serve cancel button is a
 * revenue decision, so a salon that has never considered it does not silently acquire one. The
 * page hides the button in that case; this refuses it regardless, because the page is not a
 * trust boundary.
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 });
  }

  const parsed = manageCancelRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'invalid request' }, { status: 400 });
  }

  const { token, reason } = parsed.data;

  const result = await customerCancel(token, reason?.trim() || null);

  if (!result.ok) {
    const status =
      result.code === 'INVALID_TOKEN'
        ? 404
        : result.code === 'NOT_PERMITTED' || result.code === 'CUTOFF_PASSED'
          ? 403
          : result.code === 'SERVER_ERROR' || result.code === 'MALFORMED_RESPONSE'
            ? 500
            : 400;

    return NextResponse.json(
      { error: result.message ?? 'Could not cancel this booking.', code: result.code },
      { status }
    );
  }

  return NextResponse.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
}
