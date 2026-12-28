-- ============================================================
-- 081_lead_sources.sql — where every lead came from, for good
--
-- A lead keeps the source and IDs it was created with. A repeat contact
-- (second form, second ad click) stays on the open lead and is filed in
-- lead_touches, so nothing is lost and nothing is overwritten.
-- ============================================================

ALTER TABLE public.leads
  ADD COLUMN IF NOT EXISTS campaign_id TEXT,
  ADD COLUMN IF NOT EXISTS adset_id TEXT,
  ADD COLUMN IF NOT EXISTS form_id TEXT,
  ADD COLUMN IF NOT EXISTS page_id TEXT,
  ADD COLUMN IF NOT EXISTS fbclid TEXT,
  ADD COLUMN IF NOT EXISTS gclid TEXT,
  ADD COLUMN IF NOT EXISTS landing_page TEXT,
  ADD COLUMN IF NOT EXISTS client_user_agent TEXT,
  ADD COLUMN IF NOT EXISTS link_code TEXT,
  -- What the patient answered at reception. Kept next to the source, never over it.
  ADD COLUMN IF NOT EXISTS stated_source TEXT;

-- Working hours decide when an uncalled lead is late.
ALTER TABLE public.hospitals
  ADD COLUMN IF NOT EXISTS work_start TIME NOT NULL DEFAULT '09:00',
  ADD COLUMN IF NOT EXISTS work_end TIME NOT NULL DEFAULT '19:00';
ALTER TABLE public.hospitals DROP CONSTRAINT IF EXISTS hospitals_work_hours;
ALTER TABLE public.hospitals ADD CONSTRAINT hospitals_work_hours
  CHECK (work_end >= work_start + INTERVAL '1 hour');

CREATE OR REPLACE FUNCTION public.tracking_keep_source()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  c_kept CONSTANT TEXT[] := ARRAY[
    'source', 'campaign', 'campaign_id', 'ad_id', 'adset_id', 'form_id', 'page_id', 'meta_lead_id',
    'ctwa_clid', 'fbclid', 'gclid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term',
    'utm_content', 'landing_page', 'link_code'];
  v_old JSONB := to_jsonb(OLD);
  v_new JSONB := to_jsonb(NEW);
  v_col TEXT;
BEGIN
  FOREACH v_col IN ARRAY c_kept LOOP
    IF v_old->>v_col IS NOT NULL AND v_new->>v_col IS DISTINCT FROM v_old->>v_col THEN
      RAISE EXCEPTION 'The saved % of a lead cannot be changed', v_col USING ERRCODE = '42501';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS keep_source ON public.leads;
CREATE TRIGGER keep_source BEFORE UPDATE ON public.leads
  FOR EACH ROW EXECUTE FUNCTION public.tracking_keep_source();

CREATE TABLE IF NOT EXISTS public.lead_touches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id UUID NOT NULL,
  lead_id UUID NOT NULL,
  source TEXT NOT NULL,
  details JSONB NOT NULL,
  -- The same delivery seen twice is one touch.
  fingerprint TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (lead_id, fingerprint),
  FOREIGN KEY (hospital_id, lead_id) REFERENCES public.leads(hospital_id, id) ON DELETE RESTRICT
);

-- Links the hospital shares (Instagram bio, Google profile). The code sits
-- in the prefilled WhatsApp text: "Hello! Ref: K7P2QX".
CREATE TABLE IF NOT EXISTS public.tracking_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id UUID NOT NULL REFERENCES public.hospitals(id) ON DELETE RESTRICT,
  code TEXT NOT NULL UNIQUE CHECK (code ~ '^[2-9A-HJ-NP-Z]{6}$'),
  label TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN (
    'Meta Ad', 'WhatsApp', 'Instagram', 'Website', 'Google', 'Referral', 'Other')),
  campaign TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.lead_touches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tracking_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.lead_touches, public.tracking_links FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.tracking_touch(p_lead leads, p_source TEXT, p_details JSONB)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO lead_touches (hospital_id, lead_id, source, details, fingerprint)
  VALUES (p_lead.hospital_id, p_lead.id, p_source, p_details, md5(p_source || p_details::text))
  ON CONFLICT (lead_id, fingerprint) DO NOTHING;
$$;

-- ------------------------------------------------------------
-- Website forms and Meta lead forms (service role only)
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tracking_intake_lead(p_hospital_id UUID, p_lead JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  -- IDs worth keeping from a repeat contact.
  c_ids CONSTANT TEXT[] := ARRAY[
    'campaign', 'campaign_id', 'ad_id', 'adset_id', 'form_id', 'page_id', 'meta_lead_id', 'fbclid',
    'gclid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'landing_page'];
  v_hospital hospitals;
  v_key TEXT := tracking_mobile_key(p_lead->>'mobile');
  v_form TEXT := tracking_clean(p_lead->>'meta_lead_id', 40);
  v_lead leads;
  v_ids JSONB;
BEGIN
  SELECT * INTO v_hospital FROM hospitals WHERE id = p_hospital_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Hospital not found' USING ERRCODE = 'P0002';
  END IF;
  IF length(v_key) NOT BETWEEN 10 AND 15 THEN
    v_key := NULL;
  END IF;
  IF v_key IS NULL AND v_form IS NULL THEN
    RAISE EXCEPTION 'Enter a valid mobile number' USING ERRCODE = '22023';
  END IF;
  -- Same lock as the WhatsApp and reception paths.
  PERFORM pg_advisory_xact_lock(hashtextextended(v_hospital.id::text || COALESCE(v_key, v_form), 0));

  -- Meta repeats deliveries: one form lead is one lead, open or closed.
  IF v_form IS NOT NULL THEN
    SELECT l.* INTO v_lead FROM leads l
    WHERE l.hospital_id = v_hospital.id AND (l.meta_lead_id = v_form OR EXISTS (
      SELECT 1 FROM lead_touches t WHERE t.lead_id = l.id AND t.details->>'meta_lead_id' = v_form))
    LIMIT 1;
    IF FOUND THEN
      RETURN jsonb_build_object('lead_id', v_lead.id, 'lead_code', v_lead.lead_code, 'created', FALSE);
    END IF;
  END IF;

  SELECT * INTO v_lead FROM leads
  WHERE hospital_id = v_hospital.id AND mobile_key = v_key
    AND stage NOT IN ('Completed', 'Lost', 'Disqualified');
  IF FOUND THEN
    SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb) INTO v_ids
    FROM jsonb_each_text(p_lead) WHERE key = ANY (c_ids) AND btrim(value) <> '';
    PERFORM tracking_touch(v_lead, p_lead->>'source', v_ids);
    RETURN jsonb_build_object('lead_id', v_lead.id, 'lead_code', v_lead.lead_code, 'created', FALSE);
  END IF;

  INSERT INTO leads (
    hospital_id, lead_code, patient_name, patient_mobile, source, campaign, campaign_id, ad_id,
    adset_id, form_id, page_id, meta_lead_id, fbclid, gclid, utm_source, utm_medium, utm_campaign,
    utm_term, utm_content, landing_page, client_user_agent, department, problem, city, is_test)
  VALUES (
    v_hospital.id, tracking_new_code(v_hospital.id), tracking_clean(p_lead->>'name'),
    CASE WHEN length(v_key) = 10 THEN '+91' || v_key ELSE '+' || v_key END,
    p_lead->>'source', tracking_clean(p_lead->>'campaign'), tracking_clean(p_lead->>'campaign_id', 40),
    tracking_clean(p_lead->>'ad_id', 40), tracking_clean(p_lead->>'adset_id', 40),
    tracking_clean(p_lead->>'form_id', 40), tracking_clean(p_lead->>'page_id', 40), v_form,
    tracking_clean(p_lead->>'fbclid', 500), tracking_clean(p_lead->>'gclid', 500),
    tracking_clean(p_lead->>'utm_source'), tracking_clean(p_lead->>'utm_medium'),
    tracking_clean(p_lead->>'utm_campaign'), tracking_clean(p_lead->>'utm_term'),
    tracking_clean(p_lead->>'utm_content'), tracking_clean(p_lead->>'landing_page', 500),
    tracking_clean(p_lead->>'client_user_agent', 500), tracking_clean(p_lead->>'department'),
    tracking_clean(p_lead->>'problem', 500), tracking_clean(p_lead->>'city'), v_hospital.is_test)
  RETURNING * INTO v_lead;

  PERFORM tracking_event(v_lead, 'created', NULL, NULL, NULL, jsonb_build_object('source', v_lead.source));
  PERFORM tracking_log(v_hospital.id, 'create', 'lead', v_lead.id, v_lead.lead_code,
                       jsonb_build_object('source', v_lead.source));
  RETURN jsonb_build_object('lead_id', v_lead.id, 'lead_code', v_lead.lead_code, 'created', TRUE);
END;
$$;

-- ------------------------------------------------------------
-- WhatsApp: as in 077, plus the message text, which may carry the code of
-- a shared link or of the website form the patient just filled in.
-- The app that runs until the next deploy still calls it with four values.
-- ------------------------------------------------------------
DROP FUNCTION IF EXISTS public.tracking_inbound_lead(UUID, UUID, UUID, JSONB);
CREATE OR REPLACE FUNCTION public.tracking_inbound_lead(
  p_account_id UUID, p_contact_id UUID, p_conversation_id UUID, p_referral JSONB DEFAULT NULL,
  p_text TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital hospitals;
  v_contact contacts;
  v_mobile TEXT;
  v_lead leads;
  v_link tracking_links;
  v_ref TEXT := upper(substring(left(p_text, 1000) FROM '(?i)\mref:\s*([a-z]{2,6}-[a-z0-9]{5}|[a-z0-9]{6})\M'));
  v_is_ad BOOLEAN := COALESCE(p_referral->>'source_type' = 'ad' OR p_referral ? 'ctwa_clid', FALSE);
  v_source TEXT;
BEGIN
  SELECT * INTO v_hospital FROM hospitals WHERE account_id = p_account_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_contact FROM contacts WHERE id = p_contact_id AND account_id = p_account_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  v_mobile := NULLIF(regexp_replace(COALESCE(v_contact.phone, ''), '\D', '', 'g'), '');
  IF v_mobile IS NOT NULL THEN
    v_mobile := '+' || v_mobile;
  END IF;
  SELECT * INTO v_link FROM tracking_links WHERE hospital_id = v_hospital.id AND code = v_ref;
  -- What Meta says about the ad outranks a code in the text.
  v_source := CASE WHEN v_is_ad THEN 'Meta Ad' ELSE COALESCE(v_link.source, 'WhatsApp') END;

  -- Two messages from a new number can be processed at the same moment.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_hospital.id::text || COALESCE(tracking_mobile_key(v_mobile), p_contact_id::text), 0));

  SELECT * INTO v_lead FROM leads
  WHERE hospital_id = v_hospital.id
    AND stage NOT IN ('Completed', 'Lost', 'Disqualified')
    AND (mobile_key = tracking_mobile_key(v_mobile)
         OR contact_id = p_contact_id
         OR conversation_id = p_conversation_id)
  ORDER BY (mobile_key IS NOT DISTINCT FROM tracking_mobile_key(v_mobile)) DESC, created_at
  LIMIT 1;

  -- The form was filled in with one number and WhatsApp opened on another.
  -- Only a fresh website lead nobody has written from yet can be claimed.
  IF NOT FOUND THEN
    SELECT * INTO v_lead FROM leads
    WHERE hospital_id = v_hospital.id AND lead_code = v_ref AND conversation_id IS NULL
      AND landing_page IS NOT NULL AND created_at > NOW() - INTERVAL '2 days'
      AND stage NOT IN ('Completed', 'Lost', 'Disqualified')
    FOR UPDATE;
  END IF;

  IF v_lead.id IS NOT NULL THEN
    IF v_lead.conversation_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM leads WHERE conversation_id = p_conversation_id
        AND stage NOT IN ('Completed', 'Lost', 'Disqualified')
    ) THEN
      UPDATE leads SET conversation_id = p_conversation_id, contact_id = p_contact_id
      WHERE id = v_lead.id;
    END IF;
    IF (v_is_ad AND p_referral->>'ctwa_clid' IS DISTINCT FROM v_lead.ctwa_clid)
       OR (v_link.id IS NOT NULL AND v_link.code IS DISTINCT FROM v_lead.link_code) THEN
      PERFORM tracking_touch(v_lead, v_source, jsonb_strip_nulls(jsonb_build_object(
        'ctwa_clid', p_referral->>'ctwa_clid', 'ad_id', p_referral->>'source_id',
        'link_code', v_link.code, 'campaign', v_link.campaign)));
    END IF;
    RETURN jsonb_build_object('lead_id', v_lead.id, 'lead_code', v_lead.lead_code, 'created', FALSE);
  END IF;

  INSERT INTO leads (hospital_id, lead_code, patient_name, patient_mobile, source, campaign, ad_id,
                     ctwa_clid, link_code, contact_id, conversation_id, is_test)
  VALUES (v_hospital.id, tracking_new_code(v_hospital.id),
          -- The webhook stores the number as the name when there is none.
          CASE WHEN regexp_replace(COALESCE(v_contact.name, ''), '[\d\s+()-]', '', 'g') = ''
               THEN NULL ELSE tracking_clean(v_contact.name) END,
          v_mobile, v_source, v_link.campaign,
          CASE WHEN v_is_ad THEN p_referral->>'source_id' END,
          p_referral->>'ctwa_clid', v_link.code,
          p_contact_id, p_conversation_id, v_hospital.is_test)
  RETURNING * INTO v_lead;

  PERFORM tracking_event(v_lead, 'created', NULL, NULL, NULL, jsonb_build_object('source', v_lead.source));
  PERFORM tracking_log(v_hospital.id, 'create', 'lead', v_lead.id, v_lead.lead_code,
                       jsonb_build_object('source', v_lead.source));
  RETURN jsonb_build_object('lead_id', v_lead.id, 'lead_code', v_lead.lead_code, 'created', TRUE);
END;
$$;

-- As in 077, except that the answer at reception no longer replaces the
-- source the lead was saved with.
CREATE OR REPLACE FUNCTION public.tracking_mark_arrived(
  p_lead_id UUID, p_source TEXT, p_uhid TEXT,
  p_department TEXT DEFAULT NULL, p_doctor TEXT DEFAULT NULL,
  p_confirm_duplicate BOOLEAN DEFAULT FALSE
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner', 'admin', 'reception']);
  v_uhid TEXT := upper(tracking_clean(p_uhid, 40));
  v_old leads;
  v_lead leads;
  v_duplicate JSONB;
  v_details JSONB;
BEGIN
  SELECT * INTO v_old FROM leads
  WHERE id = p_lead_id AND hospital_id = v_hospital FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lead not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_old.stage NOT IN ('New', 'Contacted', 'Qualified', 'Appointment Booked') THEN
    RAISE EXCEPTION 'This lead is already %', v_old.stage USING ERRCODE = '22023';
  END IF;
  IF tracking_clean(p_source) IS NULL THEN
    RAISE EXCEPTION 'Choose the source' USING ERRCODE = '22023';
  END IF;
  IF v_uhid IS NULL THEN
    RAISE EXCEPTION 'UHID is required' USING ERRCODE = '22023';
  END IF;
  v_duplicate := tracking_uhid_owner(v_hospital, v_uhid, v_old.id);
  IF v_duplicate IS NOT NULL AND NOT COALESCE(p_confirm_duplicate, FALSE) THEN
    RETURN jsonb_build_object('saved', FALSE, 'duplicate_uhid', v_duplicate);
  END IF;

  UPDATE leads SET
    stage = 'Visited', arrived_at = NOW(), uhid = v_uhid, stated_source = tracking_clean(p_source, 40),
    department = COALESCE(tracking_clean(p_department), department),
    doctor_name = COALESCE(tracking_clean(p_doctor), doctor_name),
    next_action_at = NULL
  WHERE id = v_old.id RETURNING * INTO v_lead;
  UPDATE appointments SET status = 'Arrived', doctor_name = COALESCE(v_lead.doctor_name, doctor_name)
  WHERE lead_id = v_lead.id AND status = 'Booked';

  v_details := jsonb_build_object('source', v_lead.source, 'stated_source', v_lead.stated_source,
                                  'duplicate_uhid', v_duplicate IS NOT NULL);
  PERFORM tracking_event(v_lead, 'arrived', v_old.stage, NULL, NULL, v_details);
  PERFORM tracking_log(v_hospital, 'change', 'lead', v_lead.id, v_lead.lead_code, v_details || jsonb_build_object(
    'event', 'arrived', 'from_stage', v_old.stage, 'to_stage', 'Visited'));
  RETURN jsonb_build_object('saved', TRUE, 'lead_id', v_lead.id, 'lead_code', v_lead.lead_code);
END;
$$;

-- As in 080, plus the new columns.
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
           l.stated_source, l.campaign, l.campaign_id, l.adset_id, l.ad_id, l.form_id, l.page_id,
           l.meta_lead_id, l.ctwa_clid, l.fbclid, l.gclid, l.utm_source, l.utm_medium,
           l.utm_campaign, l.utm_term, l.utm_content, l.landing_page, l.link_code,
           l.department, l.problem, l.area, l.city,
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

REVOKE ALL ON FUNCTION
  public.tracking_keep_source(),
  public.tracking_touch(leads, TEXT, JSONB),
  public.tracking_intake_lead(UUID, JSONB),
  public.tracking_inbound_lead(UUID, UUID, UUID, JSONB, TEXT)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.tracking_intake_lead(UUID, JSONB),
  public.tracking_inbound_lead(UUID, UUID, UUID, JSONB, TEXT)
TO service_role;
