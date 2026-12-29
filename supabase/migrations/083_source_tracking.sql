-- ============================================================
-- 083_source_tracking.sql — the owner's list of sources
--
-- Adds Facebook, GBP (Google Business Profile) and Google Ads. The two old
-- names, 'Google' and 'Reception-Digital', stay valid for the leads that
-- already have them; nothing gives them to a new lead any more, except an
-- old shared link made for 'Google'. No existing lead is changed.
-- ============================================================

ALTER TABLE public.leads DROP CONSTRAINT IF EXISTS leads_source_check;
ALTER TABLE public.leads ADD CONSTRAINT leads_source_check CHECK (source IN (
  'Instagram', 'Facebook', 'Meta Ad', 'Website', 'GBP', 'Google Ads', 'WhatsApp', 'Walk-in',
  'Referral', 'Call', 'Other', 'Google', 'Reception-Digital'));

ALTER TABLE public.tracking_links DROP CONSTRAINT IF EXISTS tracking_links_source_check;
ALTER TABLE public.tracking_links ADD CONSTRAINT tracking_links_source_check CHECK (source IN (
  'Instagram', 'Facebook', 'Meta Ad', 'Website', 'GBP', 'Google Ads', 'WhatsApp', 'Referral',
  'Other', 'Google'));

-- The page with the enquiry form; the links to share are built on it.
ALTER TABLE public.hospital_meta ADD COLUMN IF NOT EXISTS form_url TEXT;

-- ------------------------------------------------------------
-- Choosing and correcting a source by hand
-- ------------------------------------------------------------

-- What a person may choose. The old names are not offered again.
CREATE OR REPLACE FUNCTION public.tracking_pick_source(p_source TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
BEGIN
  IF tracking_clean(p_source) IS NULL OR tracking_clean(p_source) NOT IN (
    'Instagram', 'Facebook', 'Meta Ad', 'Website', 'GBP', 'Google Ads', 'WhatsApp', 'Walk-in',
    'Referral', 'Call', 'Other') THEN
    RAISE EXCEPTION 'Choose the source' USING ERRCODE = '22023';
  END IF;
  RETURN tracking_clean(p_source);
END;
$$;

-- As in 081, except that a source may be corrected through tracking_set_source.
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
    -- tracking_set_source, for this one lead, and it writes the old value down.
    CONTINUE WHEN v_col = 'source' AND current_setting('tracking.correcting', TRUE) = OLD.id::text;
    IF v_old->>v_col IS NOT NULL AND v_new->>v_col IS DISTINCT FROM v_old->>v_col THEN
      RAISE EXCEPTION 'The saved % of a lead cannot be changed', v_col USING ERRCODE = '42501';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

-- The click IDs and link marks stay as they came, so a correction never
-- changes what Meta is told.
CREATE OR REPLACE FUNCTION public.tracking_set_source(p_lead_id UUID, p_source TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner', 'admin', 'caller', 'reception']);
  v_source TEXT := tracking_pick_source(p_source);
  v_old leads;
BEGIN
  SELECT * INTO v_old FROM leads WHERE id = p_lead_id AND hospital_id = v_hospital FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lead not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_old.source <> v_source THEN
    PERFORM set_config('tracking.correcting', v_old.id::text, TRUE);
    UPDATE leads SET source = v_source WHERE id = v_old.id;
    PERFORM set_config('tracking.correcting', '', TRUE);
    PERFORM tracking_log(v_hospital, 'change', 'lead', v_old.id, v_old.lead_code, jsonb_build_object(
      'event', 'changed the source of', 'source_before', v_old.source, 'source', v_source));
  END IF;
  RETURN jsonb_build_object('source', v_source);
END;
$$;

-- As in 077, except that reception must choose the source.
CREATE OR REPLACE FUNCTION public.tracking_walk_in(
  p_name TEXT, p_mobile TEXT, p_uhid TEXT,
  p_source TEXT DEFAULT NULL,  -- needed: refused when left out
  p_attendant_mobile TEXT DEFAULT NULL, p_age INTEGER DEFAULT NULL,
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
  v_key TEXT := tracking_mobile_key(p_mobile);
  v_source TEXT := tracking_pick_source(p_source);
  v_lead leads;
  v_duplicate JSONB;
BEGIN
  IF tracking_clean(p_name) IS NULL THEN
    RAISE EXCEPTION 'Patient name is required' USING ERRCODE = '22023';
  END IF;
  IF v_key IS NULL OR length(v_key) NOT BETWEEN 10 AND 15 THEN
    RAISE EXCEPTION 'Enter a valid mobile number' USING ERRCODE = '22023';
  END IF;
  IF v_uhid IS NULL THEN
    RAISE EXCEPTION 'UHID is required' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_hospital::text || v_key, 0));
  SELECT * INTO v_lead FROM leads
  WHERE hospital_id = v_hospital AND mobile_key = v_key
    AND stage NOT IN ('Completed', 'Lost', 'Disqualified');
  IF FOUND THEN
    RETURN jsonb_build_object('saved', FALSE, 'existing_lead', jsonb_build_object(
      'id', v_lead.id, 'lead_code', v_lead.lead_code,
      'patient_name', v_lead.patient_name, 'stage', v_lead.stage));
  END IF;
  v_duplicate := tracking_uhid_owner(v_hospital, v_uhid, NULL);
  IF v_duplicate IS NOT NULL AND NOT COALESCE(p_confirm_duplicate, FALSE) THEN
    RETURN jsonb_build_object('saved', FALSE, 'duplicate_uhid', v_duplicate);
  END IF;

  INSERT INTO leads (hospital_id, lead_code, patient_name, patient_mobile, attendant_mobile, age,
                     source, department, doctor_name, uhid, stage, arrived_at, is_test, created_by)
  SELECT h.id, tracking_new_code(h.id), tracking_clean(p_name),
         CASE WHEN length(v_key) = 10 THEN '+91' || v_key ELSE '+' || v_key END,
         tracking_clean(p_attendant_mobile, 20), p_age,
         v_source,
         tracking_clean(p_department), tracking_clean(p_doctor), v_uhid, 'Visited', NOW(),
         h.is_test, auth.uid()
  FROM hospitals h WHERE h.id = v_hospital
  RETURNING * INTO v_lead;

  PERFORM tracking_event(v_lead, 'created', NULL, NULL, NULL, jsonb_build_object('source', v_lead.source));
  PERFORM tracking_log(v_hospital, 'create', 'lead', v_lead.id, v_lead.lead_code, jsonb_build_object(
    'event', 'created at reception', 'source', v_lead.source, 'duplicate_uhid', v_duplicate IS NOT NULL));
  RETURN jsonb_build_object('saved', TRUE, 'lead_id', v_lead.id, 'lead_code', v_lead.lead_code);
END;
$$;

-- As in 077, plus a filter by source. The counts stay those of the whole
-- queue, so a filter never hides that leads are waiting.
DROP FUNCTION IF EXISTS public.tracking_queue(TEXT);
CREATE OR REPLACE FUNCTION public.tracking_queue(p_tab TEXT, p_source TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner', 'admin', 'caller']);
  v_senior BOOLEAN := hospital_role(v_hospital) IN ('owner', 'admin');
  v_tz TEXT;
  v_tomorrow TIMESTAMPTZ;
  v_result JSONB;
BEGIN
  IF COALESCE(p_tab, '') NOT IN ('new', 'followup', 'no_answer', 'tomorrow', 'visited') THEN
    RAISE EXCEPTION 'Unknown queue' USING ERRCODE = '22023';
  END IF;
  -- After the visit only the owner / admin moves a lead on.
  IF p_tab = 'visited' AND NOT v_senior THEN
    RAISE EXCEPTION 'Your role is not allowed to do this' USING ERRCODE = '42501';
  END IF;
  SELECT timezone INTO v_tz FROM hospitals WHERE id = v_hospital;
  v_tomorrow := (date_trunc('day', NOW() AT TIME ZONE v_tz) + INTERVAL '1 day') AT TIME ZONE v_tz;

  WITH base AS (
    SELECT l.*, a.scheduled_at,
      (l.stage IN ('Visited', 'Treatment Started')) AS in_visited,
      (l.stage = 'New' AND l.last_called_at IS NULL) AS in_new,
      (l.last_called_at IS NOT NULL AND l.arrived_at IS NULL
        AND l.last_outcome IN ('No Answer', 'Busy', 'Switched Off')) AS in_no_answer,
      (l.last_called_at IS NOT NULL AND l.arrived_at IS NULL
        AND l.last_outcome NOT IN ('No Answer', 'Busy', 'Switched Off')
        AND l.next_action_at < v_tomorrow) AS in_followup,
      COALESCE(a.scheduled_at >= v_tomorrow
        AND a.scheduled_at < v_tomorrow + INTERVAL '1 day', FALSE) AS in_tomorrow
    FROM leads l
    LEFT JOIN appointments a ON a.lead_id = l.id AND a.status = 'Booked'
    WHERE l.hospital_id = v_hospital
      AND l.stage IN ('New', 'Contacted', 'Qualified', 'Appointment Booked', 'Visited', 'Treatment Started')
  ), picked AS (
    SELECT * FROM base
    WHERE CASE p_tab WHEN 'new' THEN in_new WHEN 'followup' THEN in_followup
                     WHEN 'no_answer' THEN in_no_answer WHEN 'visited' THEN in_visited
                     ELSE in_tomorrow END
      AND (tracking_clean(p_source) IS NULL OR source = p_source)
    ORDER BY CASE p_tab WHEN 'new' THEN created_at WHEN 'tomorrow' THEN scheduled_at
                        WHEN 'visited' THEN arrived_at ELSE next_action_at END
    LIMIT 100
  )
  SELECT jsonb_build_object(
    'counts', (SELECT jsonb_build_object(
      'new', count(*) FILTER (WHERE in_new),
      'followup', count(*) FILTER (WHERE in_followup),
      'no_answer', count(*) FILTER (WHERE in_no_answer),
      'tomorrow', count(*) FILTER (WHERE in_tomorrow),
      'visited', CASE WHEN v_senior THEN count(*) FILTER (WHERE in_visited) END,
      'late_new', count(*) FILTER (WHERE in_new AND created_at < NOW() - INTERVAL '15 minutes')
    ) FROM base),
    'rows', COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'id', id, 'lead_code', lead_code, 'patient_name', patient_name,
      'mobile_masked', tracking_mask(patient_mobile), 'source', source,
      'department', department, 'problem', problem, 'stage', stage, 'tags', tags,
      'last_outcome', last_outcome, 'call_count', call_count,
      'next_action_at', next_action_at, 'scheduled_at', scheduled_at,
      'created_at', created_at, 'arrived_at', arrived_at, 'is_test', is_test,
      'is_late', in_new AND created_at < NOW() - INTERVAL '15 minutes'
    ) ORDER BY CASE p_tab WHEN 'new' THEN created_at WHEN 'tomorrow' THEN scheduled_at
                          WHEN 'visited' THEN arrived_at ELSE next_action_at END) FROM picked), '[]'::jsonb)
  ) INTO v_result;

  -- The screen refreshes itself; one line per person per 10 minutes is enough.
  IF NOT EXISTS (
    SELECT 1 FROM tracking_audit_log
    WHERE hospital_id = v_hospital AND actor_id = auth.uid() AND action = 'list'
      AND details->>'queue' = p_tab AND created_at > NOW() - INTERVAL '10 minutes'
  ) THEN
    PERFORM tracking_log(v_hospital, 'list', 'queue', NULL, NULL, jsonb_build_object(
      'queue', p_tab, 'rows', jsonb_array_length(v_result->'rows')));
  END IF;
  RETURN v_result;
END;
$$;

-- ------------------------------------------------------------
-- Setup: as in 082, plus the address of the form page
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tracking_setup()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner']);
BEGIN
  RETURN (
    SELECT jsonb_build_object(
      'hospital', h.name, 'is_test', h.is_test,
      'work_start', to_char(h.work_start, 'HH24:MI'), 'work_end', to_char(h.work_end, 'HH24:MI'),
      'mode', COALESCE(m.mode, 'off'), 'dataset_id', m.dataset_id, 'wa_dataset_id', m.wa_dataset_id,
      'test_event_code', m.test_event_code, 'tested_at', m.tested_at, 'page_id', m.page_id,
      'whatsapp_number', m.whatsapp_number, 'form_url', m.form_url,
      'has_access_token', m.access_token IS NOT NULL, 'has_page_token', m.page_token IS NOT NULL,
      'has_leadgen_verify_token', m.leadgen_verify_token IS NOT NULL,
      'has_intake_key', m.intake_key_hash IS NOT NULL,
      'links', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'code', code, 'label', label, 'source', source, 'campaign', campaign) ORDER BY created_at DESC)
        FROM tracking_links WHERE hospital_id = h.id), '[]'::jsonb))
    FROM hospitals h LEFT JOIN hospital_meta m ON m.hospital_id = h.id WHERE h.id = v_hospital);
END;
$$;

CREATE OR REPLACE FUNCTION public.tracking_save_setup(p_changes JSONB)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_fields CONSTANT TEXT[] := ARRAY[
    'mode', 'dataset_id', 'wa_dataset_id', 'access_token', 'test_event_code', 'page_id', 'page_token',
    'leadgen_verify_token', 'intake_key_hash', 'whatsapp_number', 'form_url', 'work_start', 'work_end'];
  v_hospital UUID := tracking_require(ARRAY['owner']);
  v_is_test BOOLEAN;
  v_old hospital_meta;
  v_new hospital_meta;
  v_field TEXT;
BEGIN
  FOR v_field IN SELECT jsonb_object_keys(p_changes) LOOP
    IF NOT v_field = ANY (c_fields) THEN
      RAISE EXCEPTION 'Unknown setting %', v_field USING ERRCODE = '22023';
    END IF;
  END LOOP;

  UPDATE hospitals SET
    work_start = COALESCE((p_changes->>'work_start')::time, work_start),
    work_end = COALESCE((p_changes->>'work_end')::time, work_end)
  WHERE id = v_hospital RETURNING is_test INTO v_is_test;

  INSERT INTO hospital_meta (hospital_id, account_id)
  SELECT id, account_id FROM hospitals WHERE id = v_hospital ON CONFLICT (hospital_id) DO NOTHING;
  SELECT * INTO v_old FROM hospital_meta WHERE hospital_id = v_hospital FOR UPDATE;
  v_new := jsonb_populate_record(v_old, p_changes - ARRAY['work_start', 'work_end']);

  -- A new dataset or token has proved nothing yet.
  IF (v_new.dataset_id, v_new.wa_dataset_id) IS DISTINCT FROM (v_old.dataset_id, v_old.wa_dataset_id)
     OR p_changes ? 'access_token' THEN
    v_new.tested_at := NULL;
    IF v_new.mode = 'live' THEN
      v_new.mode := 'off';
    END IF;
  END IF;
  IF v_new.mode <> 'off' AND (v_new.dataset_id IS NULL OR v_new.access_token IS NULL) THEN
    RAISE EXCEPTION 'Save the dataset ID and access token first' USING ERRCODE = '22023';
  END IF;
  IF v_new.mode = 'test' AND v_new.test_event_code IS NULL THEN
    RAISE EXCEPTION 'Test mode needs the test event code from Events Manager' USING ERRCODE = '22023';
  END IF;
  IF v_new.mode = 'live' AND v_is_test THEN
    RAISE EXCEPTION 'A test hospital can only use test mode' USING ERRCODE = '22023';
  END IF;
  IF v_new.mode = 'live' AND v_new.tested_at IS NULL THEN
    RAISE EXCEPTION 'Send a test event first, and check it in Events Manager' USING ERRCODE = '22023';
  END IF;

  UPDATE hospital_meta SET
    mode = v_new.mode, dataset_id = v_new.dataset_id, wa_dataset_id = v_new.wa_dataset_id,
    access_token = v_new.access_token, test_event_code = v_new.test_event_code,
    tested_at = v_new.tested_at, page_id = v_new.page_id, page_token = v_new.page_token,
    leadgen_verify_token = v_new.leadgen_verify_token, intake_key_hash = v_new.intake_key_hash,
    whatsapp_number = v_new.whatsapp_number, form_url = v_new.form_url, updated_at = NOW()
  WHERE id = v_old.id;
  -- Names of the fields, never their values.
  PERFORM tracking_log(v_hospital, 'change', 'setup', NULL, NULL, jsonb_build_object(
    'event', 'changed Meta and website setup',
    'fields', (SELECT jsonb_agg(k ORDER BY k) FROM jsonb_object_keys(p_changes) k),
    'mode', v_new.mode));
END;
$$;

-- ------------------------------------------------------------
-- Function grants
-- ------------------------------------------------------------
REVOKE ALL ON FUNCTION public.tracking_pick_source(TEXT) FROM PUBLIC, anon, authenticated;
DO $$
DECLARE
  v_fn TEXT;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY['tracking_set_source(UUID, TEXT)', 'tracking_queue(TEXT, TEXT)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon', v_fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', v_fn);
  END LOOP;
END $$;
