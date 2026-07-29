import { NextResponse } from 'next/server';

import { availabilityRequestSchema } from '@/lib/schemas';
import { getAvailability, getDayStatus, getSalonBySlug } from '@/lib/salon';

export const dynamic = 'force-dynamic';

/**
 * POST /api/availability
 *
 * Returns bookable slots for one date, plus a day-status explaining an empty result.
 *
 * The branchId in the body is verified to belong to the slug before use — otherwise a
 * caller could pass any branch UUID and read another salon's availability. The slug is
 * the authorization anchor, since only published salons resolve.
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 });
  }

  const parsed = availabilityRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid request', details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const { slug, branchId, date, durationMinutes } = parsed.data;

  const salon = await getSalonBySlug(slug);
  if (!salon) {
    return NextResponse.json({ error: 'salon not found' }, { status: 404 });
  }

  // The requested branch must be one this slug actually exposes.
  const branchBelongs = salon.branches.some((b) => b.branch_id === branchId);
  if (!branchBelongs) {
    return NextResponse.json({ error: 'branch does not belong to this salon' }, { status: 403 });
  }

  const [slots, dayStatus] = await Promise.all([
    getAvailability(branchId, date, durationMinutes ?? null),
    getDayStatus(branchId, date),
  ]);

  return NextResponse.json(
    {
      date,
      slots: slots.map((s) => ({
        time: s.slot_time,
        endTime: s.slot_end_time,
        available: s.is_available,
        reason: s.unavailable_reason,
        // Remaining capacity is useful for "only 1 slot left" nudges. It reveals nothing
        // about who booked — just a count.
        remaining: Math.max(0, s.capacity - s.booked_count),
      })),
      dayStatus,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
