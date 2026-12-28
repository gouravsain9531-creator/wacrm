import { supabaseAdmin } from '@/lib/flows/admin-client'
import { decrypt } from '@/lib/whatsapp/encryption'
import { metaApiBase } from '@/lib/whatsapp/meta-version'
import { errorMessage, isBusy, type GraphError } from './events'

// Lead forms on Facebook and Instagram. Meta's notice holds only IDs; the
// answers are fetched with the Page token, which needs `leads_retrieval`.

const digits = (value: unknown): string | undefined => {
  const text = typeof value === 'number' || typeof value === 'string' ? String(value) : ''
  return /^\d{5,25}$/.test(text) ? text : undefined
}

export interface FormNotice {
  leadgen_id: string
  page_id: string
  ids: { form_id?: string; ad_id?: string; adset_id?: string }
}

/** The lead notices in a Page webhook. IDs are read from quoted text: some are too long for a JS number. */
export function readNotices(rawBody: string): FormNotice[] {
  const body = JSON.parse(rawBody.replace(/("(?:leadgen_id|page_id|form_id|ad_id|adgroup_id)"\s*:\s*)(\d+)/g, '$1"$2"'))
  if (body?.object !== 'page' || !Array.isArray(body.entry)) return []
  return body.entry.flatMap((entry: { changes?: unknown }) =>
    (Array.isArray(entry?.changes) ? entry.changes : []).flatMap(
      (change: { field?: string; value?: Record<string, unknown> }) => {
        const leadgen_id = digits(change?.value?.leadgen_id)
        const page_id = digits(change?.value?.page_id)
        if (change?.field !== 'leadgen' || !leadgen_id || !page_id) return []
        const { form_id, ad_id, adgroup_id } = change.value!
        return [{
          leadgen_id,
          page_id,
          ids: { form_id: digits(form_id), ad_id: digits(ad_id), adset_id: digits(adgroup_id) },
        }]
      },
    ),
  )
}

/** Keep the notices of known Pages. Throws when the database fails, so Meta tries again. */
export async function storeNotices(notices: FormNotice[]): Promise<number> {
  if (!notices.length) return 0
  const db = supabaseAdmin()
  const { data: pages, error } = await db
    .from('hospital_meta')
    .select('hospital_id, page_id')
    .in('page_id', [...new Set(notices.map((n) => n.page_id))])
  if (error) throw new Error(`looking up the Page failed: ${error.code}`)
  const hospitalOf = new Map(pages.map((p) => [p.page_id as string, p.hospital_id as string]))
  const rows = notices
    .filter((n) => hospitalOf.has(n.page_id))
    .map((n) => ({
      leadgen_id: n.leadgen_id,
      hospital_id: hospitalOf.get(n.page_id),
      ids: { ...n.ids, page_id: n.page_id },
    }))
  if (!rows.length) return 0
  const { error: saveError } = await db
    .from('meta_form_leads')
    .upsert(rows, { onConflict: 'leadgen_id', ignoreDuplicates: true })
  if (saveError) throw new Error(`saving the notice failed: ${saveError.code}`)
  return rows.length
}

interface GraphLead {
  field_data?: { name?: string; values?: unknown[] }[]
  form_id?: string
  ad_id?: string
  adset_id?: string
  campaign_id?: string
  campaign_name?: string
  error?: GraphError
}

const NOT_ANSWERS = /^(email|work_email|phone_number|work_phone_number|full_name|first_name|last_name|city|state|country|zip_code|post_code|postal_code|street_address|province|department|date_of_birth|gender|inbox_url)$/

/** Form answers as the fields of a lead. */
export function readAnswers(lead: GraphLead) {
  const answers = new Map(
    (lead.field_data ?? []).map((f) => [
      String(f.name ?? '').toLowerCase(),
      (f.values ?? []).map(String).join(', ').trim(),
    ]),
  )
  const name = answers.get('full_name') || [answers.get('first_name'), answers.get('last_name')].filter(Boolean).join(' ')
  return {
    name,
    mobile: answers.get('phone_number') || answers.get('work_phone_number') || '',
    city: answers.get('city') ?? '',
    department: answers.get('department') ?? '',
    problem: [...answers].filter(([q, a]) => a && !NOT_ANSWERS.test(q)).map(([, a]) => a).join('; '),
  }
}

const MAX_ATTEMPTS = 6
const BASIC = 'created_time,ad_id,form_id,field_data'

async function getLead(id: string, token: string): Promise<{ status: number; lead: GraphLead }> {
  const get = async (fields: string) => {
    const res = await fetch(`${metaApiBase()}/${id}?fields=${fields}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    })
    return { status: res.status, lead: (await res.json()) as GraphLead }
  }
  const full = await get(`${BASIC},adset_id,campaign_id,campaign_name`)
  // The campaign needs ad permissions the Page token may not have.
  return full.lead.error && !isBusy(full.status, full.lead.error) ? get(BASIC) : full
}

/** Fetch and save the form leads that are waiting. */
export async function fetchFormLeads(): Promise<void> {
  const db = supabaseAdmin()
  const { data: due, error } = await db
    .from('meta_form_leads')
    .select('leadgen_id, hospital_id, ids, attempts')
    .eq('status', 'pending')
    .lte('next_attempt_at', new Date().toISOString())
    .order('created_at')
    .limit(20)
  if (error) throw new Error(`reading form leads failed: ${error.code}`)

  for (const row of due) {
    const attempts = row.attempts + 1
    const wait = Math.min(2 ** attempts, 360) * 60_000
    // Taken by whoever counts it up first.
    const { data: mine } = await db
      .from('meta_form_leads')
      .update({ attempts, next_attempt_at: new Date(Date.now() + wait).toISOString() })
      .eq('leadgen_id', row.leadgen_id)
      .eq('attempts', row.attempts)
      .eq('status', 'pending')
      .select('leadgen_id')
    if (!mine?.length) continue

    const problem = await saveFormLead(row)
    await db
      .from('meta_form_leads')
      .update({
        status: !problem ? 'saved' : problem.final || attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
        last_error: problem?.error ?? null,
      })
      .eq('leadgen_id', row.leadgen_id)
  }
}

async function saveFormLead(row: {
  leadgen_id: string
  hospital_id: string
  ids: Record<string, string>
}): Promise<{ error: string; final: boolean } | null> {
  const db = supabaseAdmin()
  const { data: settings } = await db
    .from('hospital_meta')
    .select('page_token')
    .eq('hospital_id', row.hospital_id)
    .maybeSingle()
  if (!settings?.page_token) return { error: 'The Page access token is missing', final: true }
  let token: string
  try {
    token = decrypt(settings.page_token)
  } catch {
    return { error: 'The saved Page access token cannot be read. Save it again', final: true }
  }

  let answer: Awaited<ReturnType<typeof getLead>>
  try {
    answer = await getLead(row.leadgen_id, token)
  } catch {
    return { error: 'Meta did not answer', final: false }
  }
  const { status, lead } = answer
  if (lead.error) {
    return { error: errorMessage(lead.error, token), final: !isBusy(status, lead.error) }
  }
  const { error } = await db.rpc('tracking_intake_lead', {
    p_hospital_id: row.hospital_id,
    p_lead: {
      ...readAnswers(lead),
      source: 'Meta Ad',
      meta_lead_id: row.leadgen_id,
      page_id: row.ids.page_id,
      form_id: lead.form_id ?? row.ids.form_id,
      ad_id: lead.ad_id ?? row.ids.ad_id,
      adset_id: lead.adset_id ?? row.ids.adset_id,
      campaign_id: lead.campaign_id,
      campaign: lead.campaign_name,
    },
  })
  return error ? { error: `Could not save the lead (${error.code})`, final: false } : null
}
