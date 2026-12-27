-- ============================================================
-- 078_owner_only_api_keys.sql — only the owner creates API keys
--
-- A key can read every contact of the account from outside the app, so
-- creating one is an export. Exports belong to the owner alone.
--
-- Admins may still revoke a key: turning access off is always safe.
-- Keys an admin made earlier keep working for sending, but the API
-- refuses them anything that returns contacts (src/lib/auth/api-context.ts).
-- ============================================================

DROP POLICY IF EXISTS api_keys_insert ON public.api_keys;
CREATE POLICY api_keys_insert ON public.api_keys FOR INSERT
  WITH CHECK (public.is_account_member(account_id, 'owner'));

-- As in 073, with 'owner' in place of 'owner or admin'. The trigger also
-- covers the service role, which RLS does not.
CREATE OR REPLACE FUNCTION public.require_api_key_maker()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF (SELECT auth.role()) = 'authenticated'
     AND NEW.created_by IS DISTINCT FROM (SELECT auth.uid())
  THEN
    RAISE EXCEPTION 'an API key can only be created in your own name'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  PERFORM 1
  FROM public.accounts
  WHERE id = NEW.account_id
    AND owner_user_id = NEW.created_by
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'an API key must be created by the owner of the account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.require_api_key_maker() FROM PUBLIC, anon, authenticated;

-- A webhook registered with an admin's key would go on sending contacts
-- out. Switch those off; the owner can register them again.
UPDATE public.webhook_endpoints w
SET is_active = false
WHERE w.is_active
  AND NOT EXISTS (
    SELECT 1 FROM public.accounts a
    WHERE a.id = w.account_id AND a.owner_user_id = w.created_by
  );
