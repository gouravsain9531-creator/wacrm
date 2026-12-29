import { createHash } from 'node:crypto'
import { metaApiBase } from '@/lib/whatsapp/meta-version'

// Outcomes to Meta's Conversions API. A payload holds the event, the time
// and what the lead is matched by. Never the problem, department, place or
// page the patient read, and a phone number only as a hash.

/** One row handed out by `meta_claim_events` (migration 082). */
export interface DueEvent {
  id: string
  event_name: string
  channel: 'form' | 'whatsapp' | 'website'
  occurred_at: string
  dataset_id: string | null
  access_token: string | null
  test_event_code: string | null
  meta_lead_id: string | null
  ctwa_clid: string | null
  waba_id: string | null
  fbclid: string | null
  mobile: string | null
  landing_page: string | null
  client_user_agent: string | null
  lead_created_at: string
}

/** WhatsApp ads: the only outcomes Meta lists a name for. The others stay here (migration 084). */
const WHATSAPP_NAMES: Record<string, string> = {
  LeadReceived: 'LeadSubmitted',
  Qualified: 'QualifiedLead',
}

/** The event cannot be built from what is saved. Trying again will not help. */
export class UnsendableError extends Error {}

export const hashed = (value: string) => createHash('sha256').update(value).digest('hex')

/** Digits with the country code, as Meta wants a phone before hashing. */
export function hashPhone(mobile: string): string {
  return hashed(mobile.replace(/\D/g, '').replace(/^0+/, ''))
}

export function buildEvent(e: DueEvent): Record<string, unknown> {
  const event = {
    event_name: e.event_name,
    event_time: Math.floor(Date.parse(e.occurred_at) / 1000),
    event_id: e.id,
  }
  if (e.channel === 'form') {
    return {
      ...event,
      action_source: 'system_generated',
      user_data: { lead_id: e.meta_lead_id },
      custom_data: { event_source: 'crm', lead_event_source: '1Million CRM' },
    }
  }
  if (e.channel === 'whatsapp') {
    const name = WHATSAPP_NAMES[e.event_name]
    if (!name) throw new UnsendableError('Meta has no such event for WhatsApp ads')
    if (!e.waba_id) throw new UnsendableError('The WhatsApp account ID is missing in WhatsApp settings')
    return {
      ...event,
      event_name: name,
      action_source: 'business_messaging',
      messaging_channel: 'whatsapp',
      user_data: { whatsapp_business_account_id: e.waba_id, ctwa_clid: e.ctwa_clid },
    }
  }
  const user = {
    ...(e.mobile ? { ph: [hashPhone(e.mobile)] } : {}),
    fbc: `fb.1.${Date.parse(e.lead_created_at)}.${e.fbclid}`,
    ...(e.client_user_agent ? { client_user_agent: e.client_user_agent } : {}),
  }
  if (e.event_name !== 'LeadReceived') {
    const inPerson = e.event_name === 'Visited' || e.event_name === 'TreatmentStarted'
    return { ...event, action_source: inPerson ? 'physical_store' : 'phone_call', user_data: user }
  }
  if (!e.landing_page || !e.client_user_agent) {
    throw new UnsendableError('The website did not send the page address and browser')
  }
  return {
    ...event,
    action_source: 'website',
    // The address without its path: "/knee-surgery" would give away the problem.
    event_source_url: `${new URL(e.landing_page).origin}/`,
    user_data: user,
  }
}

export type SendResult =
  | { result: 'sent'; trace?: string }
  /** `unsure`: Meta may have the event although it did not say so. */
  | { result: 'retry' | 'failed'; error: string; trace?: string; unsure?: boolean }

/** Nothing left this server. */
const NOT_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'])
/** Too many calls, or "try again later". */
const BUSY = new Set([1, 2, 4, 17, 32, 341, 613])

export interface GraphError {
  message?: string
  error_user_msg?: string
  code?: number
  is_transient?: boolean
  fbtrace_id?: string
}

export function isBusy(status: number, error: GraphError | undefined): boolean {
  return status === 429 || Boolean(error && (error.is_transient || BUSY.has(error.code ?? 0)))
}

export async function sendEvent(
  event: Record<string, unknown>,
  to: { datasetId: string; token: string; testCode: string | null },
): Promise<SendResult> {
  const body = JSON.stringify({
    data: [event],
    ...(to.testCode ? { test_event_code: to.testCode } : {}),
    // A lead ID is an integer to Meta and can be larger than a JS number holds.
  }).replace(/"lead_id":"(\d+)"/, '"lead_id":$1')

  let res: Response
  let answer: { events_received?: number; fbtrace_id?: string; error?: GraphError } | null
  try {
    res = await fetch(`${metaApiBase()}/${to.datasetId}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${to.token}` },
      body,
      signal: AbortSignal.timeout(20_000),
    })
    answer = await res.json().catch(() => null)
  } catch (err) {
    const code = (err as { cause?: { code?: string } }).cause?.code
    return NOT_SENT.has(code ?? '')
      ? { result: 'retry', error: 'Could not reach Meta' }
      : { result: 'retry', error: 'Meta did not answer', unsure: true }
  }

  const trace = answer?.fbtrace_id ?? answer?.error?.fbtrace_id
  if (res.ok && answer && !answer.error) {
    return answer.events_received === 0
      ? { result: 'failed', error: 'Meta received the call but no event', trace }
      : { result: 'sent', trace }
  }
  if (!answer?.error) {
    return { result: 'retry', error: `Meta answered ${res.status} without a reason`, unsure: true }
  }
  return {
    result: isBusy(res.status, answer.error) ? 'retry' : 'failed',
    error: errorMessage(answer.error, to.token),
    trace,
  }
}

export function errorMessage(error: GraphError, token: string): string {
  const text = [error.error_user_msg ?? error.message ?? 'Refused', error.code ? `(code ${error.code})` : '']
  return `Meta: ${text.join(' ').trim()}`.replaceAll(token, '***').slice(0, 500)
}
