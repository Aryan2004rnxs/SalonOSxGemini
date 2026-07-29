import 'server-only';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';

/**
 * Server-only Supabase client, using the SERVICE ROLE key.
 *
 * ============================================================================
 * WHY THE SERVICE ROLE, AND WHY THIS IS THE SECURE CHOICE
 * ============================================================================
 * The old booking page ran in the browser with the anon key. To let anonymous
 * customers read availability, RLS had to be opened up with
 * `USING (true)` on `appointments` — which meant anyone holding the anon key
 * (it ships in the JS bundle by design) could dump every salon's customer names
 * and phone numbers. Migration 002d revoked all anon access to close that.
 *
 * This portal inverts the model. Every database call happens on the server, and
 * the browser never receives a Supabase key at all. The service role bypasses
 * RLS, so instead of relying on row policies we rely on:
 *
 *   1. The `import 'server-only'` directive above — a build error if any of this
 *      is ever imported into a Client Component.
 *   2. No NEXT_PUBLIC_ prefix on the key, so Next.js cannot inline it.
 *   3. Narrow RPCs (get_public_salon_by_slug, get_branch_availability, …) that
 *      return only publishable fields. No endpoint returns another customer's
 *      data, and no endpoint accepts a table name or arbitrary filter.
 *   4. Explicit validation in every Route Handler before any call.
 *
 * The threat model shifts from "can a hostile client craft a query" (it cannot
 * — there is no client-side database access) to "is each server endpoint
 * correct", which is a far smaller surface to audit.
 * ============================================================================
 */

const supabaseUrl = process.env.SUPABASE_URL;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Fail loudly at module load rather than on the first customer request.
if (!supabaseUrl) {
  throw new Error('SUPABASE_URL is not set. See .env.example.');
}
if (!serviceRoleKey) {
  throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set. See .env.example.');
}

// Guard against the single worst configuration mistake: pasting the service role
// key into a NEXT_PUBLIC_ var, which would ship it to every browser.
if (process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error(
    'FATAL: NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY is set. The service role key must ' +
      'never be exposed to the browser. Remove that variable.'
  );
}

let cached: SupabaseClient | null = null;

export function getServiceClient(): SupabaseClient {
  if (cached) return cached;

  cached = createClient(supabaseUrl!, serviceRoleKey!, {
    auth: {
      // No user session on this client — it acts as the server, not as a person.
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: { 'x-hivance-source': 'booking-portal' },
    },
  });

  return cached;
}
