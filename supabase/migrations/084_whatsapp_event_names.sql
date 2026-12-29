-- ============================================================
-- 084_whatsapp_event_names.sql — only names Meta lists for WhatsApp ads
--
-- Meta's list for business messaging has two names that fit a lead here:
-- LeadSubmitted (LeadReceived) and QualifiedLead (Qualified). Every other
-- outcome of a WhatsApp ad lead stays in the CRM as "not sent". Leads from
-- forms and the website report as before.
-- https://developers.facebook.com/docs/marketing-api/conversions-api/business-messaging/
-- ============================================================

CREATE OR REPLACE FUNCTION public.meta_queue(p_lead leads, p_event TEXT, p_at TIMESTAMPTZ)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO meta_events (hospital_id, lead_id, event_name, channel, is_test, occurred_at, status, last_error)
  SELECT p_lead.hospital_id, p_lead.id, p_event, CASE WHEN c.internal IS NULL THEN c.channel END,
         p_lead.is_test, p_at, CASE WHEN c.internal IS NULL THEN 'pending' ELSE 'skipped' END, c.internal
  FROM (
    SELECT channel, CASE
      WHEN channel IS NULL THEN 'No Meta ID: internal only'
      WHEN channel = 'whatsapp' AND p_event NOT IN ('LeadReceived', 'Qualified')
        THEN 'Meta has no such event for WhatsApp ads: internal only' END AS internal
    FROM (SELECT CASE WHEN p_lead.meta_lead_id IS NOT NULL THEN 'form'
                      WHEN p_lead.ctwa_clid IS NOT NULL THEN 'whatsapp'
                      WHEN p_lead.fbclid IS NOT NULL THEN 'website' END AS channel) x
  ) c
  ON CONFLICT (lead_id, event_name) DO NOTHING;
$$;

COMMENT ON COLUMN public.meta_events.channel IS
  'How Meta matches the lead. NULL: internal only, never sent; last_error says why.';

-- What already waits, or could be retried. Sent events stay on record, and
-- so do those Meta may have received.
UPDATE public.meta_events
SET status = 'skipped', channel = NULL, last_error = 'Meta has no such event for WhatsApp ads: internal only'
WHERE channel = 'whatsapp' AND event_name NOT IN ('LeadReceived', 'Qualified')
  AND (status = 'pending' OR (status = 'failed' AND NOT unsure));
