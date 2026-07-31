-- ====================================================================================
-- MIGRATION 006 — FIX STAFF INVITE CODE GENERATION (digest() search_path)
-- ====================================================================================
-- generate_invite_code() and verify_and_accept_invite() call digest() (from pgcrypto)
-- unqualified. In Supabase, pgcrypto is installed into the `extensions` schema, not
-- `public`. Migration 002d's blanket search_path-pinning sweep (Section 4) pinned
-- `search_path = public, pg_temp` on every SECURITY DEFINER function that lacked one —
-- these two never had one pinned, so after 002d ran, `extensions` dropped out of their
-- resolution path and every call to generate_invite_code()/verify_and_accept_invite()
-- started failing with "function digest(text, unknown) does not exist".
--
-- FIX: schema-qualify the digest() calls (removes the search_path dependency entirely)
-- and explicitly pin search_path = public, extensions, pg_temp on both functions, so
-- they keep the search_path-hijacking protection 002d introduced while still resolving
-- pgcrypto correctly.
--
-- HOW TO RUN: whole file, one execution. Idempotent — CREATE OR REPLACE only.
-- ====================================================================================

CREATE OR REPLACE FUNCTION public.generate_invite_code(
    p_org_id UUID,
    p_branch_ids UUID[],
    p_phone_number TEXT,
    p_full_name TEXT,
    p_role public.user_role
)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_plaintext TEXT := '';
    v_chars TEXT := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    v_hashed TEXT;
    v_pepper TEXT := 'super-secret-salon-pepper-123!';
    i INTEGER;
BEGIN
    FOR i IN 1..6 LOOP
        v_plaintext := v_plaintext || substr(v_chars, floor(random() * length(v_chars) + 1)::integer, 1);
    END LOOP;

    v_hashed := encode(extensions.digest(v_plaintext || v_pepper, 'sha256'), 'hex');

    INSERT INTO public.pending_staff_invites (
        org_id, branch_ids, phone_number, full_name, role, invitation_code, created_by
    ) VALUES (
        p_org_id, p_branch_ids, p_phone_number, p_full_name, p_role, v_hashed, auth.uid()
    );

    RETURN v_plaintext;
END;
$$;

CREATE OR REPLACE FUNCTION public.verify_and_accept_invite(
    p_invite_code TEXT
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_hashed TEXT;
    v_pepper TEXT := 'super-secret-salon-pepper-123!';
    v_invite_record RECORD;
BEGIN
    v_hashed := encode(extensions.digest(p_invite_code || v_pepper, 'sha256'), 'hex');

    -- Lock the row to prevent double-click race conditions
    SELECT * INTO v_invite_record
    FROM public.pending_staff_invites
    WHERE invitation_code = v_hashed
      AND is_used = false
      AND expires_at > now()
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid or expired invite code.';
    END IF;

    UPDATE public.pending_staff_invites
    SET is_used = true
    WHERE id = v_invite_record.id;

    -- Upsert membership to handle re-hire cases
    INSERT INTO public.memberships (user_id, org_id, role, is_active)
    VALUES (auth.uid(), v_invite_record.org_id, v_invite_record.role, true)
    ON CONFLICT (user_id, org_id)
    DO UPDATE SET
        role = EXCLUDED.role,
        is_active = true;

    IF v_invite_record.role IN ('MANAGER', 'STAFF', 'APPRENTICE') THEN
        INSERT INTO public.staff_branch_assignments (user_id, branch_id)
        SELECT auth.uid(), unnest(v_invite_record.branch_ids)
        ON CONFLICT (user_id, branch_id) DO NOTHING;
    END IF;

    -- Inject org context into JWT; branch_id omitted as user may have multiple
    UPDATE auth.users
    SET raw_app_meta_data =
        COALESCE(raw_app_meta_data, '{}'::jsonb) ||
        jsonb_build_object(
            'org_id', v_invite_record.org_id,
            'role', v_invite_record.role
        )
    WHERE id = auth.uid();

    RETURN jsonb_build_object(
        'success', true,
        'org_id', v_invite_record.org_id,
        'role', v_invite_record.role
    );
END;
$$;

-- ====================================================================================
-- VERIFICATION — expect both functions to show extensions in proconfig:
--   SELECT proname, proconfig FROM pg_proc
--   WHERE proname IN ('generate_invite_code', 'verify_and_accept_invite');
-- ====================================================================================
