-- ====================================================================================
-- MIGRATION 015 — PUBLIC RECEIPT TOKENS (the /r/{token} bill page)
-- ====================================================================================
-- T5–T8 in WHATSAPP_MESSAGE_DESIGN.md each carry a `View bill` button pointing at
-- booking.hivance.app/r/{token}. This is the token behind it.
--
-- ------------------------------------------------------------------------------------
-- WHY invoices NEEDS THIS AT ALL
-- ------------------------------------------------------------------------------------
-- invoices.id is a UUID generated on the FRONTEND (salonos_schema.sql:101, "Generated on
-- Frontend PWA (Offline-first)"). It is therefore:
--   • not human-readable — nobody can quote it over the phone
--   • not a secret — it is minted client-side, so it must never be a capability
--
-- So the bill needs a second identifier that is short enough to read aloud and random
-- enough to be unguessable. public_token does both jobs: it is the displayed bill
-- reference AND the URL suffix. One value, two uses — which is also why it must not be
-- shortened for tidiness.
--
-- ------------------------------------------------------------------------------------
-- WHY IT IS LONG-LIVED, UNLIKE EVERY OTHER TOKEN HERE
-- ------------------------------------------------------------------------------------
-- booking_preview_tokens expires in 15 minutes (007). booking_manage_tokens expires a day
-- after the appointment (014). This one never expires, deliberately: a customer may open a
-- bill weeks later to settle an expense claim or check what they paid, and a receipt that
-- has gone dead is a support call.
--
-- The blast radius that buys is small and bounded: one bill's contents. No write
-- capability, no other customer, no way to enumerate — 10 base32 characters is ~50 bits,
-- so guessing one is not a strategy. Compare a manage token, which authorises writes and
-- therefore does expire.
--
-- ------------------------------------------------------------------------------------
-- WHY resolve_receipt_token() IS CALLABLE BY anon
-- ------------------------------------------------------------------------------------
-- The customer tapping `View bill` in WhatsApp has no session and never will — customers
-- are not Supabase users at all (see firebase-client.ts). The token IS the authorisation,
-- exactly as with booking_preview_tokens (007), which set this precedent: a narrow
-- SECURITY DEFINER function gated only on token validity, returning nothing but the one
-- row it is for.
--
-- HOW TO RUN: whole file, one execution. Idempotent. Requires migrations 011–014.
-- ====================================================================================


-- ====================================================================================
-- SECTION 1 — THE COLUMN
-- ====================================================================================

ALTER TABLE public.invoices ADD COLUMN IF NOT EXISTS public_token TEXT;

/*
 * Crockford-style base32, minus I/L/O/U.
 *
 * Excluding those four is the whole point: this token gets read aloud at a counter and typed
 * from a WhatsApp message, where 1/I/l and 0/O are indistinguishable in most fonts. U is
 * dropped so the alphabet cannot accidentally spell obscenities.
 *
 * 10 chars from a 32-symbol alphabet is 50 bits.
 */
CREATE OR REPLACE FUNCTION public.generate_receipt_token()
RETURNS TEXT
LANGUAGE plpgsql
VOLATILE
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_alphabet CONSTANT TEXT := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    v_token TEXT;
    v_byte INT;
    i INT;
BEGIN
    LOOP
        v_token := '';
        FOR i IN 1..10 LOOP
            -- gen_random_bytes, not random(): this value is a capability, and random() is a
            -- seeded PRNG whose output is predictable from prior observations.
            v_byte := get_byte(extensions.gen_random_bytes(1), 0);
            v_token := v_token || substr(v_alphabet, (v_byte % 32) + 1, 1);
        END LOOP;

        -- Collisions are vanishingly unlikely at 50 bits, but a UNIQUE violation here would
        -- abort whatever transaction was closing a bill — so retry instead of gambling.
        EXIT WHEN NOT EXISTS (SELECT 1 FROM public.invoices WHERE public_token = v_token);
    END LOOP;

    RETURN v_token;
END;
$$;

-- Backfill before adding the constraint, so existing bills are addressable too.
UPDATE public.invoices
   SET public_token = public.generate_receipt_token()
 WHERE public_token IS NULL;

DO $$ BEGIN
    ALTER TABLE public.invoices ADD CONSTRAINT invoices_public_token_unique UNIQUE (public_token);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_invoices_public_token
    ON public.invoices (public_token) WHERE public_token IS NOT NULL;

COMMENT ON COLUMN public.invoices.public_token IS
    'Short, unguessable, human-readable bill reference. Doubles as the /r/{token} URL suffix. '
    'Long-lived by design — a customer may open a bill weeks later. See migration 015.';

-- Stamped on insert so every bill has one from the moment it exists, including DRAFTs created
-- by check_in_appointment() (013b). A trigger rather than a column DEFAULT because the
-- generator needs to check for collisions against the table.
CREATE OR REPLACE FUNCTION public.assign_receipt_token()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.public_token IS NULL THEN
        NEW.public_token := public.generate_receipt_token();
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_assign_receipt_token ON public.invoices;
CREATE TRIGGER trg_assign_receipt_token
    BEFORE INSERT ON public.invoices
    FOR EACH ROW EXECUTE FUNCTION public.assign_receipt_token();


-- ====================================================================================
-- SECTION 2 — RESOLVE
-- ====================================================================================
-- What the bill page renders. Returns the invoice, its line items, its payments and the
-- salon's identity — and nothing else about the customer.
--
-- A DRAFT is deliberately NOT resolvable: it is a bill still being assembled at the counter,
-- and showing a customer a half-built total they were never quoted is worse than showing
-- them nothing. Only a finalised bill (COMPLETED / CANCELLED / REFUNDED) has a story to tell.

CREATE OR REPLACE FUNCTION public.resolve_receipt_token(p_token TEXT)
RETURNS TABLE (
    invoice_id UUID,
    public_token TEXT,
    slug TEXT,
    salon_name TEXT,
    where_label TEXT,
    contact_phone TEXT,
    google_maps_url TEXT,
    customer_name TEXT,
    status invoice_status,
    subtotal_amount NUMERIC,
    discount_amount NUMERIC,
    tax_amount NUMERIC,
    total_amount NUMERIC,
    created_at TIMESTAMPTZ,
    /** [{ item_name, quantity, unit_price, line_discount_amount, staff_name }] */
    line_items JSONB,
    /** [{ method, amount }] — a split payment is several rows. */
    payments JSONB,
    offer_title TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    RETURN QUERY
    SELECT i.id,
           i.public_token::text,
           b.slug::text,
           COALESCE(NULLIF(btrim(sp.display_name), ''), o.name)::text,
           NULLIF(concat_ws(', ',
               NULLIF(btrim(sp.address_line1), ''),
               NULLIF(btrim(sp.landmark), ''),
               NULLIF(btrim(sp.city), '')
           ), '')::text,
           COALESCE(NULLIF(btrim(sp.public_phone), ''), NULLIF(btrim(sp.whatsapp_number), ''))::text,
           sp.google_maps_url::text,
           c.full_name::text,
           i.status,
           i.subtotal_amount,
           i.discount_amount,
           i.tax_amount,
           i.total_amount,
           i.created_at,
           -- Aggregated in subqueries rather than joined: joining both line items and payments
           -- would multiply the rows together and inflate every total.
           COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                          'item_name', li.item_name,
                          'quantity', li.quantity,
                          'unit_price', li.unit_price,
                          'line_discount_amount', li.line_discount_amount,
                          -- First name only. The customer needs to know who cut their hair,
                          -- not the staff member's full legal name.
                          'staff_name', split_part(COALESCE(u.full_name, ''), ' ', 1)
                      ) ORDER BY li.created_at)
                 FROM public.invoice_line_items li
                 LEFT JOIN public.users u ON u.id = li.staff_user_id
                WHERE li.invoice_id = i.id
           ), '[]'::jsonb),
           COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                          'method', ip.payment_method,
                          'amount', ip.amount
                      ) ORDER BY ip.payment_date)
                 FROM public.invoice_payments ip
                WHERE ip.invoice_id = i.id
           ), '[]'::jsonb),
           co.title::text
      FROM public.invoices i
      JOIN public.branches b                ON b.id = i.branch_id
      JOIN public.organizations o           ON o.id = i.org_id
      LEFT JOIN public.salon_profiles sp     ON sp.branch_id = i.branch_id
      LEFT JOIN public.customers c           ON c.id = i.customer_id
      LEFT JOIN public.campaign_offers co    ON co.id = i.applied_campaign_offer_id
     WHERE i.public_token = p_token
       -- A bill still being assembled is not a receipt.
       AND i.status <> 'DRAFT';
END;
$$;

COMMENT ON FUNCTION public.resolve_receipt_token(TEXT) IS
    'The bill behind a public receipt token, itemised, for booking.hivance.app/r/{token}. '
    'DRAFT invoices are deliberately not resolvable. See migration 015.';

-- anon, like get_public_salon_by_slug(): the customer tapping `View bill` in WhatsApp has no
-- session and never will. The token is the authorisation.
REVOKE ALL ON FUNCTION public.resolve_receipt_token(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_receipt_token(TEXT) TO anon, authenticated;

-- The generator mints capabilities, so it stays server-side only.
REVOKE ALL ON FUNCTION public.generate_receipt_token() FROM PUBLIC, anon, authenticated;


-- ====================================================================================
-- SECTION 3 — VERIFY
-- ====================================================================================

DO $$
DECLARE
    v_null_count INT;
    v_sample TEXT;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'invoices'
           AND column_name = 'public_token'
    ) THEN
        RAISE EXCEPTION 'Migration 015 FAILED: invoices.public_token missing';
    END IF;

    SELECT count(*) INTO v_null_count FROM public.invoices WHERE public_token IS NULL;
    IF v_null_count > 0 THEN
        RAISE EXCEPTION 'Migration 015 FAILED: % invoice(s) still have no public_token', v_null_count;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgname = 'trg_assign_receipt_token'
           AND tgrelid = 'public.invoices'::regclass
    ) THEN
        RAISE EXCEPTION 'Migration 015 FAILED: token trigger missing — new bills would have no reference';
    END IF;

    -- Shape check: 10 chars from the reduced alphabet. A token containing I/L/O/U would mean
    -- the generator was edited without updating this, and ambiguous characters are the one
    -- thing this design exists to avoid.
    SELECT public_token INTO v_sample FROM public.invoices WHERE public_token IS NOT NULL LIMIT 1;
    IF v_sample IS NOT NULL AND v_sample !~ '^[0-9A-HJKMNP-TV-Z]{10}$' THEN
        RAISE WARNING 'Unexpected token shape: % — check generate_receipt_token()', v_sample;
    END IF;

    RAISE NOTICE 'Migration 015 OK — receipt tokens installed and backfilled.';
END $$;


-- ====================================================================================
-- POST-RUN SANITY CHECKS (optional, run by hand)
-- ====================================================================================
-- 1) Every bill has a reference:
--      select count(*) from invoices where public_token is null;   -- expect 0
--
-- 2) Resolve a real one:
--      select salon_name, total_amount, jsonb_array_length(line_items) as items
--        from resolve_receipt_token('<token>');
--
-- 3) A DRAFT is not resolvable:
--      select count(*) from resolve_receipt_token(
--          (select public_token from invoices where status = 'DRAFT' limit 1));
--      -- expect 0
--
-- 4) A new bill gets a token automatically:
--      insert into invoices (id, org_id, branch_id, subtotal_amount, total_amount,
--                            created_by_user_id)
--      values (gen_random_uuid(), '<org>', '<branch>', 100, 100, '<user>')
--      returning public_token;
--
-- 5) No ambiguous characters across the whole table:
--      select count(*) from invoices where public_token ~ '[ILOU]';   -- expect 0
-- ====================================================================================
