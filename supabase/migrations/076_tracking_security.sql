-- ============================================================
-- 076_tracking_security.sql — hospitals, invite-only signup, staff limits
--
-- A hospital is a thin layer over an existing `accounts` row (1:1). The
-- account is already the tenant every table and policy is scoped by, and
-- `whatsapp_config` is already UNIQUE per account and per phone number,
-- so each hospital gets its own WhatsApp number, inbox and contacts
-- without a second isolation mechanism.
--
-- Staff belong to one hospital (profiles.account_id). An owner may own
-- several accounts; switch_hospital() moves which one is active.
--
-- Nothing here changes an account that has no `hospitals` row.
-- ============================================================

-- ------------------------------------------------------------
-- Role ranks. `reception` ranks below viewer: the front desk works only
-- through the reception functions and gets no access to the inbox,
-- contacts or any other table guarded by this helper.
-- Mirrors roleRank() in src/lib/auth/roles.ts.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_account_member(
  target_account_id UUID,
  min_role account_role_enum DEFAULT 'viewer'
) RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM profiles p
    WHERE p.user_id = auth.uid()
      AND p.account_id = target_account_id
      AND CASE p.account_role::text
            WHEN 'owner'     THEN 4
            WHEN 'admin'     THEN 3
            WHEN 'agent'     THEN 2
            WHEN 'caller'    THEN 2
            WHEN 'viewer'    THEN 1
            WHEN 'reception' THEN 0
          END
        >=
          CASE min_role::text
            WHEN 'owner'     THEN 4
            WHEN 'admin'     THEN 3
            WHEN 'agent'     THEN 2
            WHEN 'caller'    THEN 2
            WHEN 'viewer'    THEN 1
            WHEN 'reception' THEN 0
          END
  );
$$;

-- Everyone, reception included, may read the name of their own account:
-- the app cannot resolve a session without it.
DROP POLICY IF EXISTS accounts_select_own ON public.accounts;
CREATE POLICY accounts_select_own ON public.accounts FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid() AND p.account_id = accounts.id
    )
  );

-- Callers reply on WhatsApp, so they may attach files as agents could.
DROP POLICY IF EXISTS "Callers can upload chat media" ON storage.objects;
CREATE POLICY "Callers can upload chat media"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id = 'chat-media'
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_role::text = 'caller'
        AND ('account-' || p.account_id::text) = (storage.foldername(name))[1]
    )
  );

-- ------------------------------------------------------------
-- No delete for staff. RESTRICTIVE policies are ANDed with whatever the
-- table already allows, so these only ever take access away.
-- ------------------------------------------------------------
DO $$
DECLARE
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'contacts', 'contact_notes', 'conversations', 'deals',
    'broadcasts', 'automations', 'flows', 'quick_replies'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS staff_no_delete ON public.%I', v_table);
    EXECUTE format(
      'CREATE POLICY staff_no_delete ON public.%I AS RESTRICTIVE FOR DELETE USING (is_account_member(account_id, ''admin''))',
      v_table
    );
  END LOOP;
END $$;

DROP POLICY IF EXISTS staff_no_delete ON public.broadcast_recipients;
CREATE POLICY staff_no_delete ON public.broadcast_recipients
  AS RESTRICTIVE FOR DELETE USING (
    EXISTS (
      SELECT 1 FROM public.broadcasts b
      WHERE b.id = broadcast_recipients.broadcast_id
        AND is_account_member(b.account_id, 'admin')
    )
  );

-- A note is changed only by its author or an admin.
DROP POLICY IF EXISTS contact_notes_own_edits ON public.contact_notes;
CREATE POLICY contact_notes_own_edits ON public.contact_notes
  AS RESTRICTIVE FOR UPDATE
  USING (user_id = auth.uid() OR is_account_member(account_id, 'admin'));

-- ------------------------------------------------------------
-- Hospitals
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.hospitals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- RESTRICT: deleting an account must never take patient records along.
  account_id UUID NOT NULL UNIQUE REFERENCES public.accounts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  -- Prefix of every lead code (SRK-7K4P9).
  code TEXT NOT NULL UNIQUE CHECK (code ~ '^[A-Z]{2,6}$'),
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  is_test BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.hospitals ENABLE ROW LEVEL SECURITY;

-- An owner can now own more than one account (one per hospital).
DROP INDEX IF EXISTS public.idx_accounts_one_per_owner;

-- Same function as in 047, plus the hospitals check: joining another
-- account deletes the old one, which must never be a hospital.
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM hospitals WHERE account_id = v_old_account_id
    -- An owner may be looking at one hospital while owning others.
    UNION ALL SELECT 1 FROM hospitals h JOIN accounts a ON a.id = h.account_id
              WHERE a.owner_user_id = v_caller_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_accounts_owner ON public.accounts(owner_user_id);

-- The signed-in user's role in a hospital, or NULL for no access.
CREATE OR REPLACE FUNCTION public.hospital_role(p_hospital_id UUID)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN a.owner_user_id = auth.uid() THEN 'owner'
    WHEN p.account_role::text = 'agent' THEN 'caller'
    ELSE p.account_role::text
  END
  FROM hospitals h
  JOIN accounts a ON a.id = h.account_id
  LEFT JOIN profiles p ON p.account_id = h.account_id AND p.user_id = auth.uid()
  WHERE h.id = p_hospital_id
    AND auth.uid() IS NOT NULL;
$$;

DROP POLICY IF EXISTS hospitals_select ON public.hospitals;
CREATE POLICY hospitals_select ON public.hospitals FOR SELECT
  USING (public.hospital_role(id) IS NOT NULL);
REVOKE ALL ON public.hospitals FROM anon, authenticated;
GRANT SELECT ON public.hospitals TO authenticated;

CREATE OR REPLACE FUNCTION public.current_hospital()
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT h.id
  FROM profiles p
  JOIN hospitals h ON h.account_id = p.account_id
  WHERE p.user_id = auth.uid();
$$;

CREATE OR REPLACE FUNCTION public.my_hospitals()
RETURNS TABLE (id UUID, name TEXT, code TEXT, is_test BOOLEAN, role TEXT, is_current BOOLEAN)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT h.id, h.name, h.code, h.is_test, hospital_role(h.id),
         h.id IS NOT DISTINCT FROM current_hospital()
  FROM hospitals h
  WHERE hospital_role(h.id) IS NOT NULL
  ORDER BY h.name;
$$;

-- ------------------------------------------------------------
-- Audit log: who viewed / changed / exported what, and when.
-- actor_id has no foreign key on purpose: removing a user must not touch
-- history, so the name and role are copied at the time of the action.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tracking_audit_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  hospital_id UUID NOT NULL REFERENCES public.hospitals(id) ON DELETE RESTRICT,
  actor_id UUID,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('view', 'list', 'search', 'create', 'change', 'export', 'access')),
  entity TEXT NOT NULL,
  entity_id UUID,
  lead_code TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_tracking_audit_hospital
  ON public.tracking_audit_log(hospital_id, created_at DESC);
ALTER TABLE public.tracking_audit_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tracking_audit_select ON public.tracking_audit_log;
CREATE POLICY tracking_audit_select ON public.tracking_audit_log FOR SELECT
  USING (public.hospital_role(hospital_id) IN ('owner', 'admin'));
REVOKE ALL ON public.tracking_audit_log FROM anon, authenticated;
REVOKE UPDATE, DELETE, TRUNCATE ON public.tracking_audit_log FROM service_role;

CREATE OR REPLACE FUNCTION public.tracking_append_only()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '42501';
END;
$$;
DROP TRIGGER IF EXISTS append_only ON public.tracking_audit_log;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON public.tracking_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.tracking_append_only();

CREATE OR REPLACE FUNCTION public.tracking_log(
  p_hospital_id UUID, p_action TEXT, p_entity TEXT,
  p_entity_id UUID DEFAULT NULL, p_lead_code TEXT DEFAULT NULL,
  p_details JSONB DEFAULT '{}'::jsonb
) RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO tracking_audit_log
    (hospital_id, actor_id, actor_name, actor_role, action, entity, entity_id, lead_code, details)
  VALUES (
    p_hospital_id, auth.uid(),
    COALESCE((SELECT COALESCE(NULLIF(full_name, ''), email) FROM profiles WHERE user_id = auth.uid()), 'System'),
    COALESCE(hospital_role(p_hospital_id), 'system'),
    p_action, p_entity, p_entity_id, p_lead_code, p_details
  );
$$;

-- ------------------------------------------------------------
-- Hospital switcher (owners only)
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.switch_hospital(p_hospital_id UUID)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_current UUID;
  v_target UUID;
BEGIN
  SELECT account_id INTO v_current FROM profiles WHERE user_id = auth.uid() FOR UPDATE;
  SELECT h.account_id INTO v_target
  FROM hospitals h JOIN accounts a ON a.id = h.account_id
  WHERE h.id = p_hospital_id AND a.owner_user_id = auth.uid();

  IF v_target IS NULL THEN
    RAISE EXCEPTION 'You do not have access to this hospital' USING ERRCODE = '42501';
  END IF;
  -- Someone who is staff in their current account would lose that
  -- membership by moving, because it exists only on the profile.
  IF NOT EXISTS (SELECT 1 FROM accounts WHERE id = v_current AND owner_user_id = auth.uid()) THEN
    RAISE EXCEPTION 'Only an owner can switch hospitals' USING ERRCODE = '42501';
  END IF;

  IF v_current <> v_target THEN
    UPDATE profiles SET account_id = v_target, account_role = 'owner'
    WHERE user_id = auth.uid();
    PERFORM tracking_log(p_hospital_id, 'access', 'hospital', p_hospital_id, NULL,
                         '{"event":"switched to this hospital"}');
  END IF;
  RETURN p_hospital_id;
END;
$$;

-- 073 revokes API keys, webhooks and invitations when an admin leaves an
-- account. An owner looking at another hospital has not left: keep them.
CREATE OR REPLACE FUNCTION public.stop_access_of_former_admin()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.account_id IS DISTINCT FROM OLD.account_id AND EXISTS (
    SELECT 1 FROM public.accounts a
    WHERE a.id = OLD.account_id AND a.owner_user_id = OLD.user_id
  ) THEN
    RETURN NULL;
  END IF;

  DELETE FROM public.account_invitations
  WHERE account_id = OLD.account_id
    AND created_by_user_id = OLD.user_id
    AND accepted_at IS NULL;

  UPDATE public.webhook_endpoints
  SET is_active = false
  WHERE account_id = OLD.account_id
    AND created_by = OLD.user_id
    AND is_active;

  UPDATE public.api_keys
  SET revoked_at = NOW()
  WHERE account_id = OLD.account_id
    AND created_by = OLD.user_id
    AND revoked_at IS NULL;

  RETURN NULL;
END;
$$;

-- Joining, leaving and role changes of staff go to the audit log.
CREATE OR REPLACE FUNCTION public.tracking_audit_member_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID;
BEGIN
  IF OLD.account_role::text = 'owner' AND NEW.account_role::text = 'owner' THEN
    RETURN NULL;
  END IF;
  FOR v_hospital IN
    SELECT id FROM hospitals WHERE account_id IN (OLD.account_id, NEW.account_id)
  LOOP
    PERFORM tracking_log(v_hospital, 'access', 'member', NEW.user_id, NULL, jsonb_build_object(
      'member', COALESCE(NULLIF(NEW.full_name, ''), NEW.email),
      'from_role', OLD.account_role, 'to_role', NEW.account_role,
      'moved_account', OLD.account_id IS DISTINCT FROM NEW.account_id
    ));
  END LOOP;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS tracking_audit_member_change ON public.profiles;
CREATE TRIGGER tracking_audit_member_change
  AFTER UPDATE OF account_id, account_role ON public.profiles
  FOR EACH ROW
  WHEN (OLD.account_id IS DISTINCT FROM NEW.account_id
        OR OLD.account_role IS DISTINCT FROM NEW.account_role)
  EXECUTE FUNCTION public.tracking_audit_member_change();

-- ------------------------------------------------------------
-- Invite-only signup
--
-- Hiding /signup is not enough: Supabase's own signup endpoint accepts
-- anyone holding the public anon key. A new auth.users row is therefore
-- refused unless it carries a live invitation token (sent by the invite
-- signup form) or its email was put on the allow-list by the server.
-- Existing users are untouched: this runs on INSERT only.
--
-- Direct SQL as postgres is exempt (CI fixtures, SQL editor). The auth
-- service connects as supabase_auth_admin and is always checked, and so
-- is "Add user" in the Supabase dashboard.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.signup_allowed_emails (
  email TEXT PRIMARY KEY CHECK (email = lower(email)),
  hospital_id UUID REFERENCES public.hospitals(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  used_at TIMESTAMPTZ
);
ALTER TABLE public.signup_allowed_emails ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.signup_allowed_emails FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.require_invited_signup()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_token TEXT := NEW.raw_user_meta_data->>'invite_token';
BEGIN
  IF session_user IN ('postgres', 'supabase_admin') THEN
    RETURN NEW;
  END IF;

  IF v_token IS NOT NULL AND EXISTS (
    SELECT 1 FROM account_invitations
    WHERE token_hash = encode(sha256(convert_to(v_token, 'UTF8')), 'hex')
      AND accepted_at IS NULL
      AND expires_at > NOW()
  ) THEN
    NEW.raw_user_meta_data := NEW.raw_user_meta_data - 'invite_token';
    RETURN NEW;
  END IF;

  UPDATE signup_allowed_emails SET used_at = NOW()
  WHERE email = lower(NEW.email) AND used_at IS NULL;
  IF FOUND THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Signup is by invitation only' USING ERRCODE = '42501';
END;
$$;
DROP TRIGGER IF EXISTS require_invited_signup ON auth.users;
CREATE TRIGGER require_invited_signup
  BEFORE INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.require_invited_signup();

-- ------------------------------------------------------------
-- Function grants. Supabase grants EXECUTE to anon by default.
-- ------------------------------------------------------------
REVOKE ALL ON FUNCTION
  public.tracking_append_only(),
  public.tracking_log(UUID, TEXT, TEXT, UUID, TEXT, JSONB),
  public.tracking_audit_member_change(),
  public.require_invited_signup(),
  public.stop_access_of_former_admin()
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION
  public.hospital_role(UUID),
  public.current_hospital(),
  public.my_hospitals(),
  public.switch_hospital(UUID)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.hospital_role(UUID),
  public.current_hospital(),
  public.my_hospitals(),
  public.switch_hospital(UUID)
TO authenticated;
