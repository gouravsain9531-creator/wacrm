-- ============================================================
-- 079_owner_only_webhook_steps.sql — only the owner sets up webhook steps
--
-- A send_webhook step posts patient details to any outside address, so
-- adding or changing one is an export. Exports belong to the owner alone.
-- All other steps, and removing a webhook step, stay open to staff.
--
-- The app saves steps with the service role and checks the person itself
-- (src/app/api/automations). This trigger covers staff who write to the
-- table directly with their own login.
-- ============================================================

CREATE OR REPLACE FUNCTION public.require_owner_for_webhook_step()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.step_type <> 'send_webhook'
     OR (SELECT auth.role()) IS DISTINCT FROM 'authenticated'
  THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.step_type = NEW.step_type
     AND OLD.step_config = NEW.step_config
     AND OLD.automation_id = NEW.automation_id
  THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.automations au
    JOIN public.accounts ac ON ac.id = au.account_id
    WHERE au.id = NEW.automation_id
      AND ac.owner_user_id = (SELECT auth.uid())
  ) THEN
    RAISE EXCEPTION 'only the owner of the account can add or change a webhook step'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.require_owner_for_webhook_step() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS require_owner_for_webhook_step ON public.automation_steps;
CREATE TRIGGER require_owner_for_webhook_step
  BEFORE INSERT OR UPDATE ON public.automation_steps
  FOR EACH ROW
  EXECUTE FUNCTION public.require_owner_for_webhook_step();

-- Nothing records who wrote an existing step, so none is switched off
-- here. Name them, so the owner can check where they send.
DO $$
DECLARE
  v_names TEXT;
BEGIN
  SELECT string_agg(DISTINCT format('%s (account %s)', au.name, au.account_id), '; ')
  INTO v_names
  FROM public.automation_steps s
  JOIN public.automations au ON au.id = s.automation_id
  WHERE s.step_type = 'send_webhook';

  IF v_names IS NOT NULL THEN
    RAISE WARNING 'these automations already send data to an outside address, check each one: %', v_names;
  END IF;
END;
$$;
