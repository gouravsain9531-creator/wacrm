-- Hospital isolation, staff limits, append-only history and WhatsApp
-- routing. Every block raises on the first breach.
BEGIN;

CREATE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims',
    json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;
-- Runs a statement as the signed-in user and requires it to be refused.
CREATE FUNCTION pg_temp.must_fail(p_what TEXT, p_sql TEXT, p_like TEXT DEFAULT '%') RETURNS VOID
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

-- One owner, two hospitals, staff in each.
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-4000-8000-0000000000a0', 'owner@track.test'),
  ('00000000-0000-4000-8000-0000000000a1', 'srk-caller@track.test'),
  ('00000000-0000-4000-8000-0000000000a2', 'srk-reception@track.test'),
  ('00000000-0000-4000-8000-0000000000a3', 'srk-viewer@track.test'),
  ('00000000-0000-4000-8000-0000000000a4', 'srk-admin@track.test'),
  ('00000000-0000-4000-8000-0000000000b1', 'amr-caller@track.test'),
  ('00000000-0000-4000-8000-0000000000b2', 'amr-reception@track.test');

INSERT INTO accounts (id, name, owner_user_id) VALUES
  ('10000000-0000-4000-8000-00000000000b', 'Amritam', '00000000-0000-4000-8000-0000000000a0');
INSERT INTO hospitals (id, account_id, name, code, is_test)
SELECT '20000000-0000-4000-8000-00000000000a', account_id, 'SRK', 'SRK', TRUE
FROM profiles WHERE user_id = '00000000-0000-4000-8000-0000000000a0';
INSERT INTO hospitals (id, account_id, name, code, is_test) VALUES
  ('20000000-0000-4000-8000-00000000000b', '10000000-0000-4000-8000-00000000000b', 'Amritam', 'AMR', TRUE);

UPDATE profiles p SET account_id = h.account_id, account_role = v.role::account_role_enum
FROM (VALUES
  ('srk-caller@track.test', 'SRK', 'caller'), ('srk-reception@track.test', 'SRK', 'reception'),
  ('srk-viewer@track.test', 'SRK', 'viewer'), ('srk-admin@track.test', 'SRK', 'admin'),
  ('amr-caller@track.test', 'AMR', 'caller'), ('amr-reception@track.test', 'AMR', 'reception')
) AS v(email, code, role) JOIN hospitals h ON h.code = v.code
WHERE p.email = v.email;

-- ------------------------------------------------------------
-- WhatsApp: each number routes to its own hospital
-- ------------------------------------------------------------
INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token)
SELECT '00000000-0000-4000-8000-0000000000a0', account_id, 'pn-' || code, 'enc' FROM hospitals;

INSERT INTO contacts (id, user_id, account_id, phone, name)
SELECT ('30000000-0000-4000-8000-00000000000' || lower(right(id::text, 1)))::uuid,
       '00000000-0000-4000-8000-0000000000a0', account_id, '919000000001', 'TEST ' || code FROM hospitals;
INSERT INTO conversations (id, user_id, account_id, contact_id)
SELECT ('40000000-0000-4000-8000-00000000000' || right(id::text, 1))::uuid, user_id, account_id, id FROM contacts
WHERE id::text LIKE '30000000%';

DO $$
DECLARE
  v_first JSONB; v_again JSONB; v_amr JSONB; v_ad JSONB;
  v_srk UUID; v_amr_account UUID;
BEGIN
  SELECT account_id INTO v_srk FROM whatsapp_config WHERE phone_number_id = 'pn-SRK';
  SELECT account_id INTO v_amr_account FROM whatsapp_config WHERE phone_number_id = 'pn-AMR';
  v_first := tracking_inbound_lead(v_srk, '30000000-0000-4000-8000-00000000000a', '40000000-0000-4000-8000-00000000000a');
  v_again := tracking_inbound_lead(v_srk, '30000000-0000-4000-8000-00000000000a', '40000000-0000-4000-8000-00000000000a');
  v_amr := tracking_inbound_lead(v_amr_account, '30000000-0000-4000-8000-00000000000b', '40000000-0000-4000-8000-00000000000b');
  PERFORM pg_temp.must_be('first message creates a lead', (v_first->>'created')::boolean);
  PERFORM pg_temp.must_be('second message reuses it', NOT (v_again->>'created')::boolean AND v_again->>'lead_id' = v_first->>'lead_id');
  PERFORM pg_temp.must_be('same mobile in the other hospital is its own lead', (v_amr->>'created')::boolean);
  PERFORM pg_temp.must_be('code format', v_first->>'lead_code' ~ '^SRK-[2-9A-HJ-NP-Z]{5}$' AND v_amr->>'lead_code' ~ '^AMR-');
  PERFORM pg_temp.must_be('contact of another account is refused',
    tracking_inbound_lead(v_srk, '30000000-0000-4000-8000-00000000000b', '40000000-0000-4000-8000-00000000000b') IS NULL);
  PERFORM set_config('t.srk_lead', v_first->>'lead_id', true);
  PERFORM set_config('t.amr_lead', v_amr->>'lead_id', true);
END;
$$;

SELECT pg_temp.must_fail('one account holding two numbers',
  $q$INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token)
     SELECT user_id, account_id, 'pn-extra', 'enc' FROM whatsapp_config WHERE phone_number_id = 'pn-SRK'$q$, '%duplicate%');
SELECT pg_temp.must_fail('two hospitals sharing one number',
  $q$UPDATE whatsapp_config SET phone_number_id = 'pn-SRK' WHERE phone_number_id = 'pn-AMR'$q$, '%duplicate%');
SELECT pg_temp.must_fail('two open leads for one mobile',
  $q$INSERT INTO leads (hospital_id, lead_code, patient_mobile, source)
     VALUES ('20000000-0000-4000-8000-00000000000a', 'SRK-ZZZZZ', '090000 00001', 'Call')$q$, '%duplicate%');
SELECT pg_temp.must_fail('a note filed under another hospital than its lead',
  format($q$INSERT INTO lead_notes (hospital_id, lead_id, author_name, author_role, body)
     VALUES ('20000000-0000-4000-8000-00000000000b', %L, 'x', 'x', 'x')$q$, current_setting('t.srk_lead')), '%foreign key%');

-- ------------------------------------------------------------
-- SRK caller
-- ------------------------------------------------------------
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000a1');
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  srk TEXT := current_setting('t.srk_lead'); amr TEXT := current_setting('t.amr_lead');
  tomorrow TEXT := (NOW() + INTERVAL '1 day')::text;
  q JSONB;
BEGIN
  q := tracking_queue('new');
  PERFORM pg_temp.must_be('caller sees only the SRK lead', jsonb_array_length(q->'rows') = 1 AND q->'rows'->0->>'id' = srk);
  PERFORM pg_temp.must_be('mobile is masked in lists', q::text NOT LIKE '%9000000001%');
  PERFORM pg_temp.must_be('only own hospital listed', (SELECT count(*) FROM my_hospitals()) = 1);

  PERFORM pg_temp.must_fail('caller opens an Amritam lead', format('SELECT tracking_open_lead(%L)', amr), '%not found%');
  PERFORM pg_temp.must_fail('caller edits an Amritam lead',
    format('SELECT tracking_save_call(%L, ''No Answer'', ''New'', NULL, ''{}'', %L)', amr, tomorrow), '%not found%');
  PERFORM pg_temp.must_fail('caller switches hospital', $q$SELECT switch_hospital('20000000-0000-4000-8000-00000000000b')$q$, '%access%');
  PERFORM pg_temp.must_fail('caller reads the leads table', 'SELECT * FROM leads', '%permission denied%');
  PERFORM pg_temp.must_fail('caller updates the leads table', $q$UPDATE leads SET stage = 'Visited'$q$, '%permission denied%');
  PERFORM pg_temp.must_fail('caller deletes a lead', 'DELETE FROM leads', '%permission denied%');
  PERFORM pg_temp.must_fail('caller deletes a note', 'DELETE FROM lead_notes', '%permission denied%');
  PERFORM pg_temp.must_fail('caller reads the audit log', 'SELECT * FROM tracking_audit_log', '%permission denied%');

  PERFORM pg_temp.must_fail('caller marks Visited from a call',
    format('SELECT tracking_save_call(%L, ''Connected'', ''Visited'', ''x'', ''{}'', %L, ''d'', ''a'', ''c'')', srk, tomorrow), '%cannot be set%');
  PERFORM pg_temp.must_fail('caller marks Arrived', format('SELECT tracking_mark_arrived(%L, ''Call'', ''U1'')', srk), '%role%');
  PERFORM pg_temp.must_fail('caller uses walk-in', $q$SELECT tracking_walk_in('x', '9111111111', 'U1')$q$, '%role%');
  PERFORM pg_temp.must_fail('caller searches reception', $q$SELECT tracking_reception_search('TEST')$q$, '%role%');
  PERFORM pg_temp.must_fail('caller sets a post-visit stage', format('SELECT tracking_set_stage(%L, ''Treatment Started'')', srk), '%role%');
  PERFORM pg_temp.must_fail('caller opens the after-visit list', $q$SELECT tracking_queue('visited')$q$, '%role%');
  PERFORM pg_temp.must_fail('caller exports', 'SELECT tracking_export()', '%role%');
  PERFORM pg_temp.must_fail('caller opens the dashboard', 'SELECT tracking_dashboard()', '%role%');
  PERFORM pg_temp.must_fail('caller creates inbound leads',
    format('SELECT tracking_inbound_lead(%L, %L, %L)', srk, srk, srk), '%permission denied%');
  PERFORM pg_temp.must_fail('caller writes the audit log',
    $q$SELECT tracking_log('20000000-0000-4000-8000-00000000000a', 'view', 'x')$q$, '%permission denied%');

  PERFORM pg_temp.must_fail('connected call without a note',
    format('SELECT tracking_save_call(%L, ''Connected'', ''Contacted'', NULL, ''{}'', %L, ''d'', ''a'', ''c'')', srk, tomorrow), '%patient said%');
  PERFORM pg_temp.must_fail('open lead without a next date',
    format('SELECT tracking_save_call(%L, ''No Answer'', ''New'')', srk), '%next date%');
  PERFORM pg_temp.must_fail('Lost without a reason', format('SELECT tracking_save_call(%L, ''Connected'', ''Lost'', ''x'')', srk), '%reason%');
  PERFORM pg_temp.must_fail('unanswered call moves the stage',
    format('SELECT tracking_save_call(%L, ''Busy'', ''Qualified'', NULL, ''{}'', %L)', srk, tomorrow), '%spoke%');

  PERFORM tracking_save_call(srk::uuid, 'Connected', 'Appointment Booked', 'TEST knee pain', '{urgent}', tomorrow::timestamptz, 'Orthopedics', 'Area', 'City');
  PERFORM pg_temp.must_fail('stage goes backwards',
    format('SELECT tracking_save_call(%L, ''Connected'', ''Contacted'', ''x'', ''{}'', %L)', srk, tomorrow), '%go back%');
  q := tracking_queue('tomorrow');
  PERFORM pg_temp.must_be('booked lead is in Coming Tomorrow', (q->'counts'->>'tomorrow')::int = 1 AND (q->'counts'->>'new')::int = 0);
  PERFORM pg_temp.must_be('note is on the timeline', tracking_open_lead(srk::uuid)::text LIKE '%TEST knee pain%');
END;
$$;

-- Existing CRM tables: staff cannot delete (RLS filters the row out).
DELETE FROM contacts;
RESET ROLE;
SELECT pg_temp.must_be('caller deleted no contact', (SELECT count(*) FROM contacts WHERE id::text LIKE '30000000%') = 2);

-- ------------------------------------------------------------
-- SRK reception
-- ------------------------------------------------------------
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000a2');
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  srk TEXT := current_setting('t.srk_lead'); amr TEXT := current_setting('t.amr_lead'); r JSONB;
BEGIN
  PERFORM pg_temp.must_be('search finds the SRK lead only', jsonb_array_length(tracking_reception_search('9000000001')) = 1);
  PERFORM pg_temp.must_be('search by name', jsonb_array_length(tracking_reception_search('test srk')) = 1);
  PERFORM pg_temp.must_be('Amritam name is not found', jsonb_array_length(tracking_reception_search('test amr')) = 0);
  PERFORM pg_temp.must_fail('two-letter search', $q$SELECT tracking_reception_search('te')$q$, '%at least%');
  PERFORM pg_temp.must_be('caller notes are not on the reception card', tracking_reception_lead(srk::uuid)::text NOT LIKE '%knee%');
  PERFORM pg_temp.must_fail('reception opens an Amritam lead', format('SELECT tracking_reception_lead(%L)', amr), '%not found%');
  PERFORM pg_temp.must_fail('reception opens the caller view', format('SELECT tracking_open_lead(%L)', srk), '%role%');
  PERFORM pg_temp.must_fail('reception writes a call note',
    format('SELECT tracking_save_call(%L, ''No Answer'', ''New'')', srk), '%role%');
  PERFORM pg_temp.must_fail('reception edits a note', $q$UPDATE lead_notes SET body = 'x'$q$, '%permission denied%');
  PERFORM pg_temp.must_fail('reception exports', 'SELECT tracking_export()', '%role%');
  PERFORM pg_temp.must_be('reception has no inbox or contacts',
    (SELECT count(*) FROM contacts) = 0 AND (SELECT count(*) FROM conversations) = 0);

  PERFORM pg_temp.must_fail('arrival without UHID', format('SELECT tracking_mark_arrived(%L, ''WhatsApp'', '' '')', srk), '%UHID%');
  PERFORM pg_temp.must_fail('arrival without source', format('SELECT tracking_mark_arrived(%L, NULL, ''u-1'')', srk), '%source%');
  PERFORM pg_temp.must_be('arrival saved', (tracking_mark_arrived(srk::uuid, 'WhatsApp', 'u-1', 'Orthopedics', 'Dr Test')->>'saved')::boolean);
  PERFORM pg_temp.must_fail('arrival twice', format('SELECT tracking_mark_arrived(%L, ''WhatsApp'', ''u-1'')', srk), '%already%');

  PERFORM pg_temp.must_fail('walk-in without source', $q$SELECT tracking_walk_in('TEST Two', '9000000002', 'U-1')$q$, '%source%');
  PERFORM pg_temp.must_fail('walk-in with an old source', $q$SELECT tracking_walk_in('TEST Two', '9000000002', 'U-1', 'Reception-Digital')$q$, '%source%');
  r := tracking_walk_in('TEST Two', '9000000002', 'U-1', 'Walk-in');
  PERFORM pg_temp.must_be('duplicate UHID warns and does not save', NOT (r->>'saved')::boolean AND r ? 'duplicate_uhid');
  r := tracking_walk_in('TEST Two', '9000000002', 'U-1', 'Instagram', p_confirm_duplicate => TRUE);
  PERFORM pg_temp.must_be('confirmed duplicate saves', (r->>'saved')::boolean);
  r := tracking_walk_in('TEST Three', '+91 90000 00001', 'U-3', 'Walk-in');
  PERFORM pg_temp.must_be('walk-in with a known mobile points to the open lead', r->'existing_lead'->>'id' = srk);
END;
$$;
RESET ROLE;

-- ------------------------------------------------------------
-- Viewer and admin
-- ------------------------------------------------------------
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000a3');
SET LOCAL ROLE authenticated;
SELECT pg_temp.must_be('viewer sees SRK counts only', (SELECT d->'total'->>'leads' = '2' AND jsonb_array_length(d->'hospitals') = 1 FROM tracking_dashboard() d));
SELECT pg_temp.must_fail('viewer opens the queue', $q$SELECT tracking_queue('new')$q$, '%role%');
SELECT pg_temp.must_fail('viewer searches', $q$SELECT tracking_reception_search('TEST')$q$, '%role%');
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000a4');
SELECT pg_temp.must_be('admin reads the audit log', jsonb_array_length(tracking_audit()) > 5);
DO $$
DECLARE v_user TEXT; v_call TEXT;
BEGIN
  -- caller, reception, viewer, admin of SRK, then caller and reception of Amritam
  FOREACH v_user IN ARRAY ARRAY['a1', 'a2', 'a3', 'a4', 'b1', 'b2'] LOOP
    PERFORM pg_temp.act_as(('00000000-0000-4000-8000-0000000000' || v_user)::uuid);
    FOREACH v_call IN ARRAY ARRAY[
      'tracking_export()', 'tracking_export(p_all => TRUE)',
      $q$tracking_export('20000000-0000-4000-8000-00000000000a')$q$,
      $q$tracking_export('20000000-0000-4000-8000-00000000000b')$q$
    ] LOOP
      PERFORM pg_temp.must_fail(v_user || ' calls ' || v_call, 'SELECT ' || v_call, '%role%');
    END LOOP;
  END LOOP;
END;
$$;
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000a4');
SELECT pg_temp.must_fail('admin switches hospital', $q$SELECT switch_hospital('20000000-0000-4000-8000-00000000000b')$q$, '%access%');
RESET ROLE;

-- ------------------------------------------------------------
-- Amritam staff: the same walls from the other side
-- ------------------------------------------------------------
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000b1');
SET LOCAL ROLE authenticated;
SELECT pg_temp.must_fail('Amritam caller opens an SRK lead', format('SELECT tracking_open_lead(%L)', current_setting('t.srk_lead')), '%not found%');
SELECT pg_temp.must_be('Amritam caller sees one lead', (tracking_queue('new')->'counts'->>'new')::int = 1);
SELECT pg_temp.must_be('Amritam caller reads no SRK contact', (SELECT count(*) FROM contacts) = 1);
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000b2');
SELECT pg_temp.must_be('Amritam reception cannot find SRK patients', jsonb_array_length(tracking_reception_search('test srk')) = 0);
RESET ROLE;

-- ------------------------------------------------------------
-- Second layer: even with table access handed out by mistake, RLS alone
-- keeps the hospitals apart and refuses writes.
-- ------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON leads, lead_notes, lead_events, appointments, tracking_audit_log TO authenticated;
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000a1');
SET LOCAL ROLE authenticated;
UPDATE leads SET city = 'hacked';
DELETE FROM appointments;
SELECT pg_temp.must_be('RLS: SRK caller sees SRK rows only',
  (SELECT count(*) FILTER (WHERE hospital_id = '20000000-0000-4000-8000-00000000000b') = 0 AND count(*) = 2 FROM leads));
SELECT pg_temp.must_be('RLS: caller cannot read the audit log', (SELECT count(*) FROM tracking_audit_log) = 0);
SELECT pg_temp.must_fail('RLS: caller inserts a lead',
  $q$INSERT INTO leads (hospital_id, lead_code, source) VALUES ('20000000-0000-4000-8000-00000000000a', 'SRK-YYYYY', 'Call')$q$, '%row-level security%');
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000a2');
SELECT pg_temp.must_be('RLS: reception cannot read notes', (SELECT count(*) FROM lead_notes) = 0);
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000b1');
SELECT pg_temp.must_be('RLS: Amritam caller sees Amritam rows only', (SELECT count(*) = 1 AND bool_and(lead_code LIKE 'AMR-%') FROM leads));
RESET ROLE;
SELECT pg_temp.must_be('RLS: nothing was written',
  (SELECT count(*) FROM leads WHERE city = 'hacked') = 0 AND (SELECT count(*) FROM appointments) = 1);

-- ------------------------------------------------------------
-- History cannot be rewritten, not even by the database owner role
-- ------------------------------------------------------------
SELECT pg_temp.must_fail('note edited', $q$UPDATE lead_notes SET body = 'x'$q$, '%append-only%');
SELECT pg_temp.must_fail('event deleted', 'DELETE FROM lead_events', '%append-only%');
SELECT pg_temp.must_fail('audit row deleted', 'DELETE FROM tracking_audit_log', '%append-only%');
SELECT pg_temp.must_fail('account with a hospital deleted',
  $q$DELETE FROM accounts WHERE id = '10000000-0000-4000-8000-00000000000b'$q$, '%foreign key%');

-- ------------------------------------------------------------
-- API keys: an admin cannot create one, whichever way they try
-- ------------------------------------------------------------
SELECT set_config('t.key', format(
  $q$INSERT INTO api_keys (account_id, created_by, name, key_prefix, key_hash) VALUES (%L, %L, 'k', 'p', 'admin-key')$q$,
  (SELECT account_id FROM hospitals WHERE code = 'SRK'), '00000000-0000-4000-8000-0000000000a4'), true);
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000a4');
SET LOCAL ROLE authenticated;
SELECT pg_temp.must_fail('admin creates an API key', current_setting('t.key'), '%must be created by the owner%');
RESET ROLE;
SELECT set_config('request.jwt.claims', '', true);
SET LOCAL ROLE service_role;
SELECT pg_temp.must_fail('server creates a key for an admin', current_setting('t.key'), '%must be created by the owner%');
RESET ROLE;
-- The row-level policy refuses on its own, without the trigger.
ALTER TABLE api_keys DISABLE TRIGGER require_api_key_maker;
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000a4');
SET LOCAL ROLE authenticated;
SELECT pg_temp.must_fail('policy: admin creates an API key', current_setting('t.key'), '%row-level security%');
RESET ROLE;
ALTER TABLE api_keys ENABLE TRIGGER require_api_key_maker;

-- ------------------------------------------------------------
-- Webhook steps: only the owner adds or changes one
-- ------------------------------------------------------------
INSERT INTO automations (id, user_id, account_id, name, trigger_type)
SELECT '50000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a0', account_id, 'Hook', 'new_message_received'
FROM hospitals WHERE code = 'SRK';
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000a0');
SET LOCAL ROLE authenticated;
INSERT INTO automation_steps (id, automation_id, step_type, step_config, position) VALUES
  ('51000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000001', 'send_webhook', '{"url":"https://owner.example"}', 0);
RESET ROLE;
DO $$
DECLARE v_user TEXT;
BEGIN
  FOREACH v_user IN ARRAY ARRAY['a1', 'a4'] LOOP
    PERFORM pg_temp.act_as(('00000000-0000-4000-8000-0000000000' || v_user)::uuid);
    SET LOCAL ROLE authenticated;
    PERFORM pg_temp.must_fail(v_user || ' adds a webhook step',
      $q$INSERT INTO automation_steps (automation_id, step_type, step_config, position) VALUES ('50000000-0000-4000-8000-000000000001', 'send_webhook', '{"url":"https://x.example"}', 5)$q$, '%only the owner%');
    PERFORM pg_temp.must_fail(v_user || ' redirects the webhook',
      $q$UPDATE automation_steps SET step_config = '{"url":"https://x.example"}' WHERE step_type = 'send_webhook'$q$, '%only the owner%');
    INSERT INTO automation_steps (automation_id, step_type, step_config, position)
    VALUES ('50000000-0000-4000-8000-000000000001', 'send_message', '{"url":"https://x.example"}', 5);
    PERFORM pg_temp.must_fail(v_user || ' turns a message into a webhook',
      $q$UPDATE automation_steps SET step_type = 'send_webhook' WHERE step_type = 'send_message'$q$, '%only the owner%');
    UPDATE automation_steps SET position = position + 1 WHERE step_type = 'send_webhook';
    RESET ROLE;
  END LOOP;
  PERFORM pg_temp.must_be('webhook still goes to the owner''s address',
    (SELECT string_agg(step_config->>'url', ',') = 'https://owner.example' AND max(position) = 2 FROM automation_steps WHERE step_type = 'send_webhook'));
END;
$$;

-- ------------------------------------------------------------
-- Owner: both hospitals, one at a time; API keys survive switching
-- ------------------------------------------------------------
SELECT pg_temp.act_as('00000000-0000-4000-8000-0000000000a0');
INSERT INTO api_keys (account_id, created_by, name, key_prefix, key_hash)
SELECT account_id, '00000000-0000-4000-8000-0000000000a0', 'k', 'p', 'h' FROM hospitals WHERE code = 'SRK';
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  PERFORM pg_temp.must_be('owner sees both hospitals', (SELECT count(*) FROM my_hospitals()) = 2);
  PERFORM pg_temp.must_be('owner exports SRK', jsonb_array_length(tracking_export()) = 2);
  PERFORM pg_temp.must_be('owner exports Amritam without switching',
    (SELECT count(*) = 1 AND bool_and(r->>'hospital' = 'Amritam' AND r->>'patient_mobile' IS NOT NULL)
     FROM jsonb_array_elements(tracking_export('20000000-0000-4000-8000-00000000000b')) r));
  PERFORM pg_temp.must_be('owner exports both hospitals in one file',
    (SELECT string_agg(r->>'hospital', ',') = 'Amritam,SRK,SRK' FROM jsonb_array_elements(tracking_export(p_all => TRUE)) r));
  PERFORM pg_temp.must_fail('owner exports a hospital that is not theirs',
    $q$SELECT tracking_export('20000000-0000-4000-8000-0000000000ff')$q$, '%role%');
  PERFORM pg_temp.must_be('owner dashboard compares both', jsonb_array_length(tracking_dashboard()->'hospitals') = 2);
  PERFORM pg_temp.must_be('visited leads leave the call queues', (SELECT q->'counts'->>'visited' = '2' AND q->'counts'->>'followup' = '0'
    AND q->'counts'->>'tomorrow' = '0' FROM tracking_queue('visited') q));
  PERFORM tracking_set_stage(current_setting('t.srk_lead')::uuid, 'Treatment Started');
  PERFORM switch_hospital('20000000-0000-4000-8000-00000000000b');
  PERFORM pg_temp.must_be('after the switch: Amritam export', jsonb_array_length(tracking_export()) = 1);
  PERFORM pg_temp.must_be('after the switch: Amritam contacts only', (SELECT count(*) = 1 AND bool_and(name = 'TEST AMR') FROM contacts));
  PERFORM pg_temp.must_be('after the switch: own WhatsApp number', (SELECT string_agg(phone_number_id, ',') FROM whatsapp_config) = 'pn-AMR');
  PERFORM switch_hospital('20000000-0000-4000-8000-00000000000a');
  PERFORM pg_temp.must_be('and back', (tracking_dashboard()->'total'->>'visited')::int = 2);
END;
$$;
RESET ROLE;
SELECT pg_temp.must_be('API key survived', (SELECT revoked_at IS NULL FROM api_keys WHERE key_hash = 'h'));
SELECT pg_temp.must_be('exports are audited', (SELECT count(*) FROM tracking_audit_log WHERE action = 'export' AND actor_name <> '') = 5);
SELECT pg_temp.must_be('a combined export is in the log of each hospital',
  (SELECT string_agg(h.code || ':' || (l.details->>'rows'), ',' ORDER BY h.code) = 'AMR:1,SRK:2'
   FROM tracking_audit_log l JOIN hospitals h ON h.id = l.hospital_id
   WHERE l.action = 'export' AND (l.details->>'combined')::boolean));

-- ------------------------------------------------------------
-- Files: only the owner reads the store with their own login
-- ------------------------------------------------------------
INSERT INTO storage.objects (bucket_id, name, owner)
SELECT 'chat-media', 'account-' || account_id || '/' || f, o::uuid
FROM hospitals, (VALUES ('report.pdf', NULL), ('own.pdf', '00000000-0000-4000-8000-0000000000a4')) v(f, o)
WHERE code = 'SRK';
DO $$
DECLARE v RECORD; n INTEGER;
BEGIN
  FOR v IN SELECT * FROM (VALUES ('a0', 2), ('a1', 0), ('a2', 0), ('a3', 0), ('a4', 1), ('b1', 0)) x(u, want) LOOP
    PERFORM pg_temp.act_as(('00000000-0000-4000-8000-0000000000' || v.u)::uuid);
    SET LOCAL ROLE authenticated;
    SELECT count(*) INTO n FROM storage.objects WHERE bucket_id = 'chat-media';
    RESET ROLE;
    PERFORM pg_temp.must_be(v.u || ' reads ' || n || ' stored files', n = v.want);
  END LOOP;
END;
$$;
SELECT pg_temp.must_be('views are audited', (SELECT count(*) FROM tracking_audit_log WHERE action = 'view') >= 2);

-- Signed out: nothing at all.
SELECT set_config('request.jwt.claims', '', true);
SET LOCAL ROLE anon;
SELECT pg_temp.must_fail('anon calls the queue', $q$SELECT tracking_queue('new')$q$, '%permission denied%');
SELECT pg_temp.must_fail('anon exports', 'SELECT tracking_export()', '%permission denied%');
SELECT pg_temp.must_fail('anon reads hospitals', 'SELECT * FROM hospitals', '%permission denied%');
RESET ROLE;

ROLLBACK;
