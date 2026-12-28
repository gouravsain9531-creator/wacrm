-- ============================================================
-- 082_meta_events.sql — outcomes back to Meta, each exactly once
--
-- Every line of lead history passes one trigger. It refuses a closing
-- reason that the calls do not support, then queues what Meta may know.
-- (lead_id, event_name) is unique: a lead cannot report the same outcome
-- twice, whatever happens above. The app sends the queue.
-- ============================================================

-- Settings and secrets. No client role holds any privilege here; the owner
-- goes through the functions below, which never return a secret.
CREATE TABLE IF NOT EXISTS public.hospital_meta (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id UUID NOT NULL UNIQUE REFERENCES public.hospitals(id) ON DELETE RESTRICT,
  account_id UUID NOT NULL UNIQUE REFERENCES public.hospitals(account_id) ON DELETE RESTRICT,
  -- off: queue only. test: dummy leads only, with the test code. live: real leads only.
  mode TEXT NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'test', 'live')),
  dataset_id TEXT CHECK (dataset_id ~ '^\d{5,25}$'),
  wa_dataset_id TEXT CHECK (wa_dataset_id ~ '^\d{5,25}$'),  -- when WhatsApp has its own
  access_token TEXT,         -- encrypted by the app
  test_event_code TEXT CHECK (test_event_code ~ '^[A-Za-z0-9_-]{3,40}$'),
  tested_at TIMESTAMPTZ,     -- Meta accepted a test event with the current dataset and token
  page_id TEXT UNIQUE CHECK (page_id ~ '^\d{5,25}$'),
  page_token TEXT,           -- encrypted by the app
  leadgen_verify_token TEXT, -- encrypted by the app
  intake_key_hash TEXT UNIQUE,
  whatsapp_number TEXT CHECK (whatsapp_number ~ '^\d{10,15}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.meta_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),  -- also Meta's event_id
  hospital_id UUID NOT NULL,
  lead_id UUID NOT NULL,
  event_name TEXT NOT NULL CHECK (event_name IN (
    'LeadReceived', 'Contacted', 'Qualified', 'AppointmentBooked', 'Visited', 'TreatmentStarted',
    'JunkLead', 'WrongNumber', 'DuplicateLead', 'NotInterested', 'AlreadyTreatedElsewhere',
    'ServiceNotAvailable', 'OutOfServiceArea', 'Unreachable')),
  channel TEXT CHECK (channel IN ('form', 'whatsapp', 'website')),  -- NULL: no Meta ID
  is_test BOOLEAN NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped')),
  occurred_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  sent_in_test BOOLEAN NOT NULL DEFAULT FALSE,
  -- Meta never answered, so it may have the event. Never sent again by hand.
  unsure BOOLEAN NOT NULL DEFAULT FALSE,
  last_error TEXT,
  meta_trace_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (lead_id, event_name),
  FOREIGN KEY (hospital_id, lead_id) REFERENCES public.leads(hospital_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_meta_events_due ON public.meta_events(next_attempt_at)
  WHERE status IN ('pending', 'sending');
CREATE INDEX IF NOT EXISTS idx_meta_events_hospital ON public.meta_events(hospital_id, occurred_at DESC);

-- Lead-form notices from Meta carry only an ID; the answers are fetched after.
CREATE TABLE IF NOT EXISTS public.meta_form_leads (
  leadgen_id TEXT PRIMARY KEY CHECK (leadgen_id ~ '^\d{5,25}$'),
  hospital_id UUID NOT NULL REFERENCES public.hospitals(id) ON DELETE RESTRICT,
  ids JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'saved', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_meta_form_leads_due ON public.meta_form_leads(next_attempt_at)
  WHERE status = 'pending';

DO $$
DECLARE
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['hospital_meta', 'meta_events', 'meta_form_leads'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', v_table);
  END LOOP;
END $$;
-- The server changes events only through the functions below.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.meta_events FROM service_role;
GRANT SELECT, INSERT, UPDATE ON public.hospital_meta, public.meta_form_leads TO service_role;

-- ------------------------------------------------------------
-- Closing reasons
-- ------------------------------------------------------------

-- Reasons not listed (too expensive, free text) stay inside the hospital.
CREATE OR REPLACE FUNCTION public.meta_closing_event(p_reason TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE lower(btrim(p_reason))
    WHEN 'junk or spam' THEN 'JunkLead'
    WHEN 'wrong number' THEN 'WrongNumber'
    WHEN 'duplicate lead' THEN 'DuplicateLead'
    WHEN 'not interested' THEN 'NotInterested'
    WHEN 'already treated elsewhere' THEN 'AlreadyTreatedElsewhere'
    WHEN 'service not available' THEN 'ServiceNotAvailable'
    WHEN 'too far' THEN 'OutOfServiceArea'
    WHEN 'not reachable' THEN 'Unreachable'
  END;
$$;

-- "Not reachable" needs 6 unanswered calls on 4 different days, at 2 or
-- more times of day (before noon, noon to 5, after 5). A call within an
-- hour of the one before does not count. Counting starts again after every
-- conversation and after a missed appointment. NULL when the rule is met.
CREATE OR REPLACE FUNCTION public.tracking_unreachable_gap(p_lead_id UUID)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH since AS (
    SELECT GREATEST(
      l.created_at,
      (SELECT max(created_at) FROM lead_events
       WHERE lead_id = l.id AND outcome IN ('Connected', 'Call Back Later')),
      (SELECT max(scheduled_at) FROM appointments WHERE lead_id = l.id AND status <> 'Rescheduled')
    ) AS at, h.timezone
    FROM leads l JOIN hospitals h ON h.id = l.hospital_id WHERE l.id = p_lead_id
  ), calls AS (
    SELECT e.created_at AT TIME ZONE s.timezone AS at,
           e.created_at - lag(e.created_at) OVER (ORDER BY e.created_at) AS gap
    FROM lead_events e, since s
    WHERE e.lead_id = p_lead_id AND e.kind = 'call' AND e.created_at >= s.at
      AND e.outcome IN ('No Answer', 'Busy', 'Switched Off')
  ), tried AS (
    SELECT count(*) AS calls, count(DISTINCT at::date) AS days,
           count(DISTINCT CASE WHEN at::time < '12:00' THEN 1 WHEN at::time < '17:00' THEN 2 ELSE 3 END) AS times
    FROM calls WHERE gap IS NULL OR gap >= INTERVAL '1 hour'
  )
  SELECT format('so far %s of 6 calls, on %s of 4 days, at %s of 2 times of day', calls, days, times)
  FROM tried WHERE calls < 6 OR days < 4 OR times < 2;
$$;

CREATE OR REPLACE FUNCTION public.meta_queue(p_lead leads, p_event TEXT, p_at TIMESTAMPTZ)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO meta_events (hospital_id, lead_id, event_name, channel, is_test, occurred_at, status, last_error)
  SELECT p_lead.hospital_id, p_lead.id, p_event, c.channel, p_lead.is_test, p_at,
         CASE WHEN c.channel IS NULL THEN 'skipped' ELSE 'pending' END,
         CASE WHEN c.channel IS NULL THEN 'No Meta ID: internal only' END
  FROM (SELECT CASE WHEN p_lead.meta_lead_id IS NOT NULL THEN 'form'
                    WHEN p_lead.ctwa_clid IS NOT NULL THEN 'whatsapp'
                    WHEN p_lead.fbclid IS NOT NULL THEN 'website' END AS channel) c
  ON CONFLICT (lead_id, event_name) DO NOTHING;
$$;

CREATE OR REPLACE FUNCTION public.tracking_after_event()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_lead leads;
  v_spoken BOOLEAN := COALESCE(NEW.outcome IN ('Connected', 'Call Back Later'), FALSE);
  v_closing TEXT;
  v_gap TEXT;
BEGIN
  SELECT * INTO v_lead FROM leads WHERE id = NEW.lead_id;

  IF NEW.kind = 'call' AND NEW.to_stage IN ('Lost', 'Disqualified') THEN
    v_closing := meta_closing_event(NEW.reason);
    IF v_closing = 'Unreachable' THEN
      IF v_spoken OR NEW.outcome = 'Wrong Number' THEN
        RAISE EXCEPTION 'Not reachable is only for calls nobody answered' USING ERRCODE = '22023';
      END IF;
      v_gap := tracking_unreachable_gap(NEW.lead_id);
      IF v_gap IS NOT NULL THEN
        RAISE EXCEPTION 'Too early for Not reachable: %. Save this call and try again later', v_gap
          USING ERRCODE = '22023';
      END IF;
    -- The patient decides these, so somebody must have spoken to them. After
    -- a booking, that means on this call: a missed visit alone is no answer.
    ELSIF v_closing IN ('NotInterested', 'AlreadyTreatedElsewhere', 'ServiceNotAvailable', 'OutOfServiceArea')
      AND NOT v_spoken AND (NEW.from_stage = 'Appointment Booked' OR NOT EXISTS (
        SELECT 1 FROM lead_events
        WHERE lead_id = NEW.lead_id AND outcome IN ('Connected', 'Call Back Later'))) THEN
      RAISE EXCEPTION 'Nobody spoke to the patient, so "%" cannot be the reason', NEW.reason
        USING ERRCODE = '22023';
    ELSIF v_closing = 'WrongNumber' AND NOT v_spoken AND NEW.outcome <> 'Wrong Number' THEN
      RAISE EXCEPTION 'Nobody answered, so it is not known to be a wrong number' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF NEW.kind = 'created' THEN
    PERFORM meta_queue(v_lead, 'LeadReceived', NEW.created_at);
  END IF;
  IF v_spoken THEN
    PERFORM meta_queue(v_lead, 'Contacted', NEW.created_at);
  END IF;
  -- A booking on the first call has passed Qualified on the way.
  IF NEW.to_stage IN ('Qualified', 'Appointment Booked') THEN
    PERFORM meta_queue(v_lead, 'Qualified', NEW.created_at);
  END IF;
  IF NEW.to_stage = 'Appointment Booked' THEN
    PERFORM meta_queue(v_lead, 'AppointmentBooked', NEW.created_at);
  END IF;
  IF NEW.to_stage = 'Visited' THEN
    PERFORM meta_queue(v_lead, 'Visited', NEW.created_at);
  END IF;
  IF NEW.to_stage = 'Treatment Started' THEN
    PERFORM meta_queue(v_lead, 'TreatmentStarted', NEW.created_at);
  END IF;
  -- Only a closing call disqualifies. A patient lost after the visit was a good lead.
  IF v_closing IS NOT NULL THEN
    PERFORM meta_queue(v_lead, v_closing, NEW.created_at);
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS after_event ON public.lead_events;
CREATE TRIGGER after_event AFTER INSERT ON public.lead_events
  FOR EACH ROW EXECUTE FUNCTION public.tracking_after_event();

-- ------------------------------------------------------------
-- Sending (service role only)
-- ------------------------------------------------------------

-- Hands out due events and marks them, so two senders never hold the same one.
CREATE OR REPLACE FUNCTION public.meta_claim_events(p_limit INTEGER DEFAULT 20)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows JSONB;
BEGIN
  -- The sender died half way. Meta drops a repeated event_id for forms and
  -- the website, but not for WhatsApp, where a repeat would count twice.
  UPDATE meta_events SET
    unsure = TRUE,
    status = CASE WHEN channel = 'whatsapp' THEN 'failed' ELSE 'pending' END,
    last_error = 'Interrupted while sending; Meta may have it'
  WHERE status = 'sending' AND claimed_at < NOW() - INTERVAL '10 minutes';

  -- Meta refuses events older than 7 days.
  UPDATE meta_events e SET
    status = CASE WHEN s.sending THEN 'failed' ELSE 'skipped' END,
    last_error = CASE WHEN s.sending THEN 'Older than 7 days: Meta no longer accepts it'
                      ELSE 'Sending to Meta was off for 7 days' END
  FROM (
    SELECT h.id, t.is_test,
           COALESCE((m.mode = 'test' AND t.is_test) OR (m.mode = 'live' AND NOT t.is_test), FALSE) AS sending
    FROM hospitals h LEFT JOIN hospital_meta m ON m.hospital_id = h.id
    CROSS JOIN (VALUES (TRUE), (FALSE)) t(is_test)
  ) s
  WHERE e.status = 'pending' AND e.occurred_at < NOW() - INTERVAL '6 days 23 hours'
    AND s.id = e.hospital_id AND s.is_test = e.is_test;

  WITH due AS (
    SELECT e.id FROM meta_events e JOIN hospital_meta m ON m.hospital_id = e.hospital_id
    WHERE e.status = 'pending' AND e.next_attempt_at <= NOW()
      AND ((m.mode = 'test' AND e.is_test) OR (m.mode = 'live' AND NOT e.is_test))
    ORDER BY e.occurred_at
    LIMIT LEAST(GREATEST(p_limit, 1), 100)
    FOR UPDATE OF e SKIP LOCKED
  ), taken AS (
    UPDATE meta_events e SET status = 'sending', claimed_at = NOW(), attempts = attempts + 1
    FROM due WHERE e.id = due.id RETURNING e.*
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', t.id, 'event_name', t.event_name, 'channel', t.channel, 'occurred_at', t.occurred_at,
    'dataset_id', CASE WHEN t.channel = 'whatsapp' THEN COALESCE(m.wa_dataset_id, m.dataset_id)
                       ELSE m.dataset_id END,
    'access_token', m.access_token,
    'test_event_code', CASE WHEN m.mode = 'test' THEN m.test_event_code END,
    -- Only what this channel is matched by. Nothing about the illness leaves here.
    'meta_lead_id', CASE WHEN t.channel = 'form' THEN l.meta_lead_id END,
    'ctwa_clid', CASE WHEN t.channel = 'whatsapp' THEN l.ctwa_clid END,
    'waba_id', CASE WHEN t.channel = 'whatsapp' THEN w.waba_id END,
    'fbclid', CASE WHEN t.channel = 'website' THEN l.fbclid END,
    'mobile', CASE WHEN t.channel = 'website' THEN l.patient_mobile END,
    'landing_page', CASE WHEN t.channel = 'website' THEN l.landing_page END,
    'client_user_agent', CASE WHEN t.channel = 'website' THEN l.client_user_agent END,
    'lead_created_at', l.created_at
  ) ORDER BY t.occurred_at), '[]'::jsonb) INTO v_rows
  FROM taken t JOIN leads l ON l.id = t.lead_id JOIN hospital_meta m ON m.hospital_id = t.hospital_id
  LEFT JOIN whatsapp_config w ON w.account_id = m.account_id;
  RETURN v_rows;
END;
$$;

-- p_result: sent, retry (later, by itself) or failed (needs a person).
CREATE OR REPLACE FUNCTION public.meta_finish_event(
  p_id UUID, p_result TEXT, p_error TEXT DEFAULT NULL, p_trace TEXT DEFAULT NULL,
  p_unsure BOOLEAN DEFAULT FALSE, p_test BOOLEAN DEFAULT FALSE
) RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE meta_events SET
    status = CASE WHEN p_result = 'sent' THEN 'sent'
                  WHEN p_result = 'retry' AND attempts < 8 THEN 'pending'
                  ELSE 'failed' END,
    -- About 45 hours in all: Meta recognises a repeated event_id for 48.
    next_attempt_at = NOW() + (ARRAY['1 minute', '5 minutes', '30 minutes', '2 hours', '6 hours',
                                     '12 hours', '24 hours'])[LEAST(attempts, 7)]::interval,
    sent_at = CASE WHEN p_result = 'sent' THEN NOW() END,
    sent_in_test = p_result = 'sent' AND p_test,
    unsure = p_result <> 'sent' AND (unsure OR p_unsure),
    last_error = CASE WHEN p_result = 'sent' THEN NULL ELSE left(p_error, 500) END,
    meta_trace_id = COALESCE(left(p_trace, 100), meta_trace_id)
  WHERE id = p_id AND status = 'sending';
$$;

-- ------------------------------------------------------------
-- Owner: settings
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
      'whatsapp_number', m.whatsapp_number,
      'has_access_token', m.access_token IS NOT NULL, 'has_page_token', m.page_token IS NOT NULL,
      'has_leadgen_verify_token', m.leadgen_verify_token IS NOT NULL,
      'has_intake_key', m.intake_key_hash IS NOT NULL,
      'links', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'code', code, 'label', label, 'source', source, 'campaign', campaign) ORDER BY created_at DESC)
        FROM tracking_links WHERE hospital_id = h.id), '[]'::jsonb))
    FROM hospitals h LEFT JOIN hospital_meta m ON m.hospital_id = h.id WHERE h.id = v_hospital);
END;
$$;

-- Changes only the fields that are sent. Secrets arrive encrypted (or hashed).
CREATE OR REPLACE FUNCTION public.tracking_save_setup(p_changes JSONB)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_fields CONSTANT TEXT[] := ARRAY[
    'mode', 'dataset_id', 'wa_dataset_id', 'access_token', 'test_event_code', 'page_id', 'page_token',
    'leadgen_verify_token', 'intake_key_hash', 'whatsapp_number', 'work_start', 'work_end'];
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
    whatsapp_number = v_new.whatsapp_number, updated_at = NOW()
  WHERE id = v_old.id;
  -- Names of the fields, never their values.
  PERFORM tracking_log(v_hospital, 'change', 'setup', NULL, NULL, jsonb_build_object(
    'event', 'changed Meta and website setup',
    'fields', (SELECT jsonb_agg(k ORDER BY k) FROM jsonb_object_keys(p_changes) k),
    'mode', v_new.mode));
END;
$$;

CREATE OR REPLACE FUNCTION public.tracking_add_link(p_label TEXT, p_source TEXT, p_campaign TEXT DEFAULT NULL)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_alphabet CONSTANT TEXT := '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  v_hospital UUID := tracking_require(ARRAY['owner']);
  v_bytes BYTEA;
  v_code TEXT;
BEGIN
  IF tracking_clean(p_label, 80) IS NULL THEN
    RAISE EXCEPTION 'Give the link a name' USING ERRCODE = '22023';
  END IF;
  LOOP
    v_bytes := uuid_send(gen_random_uuid());
    SELECT string_agg(substr(c_alphabet, get_byte(v_bytes, i) % 32 + 1, 1), '') INTO v_code
    FROM generate_series(0, 5) i;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM tracking_links WHERE code = v_code);
  END LOOP;
  INSERT INTO tracking_links (hospital_id, code, label, source, campaign)
  VALUES (v_hospital, v_code, tracking_clean(p_label, 80), p_source, tracking_clean(p_campaign));
  PERFORM tracking_log(v_hospital, 'create', 'link', NULL, NULL, jsonb_build_object(
    'event', 'created a link for ' || p_source, 'code', v_code));
  RETURN v_code;
END;
$$;

-- ------------------------------------------------------------
-- Owner / admin: reports
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tracking_meta_sync()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner', 'admin']);
BEGIN
  RETURN jsonb_build_object(
    'mode', COALESCE((SELECT mode FROM hospital_meta WHERE hospital_id = v_hospital), 'off'),
    'events', COALESCE((SELECT jsonb_agg(to_jsonb(s)) FROM (
      SELECT event_name, count(*) FILTER (WHERE status = 'sent') AS sent,
             count(*) FILTER (WHERE status IN ('pending', 'sending')) AS pending,
             count(*) FILTER (WHERE status = 'failed') AS failed,
             count(*) FILTER (WHERE status = 'skipped') AS skipped
      FROM meta_events WHERE hospital_id = v_hospital GROUP BY event_name) s), '[]'::jsonb),
    'can_retry', (SELECT count(*) FROM meta_events
                  WHERE hospital_id = v_hospital AND status = 'failed' AND NOT unsure
                    AND occurred_at > NOW() - INTERVAL '6 days 23 hours')
               + (SELECT count(*) FROM meta_form_leads WHERE hospital_id = v_hospital AND status = 'failed'),
    'forms', COALESCE((SELECT jsonb_agg(to_jsonb(f)) FROM (
      SELECT leadgen_id, status, last_error, created_at FROM meta_form_leads
      WHERE hospital_id = v_hospital AND status <> 'saved' ORDER BY created_at DESC LIMIT 50) f), '[]'::jsonb),
    -- Leads with a problem first, then the newest.
    'leads', COALESCE((SELECT jsonb_agg(to_jsonb(r) - 'bad' ORDER BY r.bad DESC, r.at DESC) FROM (
      SELECT l.lead_code, l.source, l.is_test, max(e.occurred_at) AS at,
             bool_or(e.status = 'failed') AS bad,
             jsonb_agg(jsonb_build_object('name', e.event_name, 'status', e.status, 'error', e.last_error,
               'at', e.occurred_at, 'sent_at', e.sent_at, 'test', e.sent_in_test) ORDER BY e.occurred_at, e.id) AS events
      FROM meta_events e JOIN leads l ON l.id = e.lead_id
      WHERE e.hospital_id = v_hospital GROUP BY l.id
      ORDER BY bad DESC, at DESC LIMIT 100) r), '[]'::jsonb));
END;
$$;

CREATE OR REPLACE FUNCTION public.tracking_meta_retry()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner', 'admin']);
  v_events INTEGER;
  v_forms INTEGER;
BEGIN
  UPDATE meta_events SET status = 'pending', attempts = 0, next_attempt_at = NOW()
  WHERE hospital_id = v_hospital AND status = 'failed' AND NOT unsure
    AND occurred_at > NOW() - INTERVAL '6 days 23 hours';
  GET DIAGNOSTICS v_events = ROW_COUNT;
  UPDATE meta_form_leads SET status = 'pending', attempts = 0, next_attempt_at = NOW()
  WHERE hospital_id = v_hospital AND status = 'failed';
  GET DIAGNOSTICS v_forms = ROW_COUNT;
  PERFORM tracking_log(v_hospital, 'change', 'meta', NULL, NULL, jsonb_build_object(
    'event', format('retried %s failed Meta events and %s form leads', v_events, v_forms)));
  RETURN jsonb_build_object('retried', v_events + v_forms);
END;
$$;

-- When the first call is due: 15 working minutes after the lead came in.
-- A lead from the evening or the last 15 minutes is due next morning.
CREATE OR REPLACE FUNCTION public.tracking_call_due(p_created TIMESTAMPTZ, p_tz TEXT, p_start TIME, p_end TIME)
RETURNS TIMESTAMPTZ
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
  SELECT (CASE WHEN t::time < p_start THEN t::date + p_start
               WHEN t::time > p_end - INTERVAL '15 minutes' THEN t::date + 1 + p_start
               ELSE t END + INTERVAL '15 minutes') AT TIME ZONE p_tz
  FROM (SELECT p_created AT TIME ZONE p_tz AS t) x;
$$;

CREATE OR REPLACE FUNCTION public.tracking_report(p_days INTEGER DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hospital UUID := tracking_require(ARRAY['owner', 'admin']);
  v_result JSONB;
BEGIN
  WITH h AS (SELECT id, timezone, work_start, work_end FROM hospitals WHERE id = v_hospital),
  facts AS (
    SELECT l.id, l.lead_code, l.source, l.department, l.created_at, l.is_test, l.uhid, l.arrived_at,
      COALESCE(l.campaign, l.utm_campaign, l.campaign_id, 'Ad ' || l.ad_id) AS campaign,
      -- Nothing says which ad, post, link or person sent them.
      l.source = 'Other' OR (l.source IN ('WhatsApp', 'Website') AND COALESCE(
        l.link_code, l.utm_source, l.fbclid, l.gclid, l.ctwa_clid) IS NULL) AS unknown,
      e.*, tracking_call_due(l.created_at, h.timezone, h.work_start, h.work_end) AS due_at
    FROM leads l CROSS JOIN h CROSS JOIN LATERAL (
      SELECT min(created_at) FILTER (WHERE kind = 'call') AS called_at,
        COALESCE(bool_or(outcome IN ('Connected', 'Call Back Later')), FALSE) AS contacted,
        COALESCE(bool_or(to_stage IN ('Qualified', 'Appointment Booked')), FALSE) AS qualified,
        COALESCE(bool_or(to_stage = 'Appointment Booked'), FALSE) AS booked,
        COALESCE(bool_or(to_stage = 'Treatment Started'), FALSE) AS treatment,
        COALESCE(bool_or(to_stage IN ('Lost', 'Disqualified')
          AND meta_closing_event(reason) IN ('JunkLead', 'WrongNumber', 'DuplicateLead')), FALSE) AS junk,
        min(created_at) FILTER (WHERE to_stage = 'Visited') AS visited_at
      FROM lead_events WHERE lead_id = l.id) e
    WHERE l.hospital_id = v_hospital
  ),
  period AS (SELECT * FROM facts WHERE p_days IS NULL OR created_at > NOW() - make_interval(days => p_days)),
  grouped AS (
    SELECT k.kind, k.name, count(*) AS leads, count(*) FILTER (WHERE contacted) AS contacted,
      count(*) FILTER (WHERE qualified) AS qualified, count(*) FILTER (WHERE booked) AS booked,
      count(arrived_at) AS visited, count(*) FILTER (WHERE treatment) AS treatment,
      count(*) FILTER (WHERE junk) AS junk
    FROM period p CROSS JOIN LATERAL (VALUES
      ('source', p.source), ('campaign', COALESCE(p.campaign, 'No campaign')),
      ('department', COALESCE(p.department, 'Not known yet'))) k(kind, name)
    GROUP BY k.kind, k.name
  ),
  -- Patients first seen at the desk were never waiting for a call.
  waiting AS (
    SELECT *, COALESCE(LEAST(called_at, arrived_at), NOW()) > due_at AS late,
      round(EXTRACT(EPOCH FROM called_at - created_at) / 60) AS minutes
    FROM period WHERE visited_at IS NULL OR visited_at > created_at + INTERVAL '1 second'
  ),
  days AS (
    SELECT d::date AS day FROM h, generate_series(
      (NOW() AT TIME ZONE h.timezone)::date - 6, (NOW() AT TIME ZONE h.timezone)::date, INTERVAL '1 day') d
  )
  SELECT jsonb_build_object(
    'groups', COALESCE((SELECT jsonb_agg(to_jsonb(g) ORDER BY g.leads DESC, g.name) FROM grouped g), '[]'::jsonb),
    'response', (SELECT jsonb_build_object(
      'leads', count(*), 'called', count(called_at), 'late', count(*) FILTER (WHERE late),
      'median_minutes', percentile_cont(0.5) WITHIN GROUP (ORDER BY minutes)) FROM waiting),
    'late', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
      SELECT lead_code, source, is_test, created_at, due_at, called_at, minutes FROM waiting WHERE late
      ORDER BY (called_at IS NULL) DESC, created_at DESC LIMIT 100) x), '[]'::jsonb),
    'calls', COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM (
      SELECT lead_code, source, is_test, created_at, called_at, minutes FROM waiting WHERE called_at IS NOT NULL
      ORDER BY created_at DESC LIMIT 100) x), '[]'::jsonb),
    'work', (SELECT to_char(work_start, 'HH24:MI') || '–' || to_char(work_end, 'HH24:MI') FROM h),
    'daily', (SELECT jsonb_agg(jsonb_build_object(
      'day', d.day,
      'leads', (SELECT count(*) FROM facts, h WHERE (created_at AT TIME ZONE h.timezone)::date = d.day),
      'unknown', (SELECT count(*) FROM facts, h WHERE unknown AND (created_at AT TIME ZONE h.timezone)::date = d.day),
      'arrived', (SELECT count(*) FROM facts, h WHERE (arrived_at AT TIME ZONE h.timezone)::date = d.day),
      'visited', (SELECT count(*) FROM facts, h WHERE (visited_at AT TIME ZONE h.timezone)::date = d.day),
      'uhid_pending', (SELECT count(*) FROM facts, h
        WHERE uhid IS NULL AND (arrived_at AT TIME ZONE h.timezone)::date = d.day),
      'mismatch', (SELECT count(*) FROM facts, h WHERE (arrived_at IS NULL) <> (visited_at IS NULL)
        AND (COALESCE(arrived_at, visited_at) AT TIME ZONE h.timezone)::date = d.day),
      'missed', (SELECT count(DISTINCT a.lead_id) FROM appointments a, h WHERE a.hospital_id = h.id
        AND a.status = 'Booked' AND a.scheduled_at < NOW()
        AND (a.scheduled_at AT TIME ZONE h.timezone)::date = d.day)
      ) ORDER BY d.day DESC) FROM days d)
  ) INTO v_result;
  RETURN v_result;
END;
$$;

-- ------------------------------------------------------------
-- Function grants
-- ------------------------------------------------------------
REVOKE ALL ON FUNCTION
  public.meta_closing_event(TEXT),
  public.tracking_unreachable_gap(UUID),
  public.meta_queue(leads, TEXT, TIMESTAMPTZ),
  public.tracking_after_event(),
  public.tracking_call_due(TIMESTAMPTZ, TEXT, TIME, TIME),
  public.meta_claim_events(INTEGER),
  public.meta_finish_event(UUID, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.meta_claim_events(INTEGER),
  public.meta_finish_event(UUID, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN)
TO service_role;

DO $$
DECLARE
  v_fn TEXT;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'tracking_setup()', 'tracking_save_setup(JSONB)', 'tracking_add_link(TEXT, TEXT, TEXT)',
    'tracking_meta_sync()', 'tracking_meta_retry()', 'tracking_report(INTEGER)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon', v_fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', v_fn);
  END LOOP;
END $$;
