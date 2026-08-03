import { NextResponse } from 'next/server';

import { getManagedBooking } from '@/lib/manage';
import { getAvailability, getDayStatus } from '@/lib/salon';
import { manageAvailabilityRequestSchema } from '@/lib/schemas';

export const dynamic = 'force-dynamic';

/**
 * POST /api/manage/availability — open slots for a day, for the reschedule picker.
 *
 * Separate from /api/availability rather than reusing it, for one reason worth being explicit
 * about: that endpoint takes `slug` + `branchId` from the client, which is correct when someone
 * is browsing a public salon page. Here the branch must come from the TOKEN — otherwise a
 * manage link for salon A could be used to enumerate salon B's availability, and the token's
 * whole value is that it scopes access to exactly one booking.
 *
 * The duration is likewise taken from the existing appointment, not the request. Rescheduling
 * changes WHEN, never WHAT, so a client-supplied duration could only be used to make a slot
 * look free that isn't.
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 });
  }

  const parsed = manageAvailabilityRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'invalid request' }, { status: 400 });
  }

  const { token, date } = parsed.data;

  const booking = await getManagedBooking(token);
  if (!booking) {
    return NextResponse.json(
      { error: 'This link has expired.', code: 'INVALID_TOKEN' },
      { status: 404 }
    );
  }

  // Don't offer times for a booking that can no longer be moved. Without this the picker
  // would happily load slots and then have every submission refused by the RPC.
  if (!booking.can_reschedule) {
    return NextResponse.json(
      {
        error: booking.cutoff_passed
          ? "It's too close to your appointment to change it online."
          : 'This booking cannot be changed online.',
        code: booking.cutoff_passed ? 'CUTOFF_PASSED' : 'NOT_PERMITTED',
      },
      { status: 403 }
    );
  }

  const duration = booking.total_duration_minutes ?? null;

  const [slots, dayStatus] = await Promise.all([
    getAvailability(booking.branch_id, date, duration),
    getDayStatus(booking.branch_id, date),
  ]);

  return NextResponse.json(
    {
      // Only bookable times reach the client. The full grid (with booked_count/capacity) is
      // operational detail about how busy the salon is, and a customer choosing a time has no
      // use for it — same reduction the public booking flow applies.
      slots: slots.filter((s) => s.is_available).map((s) => ({ slot_time: s.slot_time })),
      dayStatus,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
