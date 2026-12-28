import { decrypt } from '@/lib/whatsapp/encryption'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { buildEvent, sendEvent, UnsendableError, type DueEvent, type SendResult } from './events'
import { fetchFormLeads } from './form-leads'

const BATCH = 20
const MAX_BATCHES = 10

/**
 * Send what is due. The database hands each event to one sender only, so
 * overlapping runs are harmless.
 */
export async function sendDueEvents(): Promise<{ sent: number; failed: number }> {
  const db = supabaseAdmin()
  const total = { sent: 0, failed: 0 }
  for (let i = 0; i < MAX_BATCHES; i++) {
    const { data, error } = await db.rpc('meta_claim_events', { p_limit: BATCH })
    if (error) throw new Error(`claiming events failed: ${error.code}`)
    const due = data as DueEvent[]
    await Promise.all(
      due.map(async (event) => {
        let outcome = await deliver(event)
        // Meta drops a repeated event ID, except for WhatsApp: there a
        // second try could count twice, so a person has to look.
        if (outcome.result === 'retry' && outcome.unsure && event.channel === 'whatsapp') {
          outcome = { ...outcome, result: 'failed', error: `${outcome.error}; it may have arrived, so it is not sent again` }
        }
        total[outcome.result === 'sent' ? 'sent' : 'failed']++
        const failure = outcome.result === 'sent' ? null : outcome
        const { error: saveError } = await db.rpc('meta_finish_event', {
          p_id: event.id,
          p_result: outcome.result,
          p_error: failure?.error ?? null,
          p_trace: outcome.trace ?? null,
          p_unsure: failure?.unsure ?? false,
          p_test: event.test_event_code !== null,
        })
        if (saveError) console.error('[meta] result not saved:', event.id, saveError.code)
      }),
    )
    if (due.length < BATCH) break
  }
  return total
}

async function deliver(event: DueEvent): Promise<SendResult> {
  if (!event.dataset_id || !event.access_token) {
    return { result: 'failed', error: 'The dataset ID or access token is missing' }
  }
  let token: string
  try {
    token = decrypt(event.access_token)
  } catch {
    return { result: 'failed', error: 'The saved access token cannot be read. Save it again' }
  }
  try {
    return await sendEvent(buildEvent(event), {
      datasetId: event.dataset_id,
      token,
      testCode: event.test_event_code,
    })
  } catch (err) {
    if (err instanceof UnsendableError) return { result: 'failed', error: err.message }
    throw err
  }
}

const QUIET_MS = 30_000
let running = false
let lastRun = 0

/**
 * Fetch new form leads and send what is due. Runs after each hospital
 * action and from the cron route. Never throws.
 */
export async function runMetaWork(now = false): Promise<void> {
  if (running || (!now && Date.now() - lastRun < QUIET_MS)) return
  running = true
  lastRun = Date.now()
  try {
    await fetchFormLeads()
    await sendDueEvents()
  } catch (err) {
    console.error('[meta] run failed:', err instanceof Error ? err.message : 'unknown')
  } finally {
    running = false
  }
}
