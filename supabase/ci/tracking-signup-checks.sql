-- Run as supabase_admin: it has to impersonate the auth service's login.
-- ------------------------------------------------------------
-- Invite-only signup, checked as the role the auth service uses
-- ------------------------------------------------------------
BEGIN;
INSERT INTO auth.users (id, email) VALUES ('00000000-0000-4000-8000-0000000000c0', 'inviter@track.test');
INSERT INTO account_invitations (account_id, token_hash, role, created_by_user_id, expires_at)
SELECT account_id, encode(sha256(t.token::bytea), 'hex'), 'viewer', user_id, NOW() + t.life
FROM profiles, (VALUES ('good-token', INTERVAL '1 day'), ('old-token', INTERVAL '-1 day')) t(token, life)
WHERE email = 'inviter@track.test';
INSERT INTO signup_allowed_emails (email) VALUES ('listed@track.test');
CREATE FUNCTION pg_temp.try_signup(p_email TEXT, p_meta JSONB) RETURNS BOOLEAN LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES (gen_random_uuid(), p_email, p_meta);
  RETURN TRUE;
EXCEPTION WHEN insufficient_privilege THEN
  IF SQLERRM NOT LIKE '%invitation only%' THEN RAISE; END IF;
  RETURN FALSE;
END;
$$;
CREATE TEMP TABLE signup_result (what TEXT, ok BOOLEAN);
GRANT ALL ON signup_result TO supabase_auth_admin;
SET SESSION AUTHORIZATION supabase_auth_admin;
INSERT INTO signup_result VALUES
  ('stranger', pg_temp.try_signup('stranger@track.test', '{}')),
  ('wrong token', pg_temp.try_signup('wrong@track.test', '{"invite_token":"nope"}')),
  ('expired token', pg_temp.try_signup('late@track.test', '{"invite_token":"old-token"}')),
  ('live token', pg_temp.try_signup('guest@track.test', '{"invite_token":"good-token"}')),
  ('allow-listed', pg_temp.try_signup('Listed@track.test', '{}'));
RESET SESSION AUTHORIZATION;
DO $$
DECLARE v TEXT;
BEGIN
  SELECT string_agg(what || '=' || ok, ', ' ORDER BY what) INTO v FROM signup_result;
  IF v <> 'allow-listed=true, expired token=false, live token=true, stranger=false, wrong token=false' THEN
    RAISE EXCEPTION 'invite-only signup: %', v;
  END IF;
  IF EXISTS (SELECT 1 FROM auth.users WHERE raw_user_meta_data ? 'invite_token') THEN
    RAISE EXCEPTION 'the invitation token was kept on the user';
  END IF;
END;
$$;
ROLLBACK;
