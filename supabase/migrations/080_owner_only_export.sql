-- ============================================================
-- 080_owner_only_export.sql — only the owner takes data out
--
-- The owner exports the leads of any of their hospitals, or of all of
-- them in one file. Every export is written to the audit log of each
-- hospital it covers. Nobody else exports, admins included.
--
-- Staff look at chat photos inside the app, which fetches them for the
-- person. Their own login no longer reads the file store directly, apart
-- from files they uploaded themselves (needed to remove a draft again).
-- ============================================================

DROP FUNCTION IF EXISTS public.tracking_export();

CREATE OR REPLACE FUNCTION public.tracking_export(
  p_hospital_id UUID DEFAULT NULL,  -- the hospital on screen when left out
  p_all BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_all BOOLEAN := COALESCE(p_all, FALSE);
  v_hospitals UUID[];
  v_rows JSONB;
BEGIN
  SELECT array_agg(id) INTO v_hospitals FROM hospitals
  WHERE hospital_role(id) = 'owner'
    AND (v_all OR id = COALESCE(p_hospital_id, current_hospital()));
  -- The same answer for a hospital that is not yours and one that does not exist.
  IF v_hospitals IS NULL THEN
    RAISE EXCEPTION 'Your role is not allowed to do this' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_rows FROM (
    SELECT h.name AS hospital,
           l.lead_code, l.patient_name, l.age, l.patient_mobile, l.attendant_mobile, l.source,
           l.campaign, l.ad_id, l.meta_lead_id, l.ctwa_clid, l.utm_source, l.utm_medium,
           l.utm_campaign, l.utm_term, l.utm_content, l.department, l.problem, l.area, l.city,
           l.stage, l.lost_reason, array_to_string(l.tags, '; ') AS tags, l.next_action_at,
           l.uhid, l.doctor_name, l.arrived_at, l.created_at, l.is_test
    FROM leads l JOIN hospitals h ON h.id = l.hospital_id
    WHERE l.hospital_id = ANY (v_hospitals)
    ORDER BY h.name, l.created_at DESC
  ) r;

  PERFORM tracking_log(h.id, 'export', 'leads', NULL, NULL, jsonb_build_object(
    'rows', (SELECT count(*) FROM leads l WHERE l.hospital_id = h.id),
    'combined', v_all))
  FROM hospitals h WHERE h.id = ANY (v_hospitals);
  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public.tracking_export(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tracking_export(UUID, BOOLEAN) TO authenticated;

DROP POLICY IF EXISTS owner_reads_media ON storage.objects;
CREATE POLICY owner_reads_media ON storage.objects
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (
    bucket_id NOT IN ('chat-media', 'flow-media')
    OR owner = (SELECT auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = (SELECT auth.uid()) AND p.account_role = 'owner'
    )
  );
