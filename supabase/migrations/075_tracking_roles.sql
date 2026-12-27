-- ============================================================
-- 075_tracking_roles.sql — staff roles for hospital tracking
--
-- Adds `caller` and `reception` to the one role enum the app already
-- uses, so invitations, set_member_role and the Members tab work with
-- them unchanged. The old `agent` value stays valid and is treated as a
-- caller.
--
-- Kept in its own file: Postgres does not let a new enum value be used
-- in the transaction that adds it. Later files also compare roles as
-- text for the same reason.
-- ============================================================
ALTER TYPE public.account_role_enum ADD VALUE IF NOT EXISTS 'caller';
ALTER TYPE public.account_role_enum ADD VALUE IF NOT EXISTS 'reception';
