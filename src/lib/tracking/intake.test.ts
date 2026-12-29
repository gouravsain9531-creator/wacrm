import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  userRpc: vi.fn(),
  hospital: null as Record<string, unknown> | null,
  updates: [] as unknown[],
  role: 'owner',
}))
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: () => {},
}))
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    rpc: h.rpc,
    from: () => {
      const query: Record<string, unknown> = {
        eq: (column: string, value: string) => {
          if (column === 'intake_key_hash' && h.hospital?.intake_key_hash !== value) h.hospital = null
          return query
        },
        select: () => query,
        update: (change: unknown) => (h.updates.push(change), query),
        maybeSingle: async () => ({ data: h.hospital, error: null }),
        then: (resolve: (r: unknown) => unknown) => resolve({ error: null }),
      }
      return query
    },
  }),
}))
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: async () => ({
    supabase: { rpc: h.userRpc }, userId: 'u', accountId: 'a', role: h.role, account: {},
  }),
}))

import { POST as website } from '@/app/api/intake/website/route'
import { POST as saveSetup } from '@/app/api/tracking/save-setup/route'
import { POST as testMeta } from '@/app/api/tracking/test-meta/route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'
import { SHARED_LINKS, SOURCES, sourceChoices, sourceLabel, withEverySource } from './constants'
import { detectSource, hashIntakeKey, newIntakeKey, readIntake } from './intake'

const KEY = newIntakeKey()
const FORM = {
  name: 'TEST One',
  mobile: '9000000001',
  concern: 'My knee hurts',
  department: 'Orthopaedics',
  landing_page: 'https://hospital.test/knee?utm_source=ig&utm_medium=paid&utm_campaign=July&fbclid=AbC',
}
const post = (body: unknown, key = KEY) =>
  website(
    new Request('http://localhost/api/intake/website', {
      method: 'POST',
      headers: { 'x-intake-key': key, 'user-agent': 'Browser/1' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  )

beforeEach(() => {
  vi.stubEnv('ENCRYPTION_KEYS', '')
  vi.stubEnv('ENCRYPTION_KEY', 'a'.repeat(64))
  __resetRateLimitForTests()
  h.hospital = { hospital_id: 'h1', whatsapp_number: '910000000000', intake_key_hash: hashIntakeKey(KEY) }
  h.rpc.mockReset().mockResolvedValue({ data: { lead_code: 'SRK-ABCDE' }, error: null })
  h.userRpc.mockReset().mockResolvedValue({ data: null, error: null })
  h.updates = []
  h.role = 'owner'
})

describe('source from the link', () => {
  it.each([
    ['Google Ads', { gclid: 'x' }],
    ['Google Ads', { utm_source: 'google', gclid: 'x' }],
    ['Google Ads', { utm_source: 'Google', utm_medium: 'cpc' }],
    ['Google Ads', { utm_source: 'google-ads' }],
    ['GBP', { utm_source: 'gbp' }],
    ['GBP', { utm_source: 'google-business' }],
    ['GBP', { utm_source: 'Google Business Profile', utm_medium: 'organic' }],
    ['Website', { utm_source: 'google', utm_medium: 'organic' }],
    ['Meta Ad', { utm_source: 'fb', utm_medium: 'paid' }],
    ['Meta Ad', { utm_source: 'instagram', utm_medium: 'cpc' }],
    ['Instagram', { utm_source: 'ig', utm_medium: 'social' }],
    ['Instagram', { utm_source: 'instagram' }],
    ['Facebook', { utm_source: 'facebook', utm_medium: 'social' }],
    ['Facebook', { utm_source: 'FB' }],
    ['Website', { utm_source: 'newsletter' }],
    ['Website', {}],
  ])('%s from %j', (source, marks) => expect(detectSource(marks)).toBe(source))

  it.each(SHARED_LINKS.map((l) => [l.name, l] as const))('reads the shared link back: %s', (_, link) => {
    const landing_page = `https://hospital.test/enquiry?${link.marks}&fbclid=AbC`
    const read = readIntake({ ...FORM, landing_page }, null)
    expect(read).toMatchObject({ ok: true, lead: { source: link.source, fbclid: 'AbC' } })
  })
})

describe('source lists', () => {
  it('names old sources apart and offers them only where they are', () => {
    expect(sourceLabel('Google')).toBe('Google (old)')
    expect(sourceLabel('GBP')).toBe('GBP')
    expect(sourceChoices('GBP')).toEqual([...SOURCES])
    expect(sourceChoices('Google')).toEqual(['Google', ...SOURCES])
  })
  it('has a row for every source, those with leads first', () => {
    const rows = withEverySource([{ s: 'Google', n: 2 }, { s: 'GBP', n: 1 }], (r) => r.s, (s) => ({ s, n: 0 }))
    expect(rows.slice(0, 4).map((r) => r.s)).toEqual(['Google', 'GBP', 'Instagram', 'Facebook'])
    expect(rows).toHaveLength(SOURCES.length + 1)
  })
})

describe('website form', () => {
  it('saves every mark of the visit and opens WhatsApp with the lead code', async () => {
    const res = await post(FORM)
    expect(await res.json()).toEqual({
      saved: true,
      reference: 'SRK-ABCDE',
      whatsapp_url: 'https://wa.me/910000000000?text=Hello!%20Ref%3A%20SRK-ABCDE',
    })
    expect(h.rpc).toHaveBeenCalledWith('tracking_intake_lead', {
      p_hospital_id: 'h1',
      p_lead: {
        name: 'TEST One', mobile: '9000000001', problem: 'My knee hurts', department: 'Orthopaedics',
        city: '', source: 'Meta Ad', utm_source: 'ig', utm_medium: 'paid', utm_campaign: 'July',
        fbclid: 'AbC', landing_page: 'https://hospital.test/knee', client_user_agent: 'Browser/1',
      },
    })
  })

  it('refuses a wrong key and bad input', async () => {
    expect((await post(FORM, newIntakeKey())).status).toBe(401)
    expect((await post(FORM, 'short')).status).toBe(401)
    h.hospital = { hospital_id: 'h1', intake_key_hash: hashIntakeKey(KEY) }
    for (const bad of [
      'no json', '[]', { ...FORM, mobile: '12345' }, { ...FORM, mobile: '9999999999' }, { ...FORM, name: '' },
      { ...FORM, landing_page: 'javascript:alert(1)' }, { ...FORM, concern: 'x'.repeat(30_000) },
    ]) {
      expect((await post(bad)).status).toBe(400)
    }
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('drops spam without telling', async () => {
    for (const spam of [{ ...FORM, company: 'Bot' }, { ...FORM, concern: 'see https://spam.test' }]) {
      const res = await post(spam)
      expect([res.status, await res.json()]).toEqual([200, { saved: true }])
    }
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('limits one mobile to 5 an hour', async () => {
    for (let i = 0; i < 5; i++) expect((await post(FORM)).status).toBe(200)
    expect((await post(FORM)).status).toBe(429)
    expect((await post({ ...FORM, mobile: '9000000002' })).status).toBe(200)
  })

  it('leaves out a click ID too long to keep whole', () => {
    const read = readIntake({ ...FORM, landing_page: `https://h.test/?fbclid=${'x'.repeat(501)}` }, null)
    expect(read).toMatchObject({ ok: true })
    expect(read).not.toHaveProperty('lead.fbclid')
  })
})

describe('Meta settings', () => {
  const save = (body: unknown) =>
    saveSetup(new Request('http://localhost/x', { method: 'POST', body: JSON.stringify(body) }))

  it('only the owner gets in', async () => {
    for (const role of ['admin', 'caller', 'agent', 'reception', 'viewer']) {
      h.role = role
      expect((await save({ mode: 'off' })).status).toBe(403)
      expect((await save({ create: 'intake_key' })).status).toBe(403)
      expect((await testMeta(new Request('http://localhost/x', { method: 'POST' }))).status).toBe(403)
    }
    expect(h.userRpc).not.toHaveBeenCalled()
  })

  it('encrypts tokens and never sends them back', async () => {
    const token = 'EAAB-secret-token-000000000'
    const res = await save({ dataset_id: '123456789', access_token: token, page_token: '' })
    expect(await res.text()).not.toContain(token)
    const { p_changes } = h.userRpc.mock.calls[0][1]
    expect(Object.keys(p_changes)).toEqual(['dataset_id', 'access_token'])
    expect(p_changes.access_token).not.toContain(token)
    expect(decrypt(p_changes.access_token)).toBe(token)
  })

  it('refuses unknown and malformed settings', async () => {
    for (const bad of [{ tested_at: '2026-01-01' }, { intake_key_hash: 'x' }, { dataset_id: 'abc' }, { mode: 'on' }, { toString: 'x' }, { access_token: 'short' }]) {
      expect((await save(bad)).status).toBe(400)
    }
    expect(h.userRpc).not.toHaveBeenCalled()
  })

  it('shows a new website key once and keeps only its hash', async () => {
    const { secret } = await (await save({ create: 'intake_key' })).json()
    expect(h.userRpc.mock.calls[0][1]).toEqual({ p_changes: { intake_key_hash: hashIntakeKey(secret) } })
  })

  it('a test event uses the test code and a made-up phone; only success counts', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'No', code: 190 } }), { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)
    const run = () => testMeta(new Request('http://localhost/x', { method: 'POST' }))
    expect((await run()).status).toBe(400) // nothing saved yet
    h.hospital = { id: 'm', dataset_id: '123456789', access_token: encrypt('t'.repeat(30)), test_event_code: 'TEST1' }
    expect((await run()).status).toBe(502)
    expect(h.updates).toEqual([])
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ events_received: 1 })))
    expect((await run()).status).toBe(200)
    expect(h.updates).toEqual([{ tested_at: expect.any(String) }])
    const [, init] = fetchMock.mock.calls.at(-1) as unknown as [string, { body: string }]
    expect(JSON.parse(init.body).test_event_code).toBe('TEST1')
    vi.unstubAllGlobals()
  })
})
