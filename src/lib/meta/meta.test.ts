import { createHash, createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  rows: {} as Record<string, Record<string, unknown>[]>,
  upserts: [] as unknown[],
  updates: [] as Record<string, unknown>[],
  after: [] as (() => unknown)[],
}))

vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (work: () => unknown) => h.after.push(work),
}))
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    rpc: h.rpc,
    from: (table: string) => {
      const result = { data: h.rows[table] ?? [], error: null }
      const query: Record<string, unknown> = {
        then: (resolve: (r: unknown) => unknown) => resolve(result),
        maybeSingle: async () => ({ data: result.data[0] ?? null, error: null }),
        upsert: async (rows: unknown) => (h.upserts.push(rows), { error: null }),
        update: (change: Record<string, unknown>) => (h.updates.push(change), query),
      }
      for (const step of ['select', 'eq', 'in', 'not', 'lte', 'order', 'limit']) query[step] = () => query
      return query
    },
  }),
}))

import { GET as cron } from '@/app/api/meta/cron/route'
import { GET as verifyPage, POST as leadgen } from '@/app/api/meta/leadgen/route'
import { encrypt } from '@/lib/whatsapp/encryption'
import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { buildEvent, hashPhone, sendEvent, UnsendableError, type DueEvent } from './events'
import { fetchFormLeads, readAnswers, readNotices } from './form-leads'
import { sendDueEvents } from './sender'

const TOKEN = 'EAAB-secret-token-000000000'
const due = (over: Partial<DueEvent> = {}): DueEvent => ({
  id: '3b241101-e2bb-4255-8caf-4136c566a962',
  event_name: 'Qualified',
  channel: 'form',
  occurred_at: '2026-07-01T10:00:00Z',
  dataset_id: '123456789',
  access_token: encrypt(TOKEN),
  test_event_code: 'TEST1',
  meta_lead_id: '90071992547409931',
  ctwa_clid: null,
  waba_id: null,
  fbclid: null,
  mobile: null,
  landing_page: null,
  client_user_agent: null,
  lead_created_at: '2026-07-01T09:00:00Z',
  ...over,
})
const whatsapp = { channel: 'whatsapp', meta_lead_id: null, ctwa_clid: 'ClId', waba_id: '555' } as const
const website = {
  channel: 'website', meta_lead_id: null, fbclid: 'AbC', mobile: '+91 90000-00001',
  landing_page: 'https://hospital.test/knee-surgery', client_user_agent: 'Browser/1',
} as const

const fetchMock = vi.fn()
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

beforeEach(() => {
  vi.stubEnv('ENCRYPTION_KEYS', '')
  vi.stubEnv('ENCRYPTION_KEY', 'a'.repeat(64))
  vi.stubEnv('META_APP_SECRET', 'app-secret')
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  h.rpc.mockReset().mockResolvedValue({ data: [], error: null })
  h.rows = {}
  h.upserts = []
  h.updates = []
  h.after = []
  __resetRateLimitForTests()
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('what Meta is told', () => {
  it('form lead: by lead ID, as a CRM event', () => {
    expect(buildEvent(due())).toEqual({
      event_name: 'Qualified',
      event_time: 1782900000,
      event_id: '3b241101-e2bb-4255-8caf-4136c566a962',
      action_source: 'system_generated',
      user_data: { lead_id: '90071992547409931' },
      custom_data: { event_source: 'crm', lead_event_source: '1Million CRM' },
    })
  })

  it('WhatsApp ad: by click ID, under the names Meta lists', () => {
    expect(buildEvent(due(whatsapp))).toMatchObject({
      event_name: 'QualifiedLead',
      action_source: 'business_messaging',
      messaging_channel: 'whatsapp',
      user_data: { whatsapp_business_account_id: '555', ctwa_clid: 'ClId' },
    })
    expect(buildEvent(due({ ...whatsapp, event_name: 'LeadReceived' })).event_name).toBe('LeadSubmitted')
    expect(() => buildEvent(due({ ...whatsapp, waba_id: null }))).toThrow(UnsendableError)
  })

  it.each([
    'Contacted', 'AppointmentBooked', 'Visited', 'TreatmentStarted', 'JunkLead', 'WrongNumber', 'DuplicateLead',
    'NotInterested', 'AlreadyTreatedElsewhere', 'ServiceNotAvailable', 'OutOfServiceArea', 'Unreachable',
  ])('%s: refused for a WhatsApp ad, unchanged for form and website', async (event_name) => {
    expect(() => buildEvent(due({ ...whatsapp, event_name }))).toThrow('no such event')
    expect(buildEvent(due({ event_name })).event_name).toBe(event_name)
    expect(buildEvent(due({ ...website, event_name })).event_name).toBe(event_name)

    h.rpc.mockResolvedValueOnce({ data: [due({ ...whatsapp, event_name })], error: null })
    expect(await sendDueEvents()).toEqual({ sent: 0, failed: 1 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('website: click ID and hashed phone, never the page that was read', () => {
    const event = buildEvent(due({ ...website, event_name: 'LeadReceived' }))
    expect(event).toMatchObject({
      action_source: 'website',
      event_source_url: 'https://hospital.test/',
      user_data: {
        ph: [createHash('sha256').update('919000000001').digest('hex')],
        fbc: `fb.1.${Date.parse('2026-07-01T09:00:00Z')}.AbC`,
        client_user_agent: 'Browser/1',
      },
    })
    expect(JSON.stringify(event)).not.toMatch(/knee|9000000001/)
    expect(buildEvent(due({ ...website, event_name: 'Visited' })).action_source).toBe('physical_store')
    expect(buildEvent(due({ ...website, event_name: 'Contacted' })).action_source).toBe('phone_call')
  })

  it('hashes a phone the same however it is written', () => {
    expect(hashPhone('+91 90000 00001')).toBe(hashPhone('00919000000001'))
  })
})

describe('sending one event', () => {
  const to = { datasetId: '123456789', token: TOKEN, testCode: 'TEST1' }

  it('keeps every digit of a long lead ID, and the token out of the address', async () => {
    fetchMock.mockResolvedValue(answer(200, { events_received: 1, fbtrace_id: 'T' }))
    expect(await sendEvent(buildEvent(due()), to)).toEqual({ result: 'sent', trace: 'T' })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toMatch(/\/123456789\/events$/)
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(init.body).toContain('"lead_id":90071992547409931}')
    expect(init.body).toContain('"test_event_code":"TEST1"')
  })

  it('sends no test code in live mode', async () => {
    fetchMock.mockResolvedValue(answer(200, { events_received: 1 }))
    await sendEvent(buildEvent(due()), { ...to, testCode: null })
    expect(fetchMock.mock.calls[0][1].body).not.toContain('test_event_code')
  })

  it.each([
    ['refused', 400, { error: { message: `Bad token ${TOKEN}`, code: 190 } }, 'failed', undefined],
    ['too many calls', 400, { error: { message: 'Slow down', code: 17 } }, 'retry', undefined],
    ['Meta says later', 500, { error: { message: 'Oops', code: 99, is_transient: true } }, 'retry', undefined],
    ['error without a reason', 502, 'bad gateway', 'retry', true],
    ['nothing received', 200, { events_received: 0 }, 'failed', undefined],
  ])('%s', async (_, status, body, result, unsure) => {
    fetchMock.mockResolvedValue(answer(status, body))
    const outcome = await sendEvent(buildEvent(due()), to)
    expect(outcome).toMatchObject({ result, ...(unsure ? { unsure } : {}) })
    if (!unsure) expect(outcome).not.toHaveProperty('unsure')
    expect(JSON.stringify(outcome)).not.toContain(TOKEN)
  })

  it('knows a call that never left from one that got no answer', async () => {
    fetchMock.mockRejectedValueOnce(Object.assign(new TypeError(), { cause: { code: 'ENOTFOUND' } }))
    expect(await sendEvent({}, to)).toEqual({ result: 'retry', error: 'Could not reach Meta' })
    fetchMock.mockRejectedValueOnce(new DOMException('', 'TimeoutError'))
    expect(await sendEvent({}, to)).toMatchObject({ result: 'retry', unsure: true })
  })
})

describe('the send queue', () => {
  const finished = () => h.rpc.mock.calls.filter(([name]) => name === 'meta_finish_event').map(([, a]) => a)
  const claim = (...events: DueEvent[]) =>
    h.rpc.mockImplementation(async (name) => ({ data: name === 'meta_claim_events' ? events : null, error: null }))

  it('sends each handed-out event once and reports it', async () => {
    claim(due(), due({ id: 'b', ...whatsapp }))
    fetchMock.mockImplementation(async () => answer(200, { events_received: 1 }))
    expect(await sendDueEvents()).toEqual({ sent: 2, failed: 0 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(finished()).toEqual([
      expect.objectContaining({ p_result: 'sent', p_test: true }),
      expect.objectContaining({ p_id: 'b', p_result: 'sent' }),
    ])
  })

  it('one failure does not hold up the others', async () => {
    claim(due(), due({ id: 'b' }))
    fetchMock
      .mockResolvedValueOnce(answer(400, { error: { message: 'No', code: 100 } }))
      .mockResolvedValueOnce(answer(200, { events_received: 1 }))
    expect(await sendDueEvents()).toEqual({ sent: 1, failed: 1 })
  })

  it('no answer: a form event is tried again, a WhatsApp event is not', async () => {
    claim(due(), due({ id: 'b', ...whatsapp }))
    fetchMock.mockRejectedValue(new DOMException('', 'TimeoutError'))
    await sendDueEvents()
    expect(finished()).toEqual([
      expect.objectContaining({ p_result: 'retry', p_unsure: true }),
      expect.objectContaining({ p_id: 'b', p_result: 'failed', p_unsure: true }),
    ])
  })

  it('missing or unreadable settings fail without a call', async () => {
    claim(due({ dataset_id: null }), due({ access_token: 'junk' }), due({ ...whatsapp, waba_id: null }))
    expect(await sendDueEvents()).toEqual({ sent: 0, failed: 3 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('cron needs the shared secret', async () => {
    const call = (secret?: string) =>
      cron(new Request('http://localhost/api/meta/cron', { headers: secret ? { 'x-cron-secret': secret } : {} }))
    vi.stubEnv('AUTOMATION_CRON_SECRET', '')
    expect((await call('x')).status).toBe(503)
    vi.stubEnv('AUTOMATION_CRON_SECRET', 'right')
    expect((await call()).status).toBe(401)
    expect((await call('wrong')).status).toBe(401)
    expect((await call('right')).status).toBe(200)
  })
})

describe('Meta lead forms', () => {
  const notice =
    '{"object":"page","entry":[{"id":1,"changes":[{"field":"leadgen","value":{"leadgen_id":90071992547409931,' +
    '"page_id":123456,"form_id":"777777","ad_id":888888,"adgroup_id":999999,"created_time":1}},{"field":"feed","value":{}}]}]}'
  const post = (body: string, secret = 'app-secret') =>
    leadgen(
      new Request('http://localhost/api/meta/leadgen', {
        method: 'POST',
        body,
        headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` },
      }),
    )

  it('reads the IDs without losing digits', () => {
    expect(readNotices(notice)).toEqual([
      {
        leadgen_id: '90071992547409931',
        page_id: '123456',
        ids: { form_id: '777777', ad_id: '888888', adset_id: '999999' },
      },
    ])
    expect(readNotices('{"object":"whatsapp_business_account","entry":[]}')).toEqual([])
  })

  it('stores a signed notice of a known Page only', async () => {
    expect((await post(notice, 'other')).status).toBe(401)
    expect((await post(notice)).status).toBe(200)
    expect(h.upserts).toEqual([])
    h.rows.hospital_meta = [{ hospital_id: 'h1', page_id: '123456' }]
    expect((await post(notice)).status).toBe(200)
    expect(h.upserts).toEqual([[expect.objectContaining({ leadgen_id: '90071992547409931', hospital_id: 'h1' })]])
    expect(h.after).toHaveLength(1)
  })

  it('answers the address check only with the right token', async () => {
    h.rows.hospital_meta = [{ leadgen_verify_token: encrypt('verify-me') }]
    const ask = (token: string) =>
      verifyPage(new Request(`http://localhost/x?hub.mode=subscribe&hub.challenge=42&hub.verify_token=${token}`))
    expect(await (await ask('verify-me')).text()).toBe('42')
    expect((await ask('guess')).status).toBe(403)
  })

  const waiting = { leadgen_id: '90071992547409931', hospital_id: 'h1', ids: { page_id: '123456', form_id: '777777' }, attempts: 0 }

  it('fetches the answers and saves the lead with all IDs', async () => {
    h.rows.meta_form_leads = [waiting]
    h.rows.hospital_meta = [{ page_token: encrypt(TOKEN) }]
    fetchMock
      .mockResolvedValueOnce(answer(400, { error: { message: 'no ad access', code: 100 } }))
      .mockResolvedValueOnce(
        answer(200, {
          ad_id: '888888',
          field_data: [
            { name: 'full_name', values: ['TEST One'] },
            { name: 'phone_number', values: ['+919000000001'] },
            { name: 'email', values: ['x@example.test'] },
            { name: 'what_is_the_problem?', values: ['knee pain'] },
          ],
        }),
      )
    await fetchFormLeads()
    expect(h.rpc).toHaveBeenCalledWith('tracking_intake_lead', {
      p_hospital_id: 'h1',
      p_lead: expect.objectContaining({
        source: 'Meta Ad', meta_lead_id: '90071992547409931', page_id: '123456', form_id: '777777',
        ad_id: '888888', name: 'TEST One', mobile: '+919000000001', problem: 'knee pain',
      }),
    })
    expect(h.updates.at(-1)).toEqual({ status: 'saved', last_error: null })
  })

  it('says why when the permission is missing, and waits when Meta is busy', async () => {
    h.rows.meta_form_leads = [waiting]
    h.rows.hospital_meta = [{ page_token: encrypt(TOKEN) }]
    fetchMock.mockImplementation(async () => answer(403, { error: { message: 'Requires leads_retrieval', code: 200 } }))
    await fetchFormLeads()
    expect(h.updates.at(-1)).toMatchObject({ status: 'failed', last_error: expect.stringContaining('leads_retrieval') })
    fetchMock.mockImplementation(async () => answer(400, { error: { message: 'Later', code: 4 } }))
    await fetchFormLeads()
    expect(h.updates.at(-1)).toMatchObject({ status: 'pending' })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('leaves the email out', () => {
    expect(JSON.stringify(readAnswers({ field_data: [{ name: 'email', values: ['x@example.test'] }] }))).not.toContain('@')
  })
})
