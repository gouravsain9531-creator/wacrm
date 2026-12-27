-- ============================================================
-- 077_tracking_leads.sql — lead tracking core
--
-- Tables: leads, lead_notes, lead_events, appointments.
--
-- Access model, in two layers:
--   1. RLS on every table: a row is visible only to a member of its
--      hospital, and there is no client write policy at all.
--   2. Client roles hold no table privilege either. Everything goes
--      through the functions below, which check the caller's role, work
--      only on the caller's current hospital, and write the audit log.
--      A direct table read would be a view nobody can account for.
-- ============================================================

-- "+91 98765 43210", "098765 43210" and "9876543210" are one person.
CREATE OR REPLACE FUNCTION public.tracking_mobile_key(p_mobile TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN d = '' THEN NULL
    WHEN length(d) = 12 AND left(d, 2) = '91' THEN right(d, 10)
    WHEN length(d) = 11 AND left(d, 1) = '0' THEN right(d, 10)
    ELSE d
  END
  FROM (SELECT regexp_replace(COALESCE(p_mobile, ''), '\D', '', 'g') AS d) s;
$$;

CREATE TABLE IF NOT EXISTS public.leads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id UUID NOT NULL REFERENCES public.hospitals(id) ON DELETE RESTRICT,
  lead_code TEXT NOT NULL UNIQUE,
  patient_name TEXT,
  age SMALLINT CHECK (age BETWEEN 0 AND 120),
  patient_mobile TEXT,
  attendant_mobile TEXT,
  mobile_key TEXT GENERATED ALWAYS AS (public.tracking_mobile_key(patient_mobile)) STORED,
  attendant_key TEXT GENERATED ALWAYS AS (public.tracking_mobile_key(attendant_mobile)) STORED,
  source TEXT NOT NULL CHECK (source IN (
    'Meta Ad', 'WhatsApp', 'Instagram', 'Website', 'Google', 'Call',
    'Walk-in', 'Reception-Digital', 'Referral', 'Other')),
  campaign TEXT,
  ad_id TEXT,
  meta_lead_id TEXT,
  ctwa_clid TEXT,
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  utm_term TEXT,
  utm_content TEXT,
  department TEXT,
  problem TEXT,
  area TEXT,
  city TEXT,
  stage TEXT NOT NULL DEFAULT 'New' CHECK (stage IN (
    'New', 'Contacted', 'Qualified', 'Appointment Booked', 'Visited',
    'Treatment Started', 'Completed', 'Lost', 'Disqualified')),
  lost_reason TEXT,
  tags TEXT[] NOT NULL DEFAULT '{}',
  assigned_caller UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  next_action_at TIMESTAMPTZ,
  last_outcome TEXT CHECK (last_outcome IN (
    'Connected', 'No Answer', 'Busy', 'Switched Off', 'Wrong Number', 'Call Back Later')),
  last_called_at TIMESTAMPTZ,
  call_count INTEGER NOT NULL DEFAULT 0,
  uhid TEXT,
  doctor_name TEXT,
  arrived_at TIMESTAMPTZ,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  is_test BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (hospital_id, id),
  CONSTRAINT leads_final_has_reason
    CHECK (stage NOT IN ('Lost', 'Disqualified') OR NULLIF(btrim(lost_reason), '') IS NOT NULL),
  CONSTRAINT leads_visited_has_arrival
    CHECK (stage NOT IN ('Visited', 'Treatment Started', 'Completed')
           OR (arrived_at IS NOT NULL AND uhid IS NOT NULL))
);

-- One open lead per mobile (and per WhatsApp chat, for senders whose
-- number Meta withholds). A closed lead does not block a new one.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_open_mobile
  ON public.leads(hospital_id, mobile_key)
  WHERE mobile_key IS NOT NULL AND stage NOT IN ('Completed', 'Lost', 'Disqualified');
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_open_conversation
  ON public.leads(conversation_id)
  WHERE conversation_id IS NOT NULL AND stage NOT IN ('Completed', 'Lost', 'Disqualified');
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_meta_lead
  ON public.leads(hospital_id, meta_lead_id) WHERE meta_lead_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_leads_queue ON public.leads(hospital_id, stage, next_action_at);
CREATE INDEX IF NOT EXISTS idx_leads_created ON public.leads(hospital_id, created_at);
CREATE INDEX IF NOT EXISTS idx_leads_uhid ON public.leads(hospital_id, uhid) WHERE uhid IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_leads_contact ON public.leads(contact_id);

DROP TRIGGER IF EXISTS set_updated_at ON public.leads;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.leads
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- (hospital_id, lead_id) keys below make it impossible for a child row
-- to belong to one hospital and its lead to another.
CREATE TABLE IF NOT EXISTS public.lead_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id UUID NOT NULL,
  lead_id UUID NOT NULL,
  author_id UUID,
  author_name TEXT NOT NULL,
  author_role TEXT NOT NULL,
  body TEXT NOT NULL CHECK (btrim(body) <> '' AND length(body) <= 4000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (hospital_id, lead_id) REFERENCES public.leads(hospital_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_lead_notes_lead ON public.lead_notes(lead_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.lead_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id UUID NOT NULL,
  lead_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('created', 'call', 'arrived', 'stage')),
  from_stage TEXT,
  to_stage TEXT NOT NULL,
  outcome TEXT,
  reason TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor_id UUID,
  actor_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (hospital_id, lead_id) REFERENCES public.leads(hospital_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_lead_events_lead ON public.lead_events(lead_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_lead_events_hospital ON public.lead_events(hospital_id, created_at);

CREATE TABLE IF NOT EXISTS public.appointments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id UUID NOT NULL,
  lead_id UUID NOT NULL,
  scheduled_at TIMESTAMPTZ NOT NULL,
  department TEXT,
  doctor_name TEXT,
  status TEXT NOT NULL DEFAULT 'Booked'
    CHECK (status IN ('Booked', 'Rescheduled', 'Arrived', 'Cancelled')),
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (hospital_id, lead_id) REFERENCES public.leads(hospital_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_one_active
  ON public.appointments(lead_id) WHERE status = 'Booked';
CREATE INDEX IF NOT EXISTS idx_appointments_schedule
  ON public.appointments(hospital_id, scheduled_at) WHERE status = 'Booked';
DROP TRIGGER IF EXISTS set_updated_at ON public.appointments;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.appointments
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

DO $$
DECLARE
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['leads', 'lead_notes', 'lead_events', 'appointments'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_select', v_table);
    -- Undo 064's default grant to authenticated.
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', v_table);
  END LOOP;
  FOREACH v_table IN ARRAY ARRAY['lead_notes', 'lead_events'] LOOP
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON public.%I FROM service_role', v_table);
    EXECUTE format('DROP TRIGGER IF EXISTS append_only ON public.%I', v_table);
    EXECUTE format(
      'CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.tracking_append_only()',
      v_table);
  END LOOP;
END $$;

-- Reception sees leads and appointments but not what callers wrote.
CREATE POLICY leads_select ON public.leads FOR SELECT
  USING (public.hospital_role(hospital_id) IN ('owner', 'admin', 'caller', 'reception'));
CREATE POLICY appointments_select ON public.appointments FOR SELECT
  USING (public.hospital_role(hospital_id) IN ('owner', 'admin', 'caller', 'reception'));
CREATE POLICY lead_notes_select ON public.lead_notes FOR SELECT
  USING (public.hospital_role(hospital_id) IN ('owner', 'admin', 'caller'));
CREATE POLICY lead_events_select ON public.lead_events FOR SELECT
  USING (public.hospital_role(hospital_id) IN ('owner', 'admin', 'caller'));

-- ============================================================
-- Internal helpers
-- ============================================================

-- The caller's current hospital, provided their role there is allowed.
CREATE OR REPLACE FUNCTION public.tracking_require(p_roles TEXT[])
RETURNS UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := current_hospital();
BEGIN
  IF v_hospital IS NULL THEN
    RAISE EXCEPTION 'No hospital is linked to your login' USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE(hospital_role(v_hospital) = ANY (p_roles), FALSE) THEN
    RAISE EXCEPTION 'Your role is not allowed to do this' USING ERRCODE = '42501';
  END IF;
  RETURN v_hospital;
END;
$$;

CREATE OR REPLACE FUNCTION public.tracking_actor_name()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT COALESCE(NULLIF(full_name, ''), email) FROM profiles WHERE user_id = auth.uid()),
    'System');
$$;

CREATE OR REPLACE FUNCTION public.tracking_new_code(p_hospital_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  -- 32 symbols, no 0/O/1/I.
  c_alphabet CONSTANT TEXT := '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  v_prefix TEXT;
  v_bytes BYTEA;
  v_code TEXT;
BEGIN
  SELECT code INTO v_prefix FROM hospitals WHERE id = p_hospital_id;
  LOOP
    v_bytes := uuid_send(gen_random_uuid());
    v_code := v_prefix || '-';
    FOR i IN 0..4 LOOP
      v_code := v_code || substr(c_alphabet, get_byte(v_bytes, i) % 32 + 1, 1);
    END LOOP;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM leads WHERE lead_code = v_code);
  END LOOP;
  RETURN v_code;
END;
$$;

CREATE OR REPLACE FUNCTION public.tracking_event(
  p_lead leads, p_kind TEXT, p_from TEXT, p_outcome TEXT, p_reason TEXT, p_details JSONB
) RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO lead_events
    (hospital_id, lead_id, kind, from_stage, to_stage, outcome, reason, details, actor_id, actor_name)
  VALUES (p_lead.hospital_id, p_lead.id, p_kind, p_from, p_lead.stage, p_outcome, p_reason,
          COALESCE(p_details, '{}'::jsonb), auth.uid(), tracking_actor_name());
$$;

CREATE OR REPLACE FUNCTION public.tracking_mask(p_mobile TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN COALESCE(p_mobile, '') = '' THEN NULL
              ELSE '••••••' || right(regexp_replace(p_mobile, '\D', '', 'g'), 4) END;
$$;

CREATE OR REPLACE FUNCTION public.tracking_clean(p_text TEXT, p_max INTEGER DEFAULT 200)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT NULLIF(left(btrim(COALESCE(p_text, '')), p_max), '');
$$;

-- ============================================================
-- WhatsApp inbound (service role only, called by the webhook)
-- ============================================================
CREATE OR REPLACE FUNCTION public.tracking_inbound_lead(
  p_account_id UUID, p_contact_id UUID, p_conversation_id UUID, p_referral JSONB DEFAULT NULL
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
  v_is_ad BOOLEAN := COALESCE(p_referral->>'source_type' = 'ad' OR p_referral ? 'ctwa_clid', FALSE);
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

  IF FOUND THEN
    IF v_lead.conversation_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM leads WHERE conversation_id = p_conversation_id
        AND stage NOT IN ('Completed', 'Lost', 'Disqualified')
    ) THEN
      UPDATE leads SET conversation_id = p_conversation_id, contact_id = p_contact_id
      WHERE id = v_lead.id;
    END IF;
    RETURN jsonb_build_object('lead_id', v_lead.id, 'lead_code', v_lead.lead_code, 'created', FALSE);
  END IF;

  INSERT INTO leads (hospital_id, lead_code, patient_name, patient_mobile, source, ad_id,
                     ctwa_clid, contact_id, conversation_id, is_test)
  VALUES (v_hospital.id, tracking_new_code(v_hospital.id),
          -- The webhook stores the number as the name when there is none.
          CASE WHEN regexp_replace(COALESCE(v_contact.name, ''), '[\d\s+()-]', '', 'g') = ''
               THEN NULL ELSE tracking_clean(v_contact.name) END,
          v_mobile,
          CASE WHEN v_is_ad THEN 'Meta Ad' ELSE 'WhatsApp' END,
          CASE WHEN v_is_ad THEN p_referral->>'source_id' END,
          p_referral->>'ctwa_clid',
          p_contact_id, p_conversation_id, v_hospital.is_test)
  RETURNING * INTO v_lead;

  PERFORM tracking_event(v_lead, 'created', NULL, NULL, NULL, jsonb_build_object('source', v_lead.source));
  PERFORM tracking_log(v_hospital.id, 'create', 'lead', v_lead.id, v_lead.lead_code,
                       jsonb_build_object('source', v_lead.source));
  RETURN jsonb_build_object('lead_id', v_lead.id, 'lead_code', v_lead.lead_code, 'created', TRUE);
END;
$$;

-- ============================================================
-- Caller
-- ============================================================
CREATE OR REPLACE FUNCTION public.tracking_queue(p_tab TEXT)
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

CREATE OR REPLACE FUNCTION public.tracking_open_lead(p_lead_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner', 'admin', 'caller']);
  v_lead leads;
BEGIN
  SELECT * INTO v_lead FROM leads WHERE id = p_lead_id AND hospital_id = v_hospital;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lead not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM tracking_log(v_hospital, 'view', 'lead', v_lead.id, v_lead.lead_code);
  RETURN jsonb_build_object(
    'lead', to_jsonb(v_lead) - ARRAY['mobile_key', 'attendant_key', 'created_by', 'updated_at'],
    'assigned_caller_name', (SELECT full_name FROM profiles WHERE user_id = v_lead.assigned_caller),
    'appointment', (SELECT to_jsonb(a) FROM appointments a WHERE a.lead_id = v_lead.id AND a.status = 'Booked'),
    'timeline', COALESCE((
      SELECT jsonb_agg(t.item ORDER BY t.at DESC) FROM (
        SELECT created_at AS at, jsonb_build_object('type', 'note', 'id', id, 'at', created_at,
          'by', author_name, 'body', body) AS item
        FROM lead_notes WHERE lead_id = v_lead.id
        UNION ALL
        SELECT created_at, jsonb_build_object('type', kind, 'id', id, 'at', created_at,
          'by', actor_name, 'from_stage', from_stage, 'to_stage', to_stage,
          'outcome', outcome, 'reason', reason)
        FROM lead_events WHERE lead_id = v_lead.id
      ) t), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.tracking_save_call(
  p_lead_id UUID,
  p_outcome TEXT,
  p_stage TEXT,
  p_note TEXT DEFAULT NULL,
  p_tags TEXT[] DEFAULT '{}',
  p_next_at TIMESTAMPTZ DEFAULT NULL,
  p_department TEXT DEFAULT NULL,
  p_area TEXT DEFAULT NULL,
  p_city TEXT DEFAULT NULL,
  p_reason TEXT DEFAULT NULL,
  p_patient_name TEXT DEFAULT NULL,
  p_age INTEGER DEFAULT NULL,
  p_problem TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_order CONSTANT TEXT[] := ARRAY['New', 'Contacted', 'Qualified', 'Appointment Booked'];
  v_hospital UUID := tracking_require(ARRAY['owner', 'admin', 'caller']);
  v_old leads;
  v_lead leads;
  v_final BOOLEAN := p_stage IN ('Lost', 'Disqualified');
  v_spoke BOOLEAN := p_outcome IN ('Connected', 'Call Back Later');
  v_note TEXT := tracking_clean(p_note, 4000);
  v_tags TEXT[];
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN
     ('Connected', 'No Answer', 'Busy', 'Switched Off', 'Wrong Number', 'Call Back Later') THEN
    RAISE EXCEPTION 'Choose the call outcome' USING ERRCODE = '22023';
  END IF;
  IF p_stage IS NULL OR NOT (p_stage = ANY (c_order) OR v_final) THEN
    -- Visited and later are set by reception / the owner, never from a call.
    RAISE EXCEPTION 'This stage cannot be set from a call' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_old FROM leads
  WHERE id = p_lead_id AND hospital_id = v_hospital FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lead not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT v_old.stage = ANY (c_order) THEN
    RAISE EXCEPTION 'This lead is already %', v_old.stage USING ERRCODE = '22023';
  END IF;

  IF NOT v_final AND array_position(c_order, p_stage) < array_position(c_order, v_old.stage) THEN
    RAISE EXCEPTION 'Stage cannot go back from % to %', v_old.stage, p_stage USING ERRCODE = '22023';
  END IF;
  IF NOT v_spoke AND NOT v_final AND p_stage <> v_old.stage THEN
    RAISE EXCEPTION 'Nobody spoke on this call, so the stage cannot move forward' USING ERRCODE = '22023';
  END IF;
  IF v_spoke AND p_stage = 'New' THEN
    RAISE EXCEPTION 'You spoke to the patient: choose Contacted or later' USING ERRCODE = '22023';
  END IF;
  IF p_outcome = 'Wrong Number' AND NOT v_final THEN
    RAISE EXCEPTION 'Wrong number: choose Disqualified or Lost' USING ERRCODE = '22023';
  END IF;
  IF v_final AND tracking_clean(p_reason) IS NULL THEN
    RAISE EXCEPTION 'Give the reason for closing this lead' USING ERRCODE = '22023';
  END IF;
  IF v_spoke AND v_note IS NULL THEN
    RAISE EXCEPTION 'Write what the patient said' USING ERRCODE = '22023';
  END IF;
  IF NOT v_final AND (p_next_at IS NULL OR p_next_at <= NOW()) THEN
    RAISE EXCEPTION 'Choose a next date and time in the future' USING ERRCODE = '22023';
  END IF;
  IF p_outcome = 'Connected' AND NOT v_final AND (
       COALESCE(tracking_clean(p_department), v_old.department) IS NULL
       OR COALESCE(tracking_clean(p_area), v_old.area) IS NULL
       OR COALESCE(tracking_clean(p_city), v_old.city) IS NULL) THEN
    RAISE EXCEPTION 'Fill department, area and city' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(array_agg(DISTINCT x), '{}') INTO v_tags
  FROM (SELECT tracking_clean(t, 40) AS x FROM unnest(COALESCE(p_tags, '{}')) t LIMIT 10) s
  WHERE x IS NOT NULL;

  UPDATE leads SET
    stage = p_stage,
    last_outcome = p_outcome,
    last_called_at = NOW(),
    call_count = call_count + 1,
    next_action_at = CASE WHEN v_final THEN NULL ELSE p_next_at END,
    lost_reason = CASE WHEN v_final THEN tracking_clean(p_reason) END,
    tags = v_tags,
    department = COALESCE(tracking_clean(p_department), department),
    area = COALESCE(tracking_clean(p_area), area),
    city = COALESCE(tracking_clean(p_city), city),
    patient_name = COALESCE(tracking_clean(p_patient_name), patient_name),
    age = COALESCE(p_age, age),
    problem = COALESCE(tracking_clean(p_problem, 500), problem),
    assigned_caller = COALESCE(assigned_caller, auth.uid())
  WHERE id = v_old.id RETURNING * INTO v_lead;

  IF v_note IS NOT NULL THEN
    INSERT INTO lead_notes (hospital_id, lead_id, author_id, author_name, author_role, body)
    VALUES (v_hospital, v_lead.id, auth.uid(), tracking_actor_name(), hospital_role(v_hospital), v_note);
  END IF;

  IF v_final THEN
    UPDATE appointments SET status = 'Cancelled' WHERE lead_id = v_lead.id AND status = 'Booked';
  ELSIF p_stage = 'Appointment Booked' AND v_spoke AND NOT EXISTS (
    SELECT 1 FROM appointments
    WHERE lead_id = v_lead.id AND status = 'Booked' AND scheduled_at = p_next_at
  ) THEN
    UPDATE appointments SET status = 'Rescheduled' WHERE lead_id = v_lead.id AND status = 'Booked';
    INSERT INTO appointments (hospital_id, lead_id, scheduled_at, department, created_by)
    VALUES (v_hospital, v_lead.id, p_next_at, v_lead.department, auth.uid());
  END IF;

  PERFORM tracking_event(v_lead, 'call', v_old.stage, p_outcome, v_lead.lost_reason,
                         jsonb_build_object('next_action_at', v_lead.next_action_at, 'tags', v_tags));
  PERFORM tracking_log(v_hospital, 'change', 'lead', v_lead.id, v_lead.lead_code, jsonb_build_object(
    'event', 'call saved', 'outcome', p_outcome, 'from_stage', v_old.stage, 'to_stage', v_lead.stage));
  RETURN jsonb_build_object('lead_id', v_lead.id, 'lead_code', v_lead.lead_code, 'stage', v_lead.stage);
END;
$$;

-- Owner / admin: what happens after the visit.
CREATE OR REPLACE FUNCTION public.tracking_set_stage(
  p_lead_id UUID, p_stage TEXT, p_reason TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner', 'admin']);
  v_old leads;
  v_lead leads;
BEGIN
  SELECT * INTO v_old FROM leads
  WHERE id = p_lead_id AND hospital_id = v_hospital FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lead not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT COALESCE(
    (v_old.stage = 'Visited' AND p_stage IN ('Treatment Started', 'Lost'))
    OR (v_old.stage = 'Treatment Started' AND p_stage IN ('Completed', 'Lost')), FALSE) THEN
    RAISE EXCEPTION 'Stage cannot change from % to %', v_old.stage, COALESCE(p_stage, 'nothing')
      USING ERRCODE = '22023';
  END IF;
  IF p_stage = 'Lost' AND tracking_clean(p_reason) IS NULL THEN
    RAISE EXCEPTION 'Give the reason for closing this lead' USING ERRCODE = '22023';
  END IF;
  UPDATE leads SET stage = p_stage, next_action_at = NULL,
    lost_reason = CASE WHEN p_stage = 'Lost' THEN tracking_clean(p_reason) END
  WHERE id = v_old.id RETURNING * INTO v_lead;
  PERFORM tracking_event(v_lead, 'stage', v_old.stage, NULL, v_lead.lost_reason, NULL);
  PERFORM tracking_log(v_hospital, 'change', 'lead', v_lead.id, v_lead.lead_code, jsonb_build_object(
    'event', 'stage changed', 'from_stage', v_old.stage, 'to_stage', v_lead.stage));
  RETURN jsonb_build_object('lead_id', v_lead.id, 'lead_code', v_lead.lead_code, 'stage', v_lead.stage);
END;
$$;

-- ============================================================
-- Reception
-- ============================================================
CREATE OR REPLACE FUNCTION public.tracking_reception_search(p_query TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner', 'admin', 'reception']);
  v_q TEXT := tracking_clean(p_query, 80);
  v_code TEXT := upper(regexp_replace(COALESCE(p_query, ''), '\s', '', 'g'));
  v_digits TEXT := tracking_mobile_key(p_query);
  v_is_mobile BOOLEAN;
  v_rows JSONB;
BEGIN
  v_is_mobile := COALESCE(v_q ~ '^[\d\s+()-]+$', FALSE);
  IF v_q IS NULL OR length(v_q) < 3 OR (v_is_mobile AND length(COALESCE(v_digits, '')) < 6) THEN
    RAISE EXCEPTION 'Type a full lead code, at least 3 letters of the name or 6 digits of the mobile'
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_rows FROM (
    SELECT id, lead_code, patient_name, tracking_mask(patient_mobile) AS mobile_masked,
           department, stage, arrived_at, is_test
    FROM leads
    WHERE hospital_id = v_hospital
      AND (lead_code = v_code
        OR split_part(lead_code, '-', 2) = v_code
        OR (v_is_mobile AND (mobile_key LIKE '%' || v_digits || '%'
                             OR attendant_key LIKE '%' || v_digits || '%'))
        OR (NOT v_is_mobile AND strpos(lower(patient_name), lower(v_q)) > 0))
    ORDER BY (stage IN ('Completed', 'Lost', 'Disqualified')), created_at DESC
    LIMIT 10
  ) r;
  PERFORM tracking_log(v_hospital, 'search', 'lead', NULL, NULL, jsonb_build_object(
    'by', CASE WHEN v_is_mobile THEN 'mobile' ELSE 'name or code' END,
    'found', (SELECT COALESCE(jsonb_agg(x->>'lead_code'), '[]'::jsonb) FROM jsonb_array_elements(v_rows) x)));
  RETURN v_rows;
END;
$$;

CREATE OR REPLACE FUNCTION public.tracking_reception_lead(p_lead_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner', 'admin', 'reception']);
  v_lead leads;
BEGIN
  SELECT * INTO v_lead FROM leads WHERE id = p_lead_id AND hospital_id = v_hospital;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lead not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM tracking_log(v_hospital, 'view', 'lead', v_lead.id, v_lead.lead_code);
  RETURN jsonb_build_object(
    'id', v_lead.id, 'lead_code', v_lead.lead_code, 'patient_name', v_lead.patient_name,
    'age', v_lead.age, 'patient_mobile', v_lead.patient_mobile,
    'attendant_mobile', v_lead.attendant_mobile, 'source', v_lead.source,
    'department', v_lead.department, 'doctor_name', v_lead.doctor_name, 'stage', v_lead.stage,
    'uhid', v_lead.uhid, 'arrived_at', v_lead.arrived_at, 'is_test', v_lead.is_test,
    'scheduled_at', (SELECT scheduled_at FROM appointments WHERE lead_id = v_lead.id AND status = 'Booked')
  );
END;
$$;

-- Another patient record already using this UHID, or NULL.
CREATE OR REPLACE FUNCTION public.tracking_uhid_owner(p_hospital_id UUID, p_uhid TEXT, p_except UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object('lead_code', lead_code, 'patient_name', patient_name, 'arrived_at', arrived_at)
  FROM leads
  WHERE hospital_id = p_hospital_id AND uhid = p_uhid AND id IS DISTINCT FROM p_except
  ORDER BY arrived_at DESC NULLS LAST LIMIT 1;
$$;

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
    stage = 'Visited', arrived_at = NOW(), uhid = v_uhid, source = p_source,
    department = COALESCE(tracking_clean(p_department), department),
    doctor_name = COALESCE(tracking_clean(p_doctor), doctor_name),
    next_action_at = NULL
  WHERE id = v_old.id RETURNING * INTO v_lead;
  UPDATE appointments SET status = 'Arrived', doctor_name = COALESCE(v_lead.doctor_name, doctor_name)
  WHERE lead_id = v_lead.id AND status = 'Booked';

  PERFORM tracking_event(v_lead, 'arrived', v_old.stage, NULL, NULL, jsonb_build_object(
    'source_before', v_old.source, 'source', v_lead.source, 'duplicate_uhid', v_duplicate IS NOT NULL));
  PERFORM tracking_log(v_hospital, 'change', 'lead', v_lead.id, v_lead.lead_code, jsonb_build_object(
    'event', 'arrived', 'from_stage', v_old.stage, 'to_stage', 'Visited',
    'source_before', v_old.source, 'source', v_lead.source, 'duplicate_uhid', v_duplicate IS NOT NULL));
  RETURN jsonb_build_object('saved', TRUE, 'lead_id', v_lead.id, 'lead_code', v_lead.lead_code);
END;
$$;

CREATE OR REPLACE FUNCTION public.tracking_walk_in(
  p_name TEXT, p_mobile TEXT, p_uhid TEXT,
  p_source TEXT DEFAULT 'Reception-Digital',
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
         COALESCE(tracking_clean(p_source), 'Reception-Digital'),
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

-- ============================================================
-- Owner
-- ============================================================

-- What each count means:
--   leads         created
--   contacted     someone spoke to the patient (Connected / Call Back Later)
--   appointments  reached Appointment Booked
--   visited       arrived at the hospital
--   lost          closed as Lost or Disqualified
-- "today" counts leads where that first happened today, hospital time.
CREATE OR REPLACE FUNCTION public.tracking_counts(p_hospital_id UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH day AS (
    SELECT date_trunc('day', NOW() AT TIME ZONE timezone) AT TIME ZONE timezone AS start
    FROM hospitals WHERE id = p_hospital_id
  ), facts AS (
    SELECT l.source, l.created_at, l.arrived_at,
      min(e.created_at) FILTER (WHERE e.outcome IN ('Connected', 'Call Back Later')) AS contacted_at,
      min(e.created_at) FILTER (WHERE e.to_stage = 'Appointment Booked') AS booked_at,
      min(e.created_at) FILTER (WHERE e.to_stage IN ('Lost', 'Disqualified')) AS lost_at
    FROM leads l LEFT JOIN lead_events e ON e.lead_id = l.id
    WHERE l.hospital_id = p_hospital_id
    GROUP BY l.id
  )
  SELECT jsonb_build_object(
    'today', (SELECT jsonb_build_object(
      'leads', count(*) FILTER (WHERE created_at >= start),
      'contacted', count(*) FILTER (WHERE contacted_at >= start),
      'appointments', count(*) FILTER (WHERE booked_at >= start),
      'visited', count(*) FILTER (WHERE arrived_at >= start),
      'lost', count(*) FILTER (WHERE lost_at >= start)) FROM facts, day),
    'total', (SELECT jsonb_build_object(
      'leads', count(*), 'contacted', count(contacted_at), 'appointments', count(booked_at),
      'visited', count(arrived_at), 'lost', count(lost_at)) FROM facts),
    'sources', COALESCE((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.leads DESC, s.source) FROM (
      SELECT source, count(*) AS leads, count(contacted_at) AS contacted,
             count(booked_at) AS appointments, count(arrived_at) AS visited, count(lost_at) AS lost
      FROM facts GROUP BY source) s), '[]'::jsonb)
  );
$$;

CREATE OR REPLACE FUNCTION public.tracking_dashboard()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner', 'admin', 'viewer']);
BEGIN
  RETURN tracking_counts(v_hospital) || jsonb_build_object(
    'hospital', (SELECT jsonb_build_object('id', id, 'name', name, 'is_test', is_test)
                 FROM hospitals WHERE id = v_hospital),
    -- Only an owner has more than one entry here.
    'hospitals', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', h.id, 'name', h.name, 'is_current', h.is_current)
                       || (tracking_counts(h.id) - 'sources') ORDER BY h.name)
      FROM my_hospitals() h), '[]'::jsonb));
END;
$$;

CREATE OR REPLACE FUNCTION public.tracking_audit(p_limit INTEGER DEFAULT 100)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner', 'admin']);
BEGIN
  RETURN COALESCE((SELECT jsonb_agg(to_jsonb(r)) FROM (
    SELECT id, actor_name, actor_role, action, entity, lead_code, details, created_at
    FROM tracking_audit_log WHERE hospital_id = v_hospital
    ORDER BY id DESC LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)
  ) r), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.tracking_export()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner']);
  v_rows JSONB;
BEGIN
  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_rows FROM (
    SELECT lead_code, patient_name, age, patient_mobile, attendant_mobile, source, campaign, ad_id,
           meta_lead_id, ctwa_clid, utm_source, utm_medium, utm_campaign, utm_term, utm_content,
           department, problem, area, city, stage, lost_reason, array_to_string(tags, '; ') AS tags,
           next_action_at, uhid, doctor_name, arrived_at, created_at, is_test
    FROM leads WHERE hospital_id = v_hospital ORDER BY created_at DESC
  ) r;
  PERFORM tracking_log(v_hospital, 'export', 'leads', NULL, NULL,
                       jsonb_build_object('rows', jsonb_array_length(v_rows)));
  RETURN v_rows;
END;
$$;

-- ============================================================
-- Function grants
-- ============================================================
REVOKE ALL ON FUNCTION
  public.tracking_require(TEXT[]),
  public.tracking_actor_name(),
  public.tracking_new_code(UUID),
  public.tracking_event(leads, TEXT, TEXT, TEXT, TEXT, JSONB),
  public.tracking_uhid_owner(UUID, TEXT, UUID),
  public.tracking_counts(UUID),
  public.tracking_inbound_lead(UUID, UUID, UUID, JSONB)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tracking_inbound_lead(UUID, UUID, UUID, JSONB) TO service_role;

DO $$
DECLARE
  v_fn TEXT;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'tracking_queue(TEXT)', 'tracking_open_lead(UUID)',
    'tracking_save_call(UUID, TEXT, TEXT, TEXT, TEXT[], TIMESTAMPTZ, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT)',
    'tracking_set_stage(UUID, TEXT, TEXT)',
    'tracking_reception_search(TEXT)', 'tracking_reception_lead(UUID)',
    'tracking_mark_arrived(UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN)',
    'tracking_walk_in(TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, BOOLEAN)',
    'tracking_dashboard()', 'tracking_audit(INTEGER)', 'tracking_export()'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon', v_fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', v_fn);
  END LOOP;
END $$;
