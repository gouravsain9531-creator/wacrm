-- Source IDs, closing rules, the send-once queue, Meta settings and reports
-- (migrations 081 to 083). Every block raises on the first breach.
BEGIN;

CREATE FUNCTION pg_temp.act_as(p_user TEXT) RETURNS VOID LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', CASE WHEN p_user = '' THEN '' ELSE json_build_object(
    'sub', '00000000-0000-4000-8000-0000000000' || p_user, 'role', 'authenticated')::text END, true);
$$;
CREATE FUNCTION pg_temp.must_fail(p_what TEXT, p_sql TEXT, p_like TEXT) RETURNS VOID
LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT ILIKE p_like THEN
      RAISE EXCEPTION '% failed for the wrong reason: %', p_what, SQLERRM;
    END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'BREACH: %', p_what;
END;
$$;
CREATE FUNCTION pg_temp.must_be(p_what TEXT, p_ok BOOLEAN) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS NOT TRUE THEN RAISE EXCEPTION 'CHECK FAILED: %', p_what; END IF;
END;
$$;
-- "name:status" of a lead's events, by name.
CREATE FUNCTION pg_temp.events(p_lead UUID) RETURNS TEXT LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(event_name || ':' || status, ',' ORDER BY event_name), '')
  FROM public.meta_events WHERE lead_id = p_lead;
$$;
CREATE FUNCTION pg_temp.form_lead(p_mobile TEXT) RETURNS UUID LANGUAGE sql AS $$
  SELECT (public.tracking_intake_lead('20000000-0000-4000-8000-00000000000a', jsonb_build_object(
    'name', 'TEST', 'mobile', p_mobile, 'source', 'Meta Ad', 'meta_lead_id', '1234567' || right(p_mobile, 8))
  )->>'lead_id')::uuid;
$$;
CREATE FUNCTION pg_temp.call(p_lead UUID, p_outcome TEXT, p_stage TEXT, p_reason TEXT DEFAULT NULL)
RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('SELECT tracking_save_call(%L, %L, %L, ''TEST'', ''{}'', %L, ''d'', ''a'', ''c'', %L)',
    p_lead, p_outcome, p_stage,
    CASE WHEN p_stage IN ('Lost', 'Disqualified') THEN NULL ELSE NOW() + INTERVAL '1 day' END, p_reason);
$$;

INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-4000-8000-0000000000a0', 'owner@meta.test'),
  ('00000000-0000-4000-8000-0000000000a1', 'caller@meta.test'),
  ('00000000-0000-4000-8000-0000000000a2', 'reception@meta.test'),
  ('00000000-0000-4000-8000-0000000000a3', 'viewer@meta.test'),
  ('00000000-0000-4000-8000-0000000000a4', 'admin@meta.test');
INSERT INTO hospitals (id, account_id, name, code, is_test)
SELECT '20000000-0000-4000-8000-00000000000a', account_id, 'SRK', 'SRK', TRUE
FROM profiles WHERE email = 'owner@meta.test';
UPDATE profiles p SET account_id = h.account_id, account_role = v.role::account_role_enum
FROM (VALUES ('caller'), ('reception'), ('viewer'), ('admin')) v(role), hospitals h
WHERE p.email = v.role || '@meta.test';
INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, waba_id, access_token)
SELECT '00000000-0000-4000-8000-0000000000a0', account_id, 'pn', '555000111', 'enc' FROM hospitals;
INSERT INTO contacts (id, user_id, account_id, phone, name)
SELECT ('30000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, '00000000-0000-4000-8000-0000000000a0',
       account_id, '9190000000' || lpad(n::text, 2, '0'), 'TEST' FROM hospitals, generate_series(1, 17) n;
INSERT INTO conversations (id, user_id, account_id, contact_id)
SELECT ('40000000-0000-4000-8000-0000000000' || right(id::text, 2))::uuid, user_id, account_id, id FROM contacts;
CREATE FUNCTION pg_temp.message(p_n INTEGER, p_text TEXT, p_referral JSONB DEFAULT NULL) RETURNS leads
LANGUAGE plpgsql AS $$
DECLARE v JSONB; v_lead public.leads;
BEGIN
  v := public.tracking_inbound_lead((SELECT account_id FROM public.hospitals),
    ('30000000-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid, ('40000000-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid,
    p_referral, p_text);
  SELECT * INTO v_lead FROM public.leads WHERE id = (v->>'lead_id')::uuid;
  RETURN v_lead;
END;
$$;

-- ------------------------------------------------------------
-- Every source keeps its ID
-- ------------------------------------------------------------
DO $$
DECLARE
  srk CONSTANT UUID := '20000000-0000-4000-8000-00000000000a';
  l leads; v JSONB; v_code TEXT;
BEGIN
  -- An ad click on WhatsApp.
  l := pg_temp.message(1, 'Hi', '{"source_type":"ad","source_id":"12001","ctwa_clid":"clid-A"}');
  PERFORM pg_temp.must_be('ad click is saved', l.source = 'Meta Ad' AND l.ctwa_clid = 'clid-A' AND l.ad_id = '12001');
  PERFORM pg_temp.must_be('ad lead reports LeadReceived', pg_temp.events(l.id) = 'LeadReceived:pending');
  -- A second ad click: same lead, first ID kept, second one on file.
  l := pg_temp.message(1, 'Hi again', '{"source_type":"ad","source_id":"12002","ctwa_clid":"clid-B"}');
  PERFORM pg_temp.message(1, 'Hi again', '{"source_type":"ad","source_id":"12002","ctwa_clid":"clid-B"}');
  PERFORM pg_temp.must_be('first click stays', l.ctwa_clid = 'clid-A' AND l.ad_id = '12001');
  PERFORM pg_temp.must_be('second click is filed once',
    (SELECT count(*) = 1 AND min(details->>'ctwa_clid') = 'clid-B' FROM lead_touches WHERE lead_id = l.id));
  PERFORM pg_temp.must_be('repeat message is no new event', (SELECT count(*) FROM meta_events) = 1);

  -- Shared links.
  PERFORM pg_temp.act_as('a0');
  v_code := tracking_add_link('Instagram bio', 'Instagram', 'July');
  PERFORM pg_temp.act_as('');
  PERFORM pg_temp.must_be('link code format', v_code ~ '^[2-9A-HJ-NP-Z]{6}$');
  l := pg_temp.message(2, 'Hello! Ref: ' || lower(v_code));
  PERFORM pg_temp.must_be('link gives the source',
    l.source = 'Instagram' AND l.link_code = v_code AND l.campaign = 'July');
  PERFORM pg_temp.must_be('no Meta ID: internal only', pg_temp.events(l.id) = 'LeadReceived:skipped');
  l := pg_temp.message(3, 'Hello! Ref: ZZZZZZ');
  PERFORM pg_temp.must_be('unknown code is not guessed', l.source = 'WhatsApp' AND l.link_code IS NULL);

  -- Website, then WhatsApp from the same number and from another one.
  v := tracking_intake_lead(srk, '{"name":"TEST","mobile":"9000000004","source":"Google","gclid":"g1","landing_page":"https://h.test/x","problem":"knee"}');
  l := pg_temp.message(4, 'Hello! Ref: ' || (v->>'lead_code'));
  PERFORM pg_temp.must_be('chat joins the website lead',
    l.id = (v->>'lead_id')::uuid AND l.source = 'Google' AND l.gclid = 'g1' AND l.conversation_id IS NOT NULL);
  v := tracking_intake_lead(srk, '{"name":"TEST","mobile":"9111111115","source":"Website","fbclid":"f1","landing_page":"https://h.test/x"}');
  l := pg_temp.message(5, 'Hello! Ref: ' || (v->>'lead_code'));
  PERFORM pg_temp.must_be('chat from another number joins by its code', l.id = (v->>'lead_id')::uuid);
  l := pg_temp.message(6, 'Hello! Ref: ' || (v->>'lead_code'));
  PERFORM pg_temp.must_be('a taken code cannot be claimed again', l.id <> (v->>'lead_id')::uuid);

  -- Form leads: all IDs, one lead per delivery, original source kept.
  v := tracking_intake_lead(srk, '{"name":"TEST","mobile":"+91 90000 00077","source":"Meta Ad","meta_lead_id":"9007199254740993","form_id":"71","page_id":"72","ad_id":"73","campaign_id":"74","adset_id":"75"}');
  SELECT * INTO l FROM leads WHERE id = (v->>'lead_id')::uuid;
  PERFORM pg_temp.must_be('form lead IDs', (l.meta_lead_id, l.form_id, l.page_id, l.ad_id, l.campaign_id, l.adset_id)
    = ('9007199254740993', '71', '72', '73', '74', '75'));
  v := tracking_intake_lead(srk, '{"mobile":"9000000077","source":"Meta Ad","meta_lead_id":"9007199254740993"}');
  PERFORM pg_temp.must_be('delivery repeated', NOT (v->>'created')::boolean AND (v->>'lead_id')::uuid = l.id);
  v := tracking_intake_lead(srk, '{"name":"X","mobile":"9000000077","source":"Google","gclid":"g2","problem":"secret"}');
  PERFORM pg_temp.must_be('same mobile, other source: same lead', (v->>'lead_id')::uuid = l.id
    AND (SELECT source = 'Meta Ad' AND gclid IS NULL FROM leads WHERE id = l.id)
    AND (SELECT details = '{"gclid":"g2"}' FROM lead_touches WHERE lead_id = l.id));
  PERFORM pg_temp.must_fail('no mobile and no form ID',
    format('SELECT tracking_intake_lead(%L, ''{"name":"x","source":"Website"}'')', srk), '%valid mobile%');

  -- Saved IDs are locked, for the database owner too.
  PERFORM pg_temp.must_fail('source changed', format('UPDATE leads SET source = ''Google'' WHERE id = %L', l.id), '%cannot be changed%');
  PERFORM pg_temp.must_fail('ID changed', format('UPDATE leads SET meta_lead_id = ''1'' WHERE id = %L', l.id), '%cannot be changed%');
  PERFORM pg_temp.must_fail('ID removed', format('UPDATE leads SET campaign_id = NULL WHERE id = %L', l.id), '%cannot be changed%');

  -- Reception's answer is kept beside the source.
  PERFORM pg_temp.act_as('a2');
  PERFORM tracking_mark_arrived(l.id, 'Referral', 'U-77');
  PERFORM pg_temp.act_as('');
  PERFORM pg_temp.must_be('arrival keeps the source',
    (SELECT source = 'Meta Ad' AND stated_source = 'Referral' FROM leads WHERE id = l.id));
  PERFORM pg_temp.must_be('visit is reported', pg_temp.events(l.id) = 'LeadReceived:pending,Visited:pending');
END;
$$;

-- ------------------------------------------------------------
-- The funnel: each outcome once
-- ------------------------------------------------------------
DO $$
DECLARE v_lead UUID := pg_temp.form_lead('9200000001'); v_reason TEXT; v_event TEXT;
BEGIN
  PERFORM pg_temp.act_as('a1');
  EXECUTE pg_temp.call(v_lead, 'No Answer', 'New');
  EXECUTE pg_temp.call(v_lead, 'Busy', 'New');
  EXECUTE pg_temp.call(v_lead, 'Switched Off', 'New');
  PERFORM pg_temp.must_be('unanswered calls tell Meta nothing', pg_temp.events(v_lead) = 'LeadReceived:pending');
  EXECUTE pg_temp.call(v_lead, 'Connected', 'Contacted');
  EXECUTE pg_temp.call(v_lead, 'Connected', 'Contacted');
  EXECUTE pg_temp.call(v_lead, 'Call Back Later', 'Contacted');
  PERFORM pg_temp.must_be('follow-ups report once', pg_temp.events(v_lead) = 'Contacted:pending,LeadReceived:pending');
  EXECUTE pg_temp.call(v_lead, 'Connected', 'Appointment Booked');
  EXECUTE pg_temp.call(v_lead, 'Connected', 'Appointment Booked');
  EXECUTE pg_temp.call(v_lead, 'No Answer', 'Appointment Booked');
  PERFORM pg_temp.act_as('a2');
  PERFORM tracking_mark_arrived(v_lead, 'Walk-in', 'U-1');
  PERFORM pg_temp.act_as('a0');
  PERFORM tracking_set_stage(v_lead, 'Treatment Started');
  PERFORM pg_temp.must_be('whole funnel, once each', pg_temp.events(v_lead) =
    'AppointmentBooked:pending,Contacted:pending,LeadReceived:pending,Qualified:pending,TreatmentStarted:pending,Visited:pending');
  -- Lost after the visit is no bad lead, whatever the reason says.
  PERFORM tracking_set_stage(v_lead, 'Lost', 'Not interested');
  PERFORM pg_temp.must_be('lost after the visit stays internal', (SELECT count(*) FROM meta_events WHERE lead_id = v_lead) = 6);
  PERFORM pg_temp.must_fail('a second event of one name',
    format($q$INSERT INTO meta_events (hospital_id, lead_id, event_name, is_test, occurred_at)
      SELECT hospital_id, id, 'Visited', TRUE, NOW() FROM leads WHERE id = %L$q$, v_lead), '%duplicate key%');

  -- Closing reasons and what they tell Meta.
  PERFORM pg_temp.act_as('a1');
  FOR v_reason, v_event IN SELECT * FROM (VALUES
    ('Junk or spam', 'JunkLead'), ('wrong NUMBER', 'WrongNumber'), ('Duplicate lead', 'DuplicateLead'),
    ('Not interested', 'NotInterested'), ('Already treated elsewhere', 'AlreadyTreatedElsewhere'),
    ('Service not available', 'ServiceNotAvailable'), ('Too far', 'OutOfServiceArea'),
    ('Too expensive', NULL), ('Went to another hospital', NULL), ('moved away', NULL)) x(r, e) LOOP
    v_lead := pg_temp.form_lead('93' || lpad(abs(hashtext(v_reason) % 100000000)::text, 8, '0'));
    EXECUTE pg_temp.call(v_lead, 'Connected', 'Lost', v_reason);
    PERFORM pg_temp.must_be(v_reason, (SELECT string_agg(event_name, ',') IS NOT DISTINCT FROM v_event
      FROM meta_events WHERE lead_id = v_lead AND event_name NOT IN ('LeadReceived', 'Contacted')));
  END LOOP;

  -- Nobody spoke: these reasons are refused.
  v_lead := pg_temp.form_lead('9200000002');
  FOREACH v_reason IN ARRAY ARRAY['Not interested', 'Too far', 'Service not available', 'Already treated elsewhere'] LOOP
    PERFORM pg_temp.must_fail(v_reason || ' without a conversation', pg_temp.call(v_lead, 'No Answer', 'Lost', v_reason), '%nobody spoke%');
  END LOOP;
  PERFORM pg_temp.must_fail('wrong number, not answered', pg_temp.call(v_lead, 'Busy', 'Lost', 'Wrong number'), '%nobody answered%');
  -- Booked, did not come, does not answer: still no negative.
  EXECUTE pg_temp.call(v_lead, 'Connected', 'Appointment Booked');
  PERFORM pg_temp.must_fail('missed visit closed as not interested',
    pg_temp.call(v_lead, 'No Answer', 'Lost', 'Not interested'), '%nobody spoke%');
  PERFORM pg_temp.must_fail('missed visit closed as unreachable',
    pg_temp.call(v_lead, 'No Answer', 'Lost', 'Not reachable'), '%too early%');
  PERFORM pg_temp.must_be('nothing negative was queued', pg_temp.events(v_lead) =
    'AppointmentBooked:pending,Contacted:pending,LeadReceived:pending,Qualified:pending');
  PERFORM pg_temp.act_as('');
END;
$$;

-- ------------------------------------------------------------
-- Unreachable: 6 calls, 4 days, 2 times of day, an hour apart
-- ------------------------------------------------------------
DO $$
DECLARE
  v_case RECORD; v_lead UUID; v_at TEXT; v_n INTEGER := 0;
  v_base DATE := (NOW() AT TIME ZONE 'Asia/Kolkata')::date - 6;
BEGIN
  FOR v_case IN SELECT * FROM (VALUES
    -- Earlier calls as "day hh:mm outcome"; today's closing call is not among them.
    ('five calls', FALSE, ARRAY['0 10:00', '1 18:00', '2 10:00', '3 18:00', '4 10:00']),
    ('three days', FALSE, ARRAY['0 10:00', '0 18:00', '1 10:00', '1 18:00', '2 10:00', '2 18:00']),
    ('same time every day', FALSE, ARRAY['0 10:00', '1 10:10', '2 10:20', '3 10:30', '4 10:40', '5 10:50']),
    ('calls minutes apart', FALSE, ARRAY['0 10:00', '0 10:05', '1 18:00', '1 18:05', '2 10:00', '3 18:00']),
    ('spoke in between', FALSE, ARRAY['0 10:00', '1 18:00', '2 10:00', '2 18:00 Connected', '3 18:00', '4 10:00', '5 18:00']),
    ('rule met', TRUE, ARRAY['0 10:00', '1 18:00', '2 10:00', '3 18:00', '4 10:00', '4 18:00']),
    ('rule met after a conversation', TRUE, ARRAY['0 08:00 Connected', '0 10:00', '1 18:00', '2 10:00', '3 18:00', '4 10:00', '4 18:00'])
  ) x(name, met, calls) LOOP
    v_n := v_n + 1;
    v_lead := pg_temp.form_lead('940000000' || v_n);
    UPDATE leads SET created_at = NOW() - INTERVAL '9 days' WHERE id = v_lead;
    FOREACH v_at IN ARRAY v_case.calls LOOP
      INSERT INTO lead_events (hospital_id, lead_id, kind, from_stage, to_stage, outcome, actor_name, created_at)
      SELECT hospital_id, id, 'call', 'New', 'New', COALESCE(NULLIF(split_part(v_at, ' ', 3), ''), 'No Answer'), 'x',
        (v_base + split_part(v_at, ' ', 1)::int + split_part(v_at, ' ', 2)::time) AT TIME ZONE 'Asia/Kolkata'
      FROM leads WHERE id = v_lead;
    END LOOP;
    PERFORM pg_temp.must_be('Unreachable: ' || v_case.name, (tracking_unreachable_gap(v_lead) IS NULL) = v_case.met);
  END LOOP;

  PERFORM pg_temp.act_as('a1');
  PERFORM pg_temp.must_fail('unreachable while speaking', pg_temp.call(v_lead, 'Connected', 'Lost', 'Not reachable'), '%nobody answered%');
  EXECUTE pg_temp.call(v_lead, 'No Answer', 'Lost', 'Not reachable');
  PERFORM pg_temp.must_be('Unreachable is reported', pg_temp.events(v_lead) LIKE '%Unreachable:pending%');
  v_lead := pg_temp.form_lead('9400000099');
  PERFORM pg_temp.must_fail('unreachable on the first call', pg_temp.call(v_lead, 'No Answer', 'Lost', 'Not reachable'), '%1 of 6 calls%');
  PERFORM pg_temp.must_be('a refused close saves nothing', (SELECT stage = 'New' AND call_count = 0 FROM leads WHERE id = v_lead));
  PERFORM pg_temp.act_as('');
END;
$$;

-- ------------------------------------------------------------
-- Correcting a source by hand: staff yes, viewer no, always in the log
-- ------------------------------------------------------------
DO $$
DECLARE
  v_lead UUID;
  v_events TEXT;
  v_user TEXT;
  v_source TEXT;
  v JSONB;
BEGIN
  v_lead := (tracking_intake_lead('20000000-0000-4000-8000-00000000000a',
    '{"name":"TEST","mobile":"9000000088","source":"Website","fbclid":"f88","landing_page":"https://h.test/x"}')->>'lead_id')::uuid;
  v_events := pg_temp.events(v_lead);
  FOR v_user, v_source IN VALUES ('a1', 'Facebook'), ('a2', 'GBP'), ('a4', 'Google Ads'), ('a0', 'Instagram') LOOP
    PERFORM pg_temp.act_as(v_user);
    SET LOCAL ROLE authenticated;
    v := tracking_set_source(v_lead, v_source);
    RESET ROLE;
    PERFORM pg_temp.must_be(v_user || ' corrects the source',
      v->>'source' = v_source AND (SELECT source FROM leads WHERE id = v_lead) = v_source);
  END LOOP;
  PERFORM tracking_set_source(v_lead, 'Instagram');  -- no change, no line in the log
  PERFORM pg_temp.must_be('who, from what, to what', (
    SELECT string_agg(actor_role || ':' || (details->>'source_before') || '>' || (details->>'source'), ',' ORDER BY id)
    FROM tracking_audit_log WHERE entity_id = v_lead AND details ? 'source_before')
    = 'caller:Website>Facebook,reception:Facebook>GBP,admin:GBP>Google Ads,owner:Google Ads>Instagram');
  PERFORM pg_temp.must_be('click ID and Meta events stay',
    (SELECT fbclid = 'f88' FROM leads WHERE id = v_lead) AND pg_temp.events(v_lead) = v_events);
  PERFORM pg_temp.must_fail('old source chosen', format('SELECT tracking_set_source(%L, ''Google'')', v_lead), '%Choose the source%');
  PERFORM pg_temp.must_fail('unknown source chosen', format('SELECT tracking_set_source(%L, ''YouTube'')', v_lead), '%Choose the source%');
  PERFORM pg_temp.must_fail('lead of nobody', 'SELECT tracking_set_source(gen_random_uuid(), ''GBP'')', '%not found%');
  PERFORM pg_temp.must_fail('source changed directly after a correction',
    format('UPDATE leads SET source = ''GBP'' WHERE id = %L', v_lead), '%cannot be changed%');

  PERFORM pg_temp.must_be('queue filter', (SELECT bool_and(r->>'source' = 'Instagram') AND count(*) >= 1
    FROM jsonb_array_elements(tracking_queue('new', 'Instagram')->'rows') r));
  PERFORM pg_temp.must_be('filter keeps the counts',
    tracking_queue('new', 'GBP')->'counts' = tracking_queue('new')->'counts');

  FOREACH v_source IN ARRAY ARRAY['Facebook', 'GBP', 'Google Ads'] LOOP
    PERFORM pg_temp.must_be(v_source || ' link', length(tracking_add_link('TEST', v_source)) = 6);
  END LOOP;
  PERFORM pg_temp.act_as('a3');
  PERFORM pg_temp.must_fail('viewer corrects the source', format('SELECT tracking_set_source(%L, ''GBP'')', v_lead), '%role%');
  PERFORM pg_temp.act_as('');

  -- An old name is still accepted, so older leads and links keep working.
  INSERT INTO leads (hospital_id, lead_code, source, is_test)
  VALUES ('20000000-0000-4000-8000-00000000000a', 'SRK-ZZZZ2', 'Reception-Digital', TRUE);
END;
$$;

-- ------------------------------------------------------------
-- Settings: owner only, secrets never come back
-- ------------------------------------------------------------
DO $$
DECLARE v_user TEXT; v_call TEXT; v JSONB;
BEGIN
  FOREACH v_user IN ARRAY ARRAY['a1', 'a2', 'a3', 'a4'] LOOP
    PERFORM pg_temp.act_as(v_user);
    SET LOCAL ROLE authenticated;
    FOREACH v_call IN ARRAY ARRAY['tracking_setup()', 'tracking_save_setup(''{"mode":"off"}'')', 'tracking_add_link(''x'', ''Google'')'] LOOP
      PERFORM pg_temp.must_fail(v_user || ' calls ' || v_call, 'SELECT ' || v_call, '%role%');
    END LOOP;
    IF v_user <> 'a4' THEN
      FOREACH v_call IN ARRAY ARRAY['tracking_meta_sync()', 'tracking_meta_retry()', 'tracking_report()'] LOOP
        PERFORM pg_temp.must_fail(v_user || ' calls ' || v_call, 'SELECT ' || v_call, '%role%');
      END LOOP;
    END IF;
    RESET ROLE;
  END LOOP;

  PERFORM pg_temp.act_as('a0');
  SET LOCAL ROLE authenticated;
  FOREACH v_call IN ARRAY ARRAY['hospital_meta', 'meta_events', 'meta_form_leads', 'lead_touches', 'tracking_links'] LOOP
    PERFORM pg_temp.must_fail('owner reads ' || v_call, 'SELECT * FROM ' || v_call, '%permission denied%');
  END LOOP;
  PERFORM pg_temp.must_fail('owner claims events', 'SELECT meta_claim_events(1)', '%permission denied%');
  PERFORM pg_temp.must_fail('owner creates leads by hand',
    'SELECT tracking_intake_lead(''20000000-0000-4000-8000-00000000000a'', ''{}'')', '%permission denied%');
  PERFORM pg_temp.must_fail('sending without a token', 'SELECT tracking_save_setup(''{"mode":"test"}'')', '%token first%');
  PERFORM tracking_save_setup('{"dataset_id":"123456789","access_token":"ENC-SECRET"}');
  PERFORM pg_temp.must_fail('test mode without a code', 'SELECT tracking_save_setup(''{"mode":"test"}'')', '%test event code%');
  PERFORM pg_temp.must_fail('unknown field', 'SELECT tracking_save_setup(''{"tested_at":"2026-01-01"}'')', '%unknown setting%');
  PERFORM pg_temp.must_fail('live on a test hospital', 'SELECT tracking_save_setup(''{"mode":"live"}'')', '%test hospital%');
  PERFORM tracking_save_setup('{"mode":"test","test_event_code":"TEST1","work_start":"09:00","work_end":"19:00"}');
  v := tracking_setup();
  PERFORM pg_temp.must_be('setup shows flags, not secrets',
    (v->>'has_access_token')::boolean AND v::text NOT LIKE '%SECRET%' AND v->>'mode' = 'test');
  RESET ROLE;
  PERFORM pg_temp.must_be('no secret in the log', NOT EXISTS (SELECT 1 FROM tracking_audit_log WHERE details::text LIKE '%SECRET%'));
  UPDATE hospitals SET is_test = FALSE;
  PERFORM pg_temp.must_fail('live without a test', 'SELECT tracking_save_setup(''{"mode":"live"}'')', '%test event first%');
  UPDATE hospital_meta SET tested_at = NOW();
  PERFORM tracking_save_setup('{"mode":"live"}');
  PERFORM tracking_save_setup('{"access_token":"ENC-NEW"}');
  PERFORM pg_temp.must_be('a new token stops live sending', (SELECT mode = 'off' AND tested_at IS NULL FROM hospital_meta));
  PERFORM tracking_save_setup('{"mode":"test"}');
  UPDATE hospitals SET is_test = TRUE;
  PERFORM pg_temp.act_as('');
END;
$$;

-- ------------------------------------------------------------
-- The queue: one sender per event, retry, no doubles
-- ------------------------------------------------------------
DO $$
DECLARE v JSONB; v2 JSONB; e JSONB; v_id UUID; v_wa UUID; v_n INTEGER;
BEGIN
  SELECT count(*) INTO v_n FROM meta_events WHERE status = 'pending';
  -- Sending Off hands out nothing and leaves everything as it was.
  UPDATE hospital_meta SET mode = 'off';
  PERFORM pg_temp.must_be('Sending Off hands out nothing', jsonb_array_length(meta_claim_events(100)) = 0);
  PERFORM pg_temp.must_be('Sending Off changes nothing', v_n = (SELECT count(*) FROM meta_events
    WHERE status = 'pending' AND attempts = 0));
  UPDATE hospital_meta SET mode = 'test';
  v := meta_claim_events(100);
  v2 := meta_claim_events(100);
  PERFORM pg_temp.must_be('all due events handed out', jsonb_array_length(v) = v_n AND v_n > 10);
  PERFORM pg_temp.must_be('and only once', jsonb_array_length(v2) = 0);
  PERFORM pg_temp.must_be('nothing about the illness leaves', v::text NOT ILIKE '%knee%' AND NOT v::text ~ '"(problem|department|area|city|reason|name)"');
  PERFORM pg_temp.must_be('test code travels along', (SELECT bool_and(x->>'test_event_code' = 'TEST1') FROM jsonb_array_elements(v) x));
  SELECT x INTO e FROM jsonb_array_elements(v) x WHERE x->>'channel' = 'whatsapp' LIMIT 1;
  PERFORM pg_temp.must_be('WhatsApp event holds its IDs only', e->>'ctwa_clid' = 'clid-A' AND e->>'waba_id' = '555000111'
    AND e->>'mobile' IS NULL AND e->>'meta_lead_id' IS NULL);
  v_wa := (e->>'id')::uuid;
  SELECT (x->>'id')::uuid INTO v_id FROM jsonb_array_elements(v) x WHERE x->>'channel' = 'form' LIMIT 1;

  -- Sent stays sent.
  UPDATE meta_events SET status = 'sent' WHERE status = 'sending' AND id NOT IN (v_id, v_wa);
  -- A failure waits, comes back, and ends as failed after 8 tries.
  FOR i IN 1..8 LOOP
    PERFORM meta_finish_event(v_id, 'retry', 'busy');
    PERFORM pg_temp.must_be('waits after try ' || i, jsonb_array_length(meta_claim_events(100)) = 0);
    EXIT WHEN i = 8;
    PERFORM pg_temp.must_be('backoff grows', (SELECT next_attempt_at > NOW() FROM meta_events WHERE id = v_id));
    UPDATE meta_events SET next_attempt_at = NOW() WHERE id = v_id;
    PERFORM pg_temp.must_be('same event ID again', meta_claim_events(100)->0->>'id' = v_id::text);
  END LOOP;
  PERFORM pg_temp.must_be('gives up after 8', (SELECT status = 'failed' AND last_error = 'busy' FROM meta_events WHERE id = v_id));
  -- One click brings it back; the result of a late answer cannot undo "sent".
  PERFORM pg_temp.act_as('a4');
  PERFORM pg_temp.must_be('retry by the admin', (tracking_meta_retry()->>'retried')::int = 1);
  PERFORM pg_temp.must_be('sync report', tracking_meta_sync()->'leads'->0 ? 'events');
  PERFORM pg_temp.act_as('');
  PERFORM meta_claim_events(100);
  PERFORM meta_finish_event(v_id, 'sent', NULL, 'trace-1', FALSE, TRUE);
  PERFORM meta_finish_event(v_id, 'failed', 'late');
  PERFORM pg_temp.must_be('sent is final', (SELECT status = 'sent' AND last_error IS NULL AND sent_in_test FROM meta_events WHERE id = v_id));

  -- The sender died with a WhatsApp event in hand: never sent twice.
  UPDATE meta_events SET claimed_at = NOW() - INTERVAL '1 hour' WHERE id = v_wa;
  PERFORM pg_temp.must_be('interrupted WhatsApp event is not resent', jsonb_array_length(meta_claim_events(100)) = 0);
  PERFORM pg_temp.must_be('it asks for a person', (SELECT status = 'failed' AND unsure FROM meta_events WHERE id = v_wa));
  PERFORM pg_temp.act_as('a0');
  PERFORM pg_temp.must_be('nor by the retry button', (tracking_meta_retry()->>'retried')::int = 0);
  PERFORM pg_temp.act_as('');
  -- Meta removes doubles of the others by event ID, so those go again.
  UPDATE meta_events SET status = 'sending', claimed_at = NOW() - INTERVAL '1 hour', next_attempt_at = NOW()
  WHERE id = v_id;
  PERFORM pg_temp.must_be('interrupted form event goes again', jsonb_array_length(meta_claim_events(100)) = 1);

  -- Too old for Meta; and dummy leads never go out live.
  UPDATE meta_events SET status = 'pending', occurred_at = NOW() - INTERVAL '8 days' WHERE id = v_id;
  PERFORM pg_temp.must_be('older than 7 days', jsonb_array_length(meta_claim_events(100)) = 0);
  PERFORM pg_temp.must_be('too old is failed', (SELECT status = 'failed' FROM meta_events WHERE id = v_id));
  UPDATE meta_events SET status = 'pending', occurred_at = NOW() WHERE id = v_id;
  UPDATE hospital_meta SET mode = 'live';
  PERFORM pg_temp.must_be('dummy leads stay home in live mode', jsonb_array_length(meta_claim_events(100)) = 0);
  UPDATE hospital_meta SET mode = 'test';
  UPDATE meta_events SET is_test = FALSE WHERE id = v_id;
  PERFORM pg_temp.must_be('real leads stay home in test mode', jsonb_array_length(meta_claim_events(100)) = 0);
  PERFORM pg_temp.must_be('leads without a Meta ID were never touched',
    (SELECT bool_and(status = 'skipped' AND attempts = 0) FROM meta_events WHERE channel IS NULL));
END;
$$;
SET LOCAL ROLE service_role;
SELECT pg_temp.must_fail('server rewrites an event', $q$UPDATE meta_events SET status = 'sent'$q$, '%permission denied%');
RESET ROLE;

-- ------------------------------------------------------------
-- Reports
-- ------------------------------------------------------------
DO $$
DECLARE v JSONB; v_case RECORD;
BEGIN
  FOR v_case IN SELECT * FROM (VALUES
    ('in hours', '2026-07-01 11:00', '2026-07-01 11:15'), ('at night', '2026-07-01 23:00', '2026-07-02 09:15'),
    ('early', '2026-07-01 06:00', '2026-07-01 09:15'), ('last minutes', '2026-07-01 18:50', '2026-07-02 09:15')
  ) x(name, came, due) LOOP
    PERFORM pg_temp.must_be('due ' || v_case.name, tracking_call_due(v_case.came::timestamp AT TIME ZONE 'Asia/Kolkata',
      'Asia/Kolkata', '09:00', '19:00') = v_case.due::timestamp AT TIME ZONE 'Asia/Kolkata');
  END LOOP;

  PERFORM pg_temp.act_as('a4');
  v := tracking_report(30);
  PERFORM pg_temp.must_be('groups add up', (SELECT count(*) FROM leads) = ALL (
    SELECT sum((g->>'leads')::int) FROM jsonb_array_elements(v->'groups') g GROUP BY g->>'kind'));
  PERFORM pg_temp.must_be('junk is counted', (SELECT sum((g->>'junk')::int) FROM jsonb_array_elements(v->'groups') g
    WHERE g->>'kind' = 'source') = 3);
  PERFORM pg_temp.must_be('visits by source', (SELECT (g->>'visited')::int FROM jsonb_array_elements(v->'groups') g
    WHERE g->>'kind' = 'source' AND g->>'name' = 'Meta Ad') = 2);
  -- Backdated leads without a call are late.
  PERFORM pg_temp.must_be('late list', (v->'response'->>'late')::int >= 1 AND jsonb_array_length(v->'late') >= 1);
  -- Two WhatsApp chats came without any mark.
  PERFORM pg_temp.must_be('daily check: ' || (v->'daily'->0)::text, jsonb_array_length(v->'daily') = 7
    AND (v->'daily'->0->>'arrived')::int = 2 AND (v->'daily'->0->>'mismatch')::int = 0
    AND (v->'daily'->0->>'unknown')::int = 2);
  PERFORM pg_temp.act_as('');
END;
$$;

-- ------------------------------------------------------------
-- WhatsApp ads: only the two names Meta lists are ever queued
-- ------------------------------------------------------------
DO $$
DECLARE l leads; v_reason TEXT; v_event TEXT; v_n INTEGER := 10;
BEGIN
  l := pg_temp.message(10, 'Hi', '{"source_type":"ad","source_id":"12010","ctwa_clid":"clid-10"}');
  PERFORM pg_temp.act_as('a1');
  EXECUTE pg_temp.call(l.id, 'Connected', 'Contacted');
  EXECUTE pg_temp.call(l.id, 'Connected', 'Appointment Booked');
  PERFORM pg_temp.act_as('a2');
  PERFORM tracking_mark_arrived(l.id, 'Meta Ad', 'U-10');
  PERFORM pg_temp.act_as('a0');
  PERFORM tracking_set_stage(l.id, 'Treatment Started');
  PERFORM pg_temp.must_be('WhatsApp funnel: two events wait, the rest stay here', pg_temp.events(l.id) =
    'AppointmentBooked:skipped,Contacted:skipped,LeadReceived:pending,Qualified:pending,TreatmentStarted:skipped,Visited:skipped');
  FOR v_reason, v_event IN SELECT * FROM (VALUES
    ('Junk or spam', 'JunkLead'), ('Wrong number', 'WrongNumber'), ('Duplicate lead', 'DuplicateLead'),
    ('Not interested', 'NotInterested'), ('Already treated elsewhere', 'AlreadyTreatedElsewhere'),
    ('Service not available', 'ServiceNotAvailable'), ('Too far', 'OutOfServiceArea')) x(r, e) LOOP
    v_n := v_n + 1;
    PERFORM pg_temp.act_as('');
    l := pg_temp.message(v_n, 'Hi', format('{"source_type":"ad","source_id":"1","ctwa_clid":"clid-%s"}', v_n)::jsonb);
    PERFORM pg_temp.act_as('a1');
    EXECUTE pg_temp.call(l.id, 'Connected', 'Lost', v_reason);
    PERFORM pg_temp.must_be('WhatsApp closed: ' || v_reason, (SELECT count(*) = 1 AND bool_and(status = 'skipped'
      AND last_error LIKE 'Meta has no such event%') FROM meta_events WHERE lead_id = l.id AND event_name = v_event));
  END LOOP;
  PERFORM pg_temp.act_as('');
  PERFORM pg_temp.must_be('the WhatsApp queue holds allowed names only',
    (SELECT array_agg(DISTINCT event_name ORDER BY event_name) = ARRAY['LeadReceived', 'Qualified']
     FROM meta_events WHERE channel = 'whatsapp'));
END;
$$;

ROLLBACK;
