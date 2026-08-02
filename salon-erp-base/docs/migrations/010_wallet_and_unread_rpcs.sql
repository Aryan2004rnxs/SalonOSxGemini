-- ============================================================================
-- 010 — Atomic message-wallet debits, refunds, and unread counters
--
-- The WhatsApp bridge previously debited a branch's message wallet with a
-- read-then-write pair:
--
--     SELECT message_wallet_balance FROM branches WHERE id = $1;
--     UPDATE branches SET message_wallet_balance = <read value> - $2 WHERE id = $1;
--
-- Two sends racing each other both read the same balance and both write it back
-- minus one, so one message is sent for free. With a shared WhatsApp number and
-- campaign sends fanning out in a loop, that race is not theoretical.
--
-- These functions move the check and the decrement into a single statement. The
-- balance guard lives in the WHERE clause, so the row is locked, tested and
-- written atomically: if it returns FALSE, nothing was deducted.
--
-- SECURITY DEFINER with a pinned search_path, granted only to service_role. The
-- bridge is the only caller and it already holds the service key; nothing here
-- widens what an anon or authenticated client can reach.
--
-- Idempotent. Safe to re-run.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Debit. Returns TRUE only if the full amount was actually taken.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.decrement_message_wallet(
    p_branch_id UUID,
    p_count     INTEGER
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_updated INTEGER;
BEGIN
    -- A zero or negative debit is a caller bug, not a free pass.
    IF p_branch_id IS NULL OR p_count IS NULL OR p_count < 1 THEN
        RETURN FALSE;
    END IF;

    -- The balance test is part of the UPDATE rather than a preceding SELECT.
    -- Postgres takes a row lock to evaluate it, so concurrent debits serialise
    -- and the second one sees the first one's result.
    UPDATE public.branches
       SET message_wallet_balance = message_wallet_balance - p_count
     WHERE id = p_branch_id
       AND COALESCE(message_wallet_balance, 0) >= p_count;

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    RETURN v_updated = 1;
END;
$$;

COMMENT ON FUNCTION public.decrement_message_wallet(UUID, INTEGER) IS
    'Atomically debit a branch message wallet. FALSE means nothing was deducted '
    '(insufficient balance or unknown branch).';

-- ---------------------------------------------------------------------------
-- Refund. Called when a send is charged for but fails at the provider.
--
-- Deliberately has no upper bound: it can only ever be reached with a count the
-- bridge just successfully debited, and refusing a refund would leave a salon
-- paying for a message that was never delivered.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.refund_message_wallet(
    p_branch_id UUID,
    p_count     INTEGER
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_updated INTEGER;
BEGIN
    IF p_branch_id IS NULL OR p_count IS NULL OR p_count < 1 THEN
        RETURN FALSE;
    END IF;

    UPDATE public.branches
       SET message_wallet_balance = COALESCE(message_wallet_balance, 0) + p_count
     WHERE id = p_branch_id;

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    RETURN v_updated = 1;
END;
$$;

COMMENT ON FUNCTION public.refund_message_wallet(UUID, INTEGER) IS
    'Return credits to a branch wallet after a debited send failed at the provider.';

-- ---------------------------------------------------------------------------
-- Unread counter.
--
-- The bridge could not increment this from the client library — PostgREST has no
-- expression form for `unread_count = unread_count + 1`, and the code was passing
-- `undefined`, which PostgREST drops from the payload. The column therefore never
-- moved off its default and the hub's unread badge has never worked.
--
-- Also refreshes last_message/last_message_at in the same statement so an inbound
-- message updates the conversation exactly once.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.bump_conversation_on_inbound(
    p_conversation_id UUID,
    p_last_message    TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_updated INTEGER;
BEGIN
    IF p_conversation_id IS NULL THEN
        RETURN FALSE;
    END IF;

    UPDATE public.whatsapp_conversations
       SET unread_count    = COALESCE(unread_count, 0) + 1,
           last_message    = p_last_message,
           last_message_at = NOW(),
           status          = 'OPEN'
     WHERE id = p_conversation_id;

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    RETURN v_updated = 1;
END;
$$;

COMMENT ON FUNCTION public.bump_conversation_on_inbound(UUID, TEXT) IS
    'Increment a conversation unread count and refresh its last-message preview.';

-- ---------------------------------------------------------------------------
-- Grants. The bridge connects as service_role; no one else needs these.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.decrement_message_wallet(UUID, INTEGER)      FROM PUBLIC;
REVOKE ALL ON FUNCTION public.refund_message_wallet(UUID, INTEGER)         FROM PUBLIC;
REVOKE ALL ON FUNCTION public.bump_conversation_on_inbound(UUID, TEXT)     FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.decrement_message_wallet(UUID, INTEGER)   TO service_role;
GRANT EXECUTE ON FUNCTION public.refund_message_wallet(UUID, INTEGER)      TO service_role;
GRANT EXECUTE ON FUNCTION public.bump_conversation_on_inbound(UUID, TEXT)  TO service_role;

-- ============================================================================
-- Verification
-- ============================================================================
DO $$
DECLARE
    missing TEXT[] := '{}';
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'decrement_message_wallet') THEN
        missing := array_append(missing, 'decrement_message_wallet');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'refund_message_wallet') THEN
        missing := array_append(missing, 'refund_message_wallet');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'bump_conversation_on_inbound') THEN
        missing := array_append(missing, 'bump_conversation_on_inbound');
    END IF;

    IF array_length(missing, 1) > 0 THEN
        RAISE EXCEPTION 'Migration 010 incomplete, missing: %', array_to_string(missing, ', ');
    END IF;

    RAISE NOTICE 'Migration 010 OK — wallet and unread RPCs installed.';
END;
$$;
