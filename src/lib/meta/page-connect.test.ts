import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  account: { userId: 'u1', accountId: 'a1', role: 'owner' },
  saved: null as { page_id: string | null; page_token: string | null } | null,
  taken: null as { account_id: string } | null,
  rpc: vi.fn(),
}))

vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: async () => ({ ...h.account, supabase: { rpc: h.rpc } }),
}))
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: () => {
      let other = false
      const query = {
        select: () => query,
        eq: () => query,
        neq: () => ((other = true), query),
        maybeSingle: async () => ({ data: other ? h.taken : h.saved, error: null }),
      }
      return query
    },
  }),
}))

import { GET as start } from '@/app/api/meta/page-login/route'
import { GET as callback } from '@/app/api/meta/page-login/callback/route'
import { POST as page } from '@/app/api/tracking/facebook-page/route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'
import { LOGIN_COOKIE, openStep, sealStep } from './page-connect'

const SITE = 'https://crm.test'
const PAGE = '1509242788'
const holder = { userId: 'u1', accountId: 'a1' }
type Call = { path: string; method: string; auth: string | null; body: string }
let calls: Call[]
let meta: Record<string, unknown>

const cookieOf = (res: Response) =>
  decodeURIComponent(/fb_page_login=([^;]*)/.exec(res.headers.get('set-cookie') ?? '')?.[1] ?? '')
const get = (path: string, cookie?: string) =>
  new NextRequest(SITE + path, { headers: cookie ? { cookie: `${LOGIN_COOKIE}=${cookie}` } : {} })
const post = async (body: unknown, step: { token?: string } | null = { token: 'USER-TOKEN' }) => {
  const res = await page(
    new NextRequest(`${SITE}/api/tracking/facebook-page`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: step ? { cookie: `${LOGIN_COOKIE}=${sealStep(step, holder)}` } : {},
    }),
  )
  return { status: res.status, body: await res.json(), res }
}
const sent = (method: string, part: string) => calls.filter((c) => c.method === method && c.path.includes(part))

beforeEach(() => {
  __resetRateLimitForTests()
  vi.stubEnv('META_APP_ID', '4242')
  vi.stubEnv('META_APP_SECRET', 'app-secret')
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', SITE)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  Object.assign(h, { account: { ...holder, role: 'owner' }, saved: null, taken: null })
  h.rpc.mockReset().mockResolvedValue({ error: null })
  calls = []
  meta = {
    'me/permissions': { data: [{ permission: 'leads_retrieval', status: 'granted' }] },
    'me/accounts': {
      data: [
        { id: PAGE, name: 'City Hospital', tasks: ['ADVERTISE', 'MANAGE'] },
        { id: '99999', name: 'Only posts', tasks: ['CREATE_CONTENT'] },
      ],
    },
    [`GET ${PAGE}/subscribed_apps`]: { data: [{ id: '1', subscribed_fields: ['leadgen'] }] },
    [`POST ${PAGE}/subscribed_apps`]: { success: true },
    [`DELETE ${PAGE}/subscribed_apps`]: { success: true },
    [PAGE]: { id: PAGE, name: 'City Hospital', access_token: 'PAGE-TOKEN' },
  }
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname.replace(/^\/v[\d.]+\//, '')
    const method = init.method ?? 'GET'
    const body = String(init.body ?? '')
    calls.push({ path: url, method, auth: new Headers(init.headers).get('authorization'), body })
    const answer = meta[`${method} ${path}`] ?? meta[path]
    return Response.json(typeof answer === 'function' ? answer(new URLSearchParams(body)) : answer)
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('starting the login', () => {
  it('sends the owner to Meta with exactly the four permissions', async () => {
    const res = await start(get('/api/meta/page-login'))
    const to = new URL(res.headers.get('location')!)
    expect(to.origin + to.pathname).toMatch(/^https:\/\/www\.facebook\.com\/v[\d.]+\/dialog\/oauth$/)
    expect(to.searchParams.get('redirect_uri')).toBe(`${SITE}/api/meta/page-login/callback`)
    expect(to.searchParams.get('scope')!.split(',').sort()).toEqual([
      'leads_retrieval', 'pages_manage_metadata', 'pages_read_engagement', 'pages_show_list',
    ])
    expect(openStep(cookieOf(res), holder)?.state).toBe(to.searchParams.get('state'))
    expect(res.headers.get('set-cookie')).toMatch(/HttpOnly/i)
    expect(res.headers.get('set-cookie')).toMatch(/Secure/i)
  })

  it('uses the login configuration instead when there is one', async () => {
    vi.stubEnv('META_LOGIN_CONFIG_ID', '777')
    const to = new URL((await start(get('/api/meta/page-login'))).headers.get('location')!)
    expect(to.searchParams.get('config_id')).toBe('777')
    expect(to.searchParams.has('scope')).toBe(false)
  })

  it.each(['admin', 'agent', 'reception', 'viewer'])('refuses %s everywhere', async (role) => {
    h.account.role = role
    expect((await start(get('/api/meta/page-login'))).status).toBe(403)
    expect((await callback(get('/api/meta/page-login/callback?code=c&state=s'))).status).toBe(403)
    for (const what of ['status', 'choices', 'connect', 'disconnect']) {
      expect((await post({ do: what, page_id: PAGE })).status).toBe(403)
    }
    expect(calls).toEqual([])
  })
})

describe('coming back from Meta', () => {
  const back = (query: string, cookie = sealStep({ state: 'STATE' }, holder)) =>
    callback(get(`/api/meta/page-login/callback?${query}`, cookie))
  const where = (res: Response) => res.headers.get('location')

  it('trades the code for a lasting token and keeps it encrypted', async () => {
    meta['oauth/access_token'] = (body: URLSearchParams) =>
      body.get('grant_type')
        ? { access_token: 'LONG-TOKEN', expires_in: 5_184_000 }
        : { access_token: 'SHORT-TOKEN', expires_in: 3600 }
    const res = await back('code=CODE&state=STATE')
    expect(where(res)).toBe('/tracking?facebook=choose')
    expect(openStep(cookieOf(res), holder)?.token).toBe('LONG-TOKEN')
    expect(res.headers.get('set-cookie')).not.toContain('LONG-TOKEN')
    // The app secret and code travel in the body, not in an address that gets logged.
    expect(calls.every((c) => !/secret|CODE/.test(c.path))).toBe(true)
  })

  it('does not settle for a token that ends within the hour', async () => {
    meta['oauth/access_token'] = (body: URLSearchParams) =>
      body.get('grant_type') ? { error: { code: 1 } } : { access_token: 'SHORT-TOKEN', expires_in: 3600 }
    expect(where(await back('code=CODE&state=STATE'))).toBe('/tracking?facebook=failed')
  })

  it('tries each app secret', async () => {
    vi.stubEnv('META_APP_SECRET', 'other-app,app-secret')
    meta['oauth/access_token'] = (body: URLSearchParams) =>
      body.get('client_secret') === 'app-secret' ? { access_token: 'LONG-TOKEN' } : { error: { code: 1 } }
    expect(where(await back('code=CODE&state=STATE'))).toBe('/tracking?facebook=choose')
  })

  it.each([
    ['another state', 'code=CODE&state=OTHER', undefined],
    ['no state', 'code=CODE', undefined],
    ['no cookie', 'code=CODE&state=STATE', ''],
    ['the cookie of another user', 'code=CODE&state=STATE', sealStep({ state: 'STATE' }, { ...holder, userId: 'u2' })],
    ['a switch to another hospital', 'code=CODE&state=STATE', sealStep({ state: 'STATE' }, { ...holder, accountId: 'a2' })],
    ['a cookie from the next step', 'code=CODE&state=STATE', sealStep({ token: 'T' }, holder)],
  ])('refuses %s', async (_, query, cookie) => {
    expect(where(await back(query, cookie))).toBe('/tracking?facebook=expired')
    expect(calls).toEqual([])
  })

  it('runs out after 15 minutes', async () => {
    const cookie = sealStep({ state: 'STATE' }, holder)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000)
    expect(where(await back('code=CODE&state=STATE', cookie))).toBe('/tracking?facebook=expired')
  })

  it('says so when the owner cancels', async () => {
    const res = await back('error=access_denied&error_reason=user_denied&state=STATE')
    expect(where(res)).toBe('/tracking?facebook=cancelled')
    expect(cookieOf(res)).toBe('')
  })
})

describe('choosing the Page', () => {
  it('lists every Page without a token, and marks those without ad access', async () => {
    const first = meta['me/accounts'] as { data: unknown[] }
    meta['me/accounts'] = () =>
      sent('GET', 'after=NEXT').length
        ? { data: [{ id: '88888', name: 'Second' }] }
        : { ...first, paging: { next: 'https://x', cursors: { after: 'NEXT' } } }
    const { body } = await post({ do: 'choices' })
    expect(body.pages).toEqual([
      { id: PAGE, name: 'City Hospital', usable: true },
      { id: '99999', name: 'Only posts', usable: false },
      { id: '88888', name: 'Second', usable: true },
    ])
  })

  it('switches on new leads and saves the Page token encrypted', async () => {
    const { status, body, res } = await post({ do: 'connect', page_id: PAGE })
    expect([status, body]).toEqual([200, { saved: true, name: 'City Hospital' }])
    expect(sent('POST', 'subscribed_apps')).toMatchObject([
      { auth: 'Bearer PAGE-TOKEN', body: 'subscribed_fields=leadgen' },
    ])
    const [name, { p_changes }] = h.rpc.mock.calls[0]
    expect(name).toBe('tracking_save_setup')
    expect(p_changes.page_id).toBe(PAGE)
    expect(p_changes.page_token).not.toContain('PAGE-TOKEN')
    expect(decrypt(p_changes.page_token)).toBe('PAGE-TOKEN')
    expect(cookieOf(res)).toBe('')
  })

  it('keeps what else the app gets from the Page', async () => {
    meta[`GET ${PAGE}/subscribed_apps`] = { data: [{ id: '4242', subscribed_fields: ['messages'] }] }
    await post({ do: 'connect', page_id: PAGE })
    expect(sent('POST', 'subscribed_apps')[0].body).toBe('subscribed_fields=messages%2Cleadgen')
  })

  it.each([
    ['a permission was refused', { 'me/permissions': { data: [{ permission: 'leads_retrieval', status: 'declined' }] } }, 'leads_retrieval'],
    ['Meta does not switch on the leads', { [`POST ${PAGE}/subscribed_apps`]: { success: false } }, 'did not switch on'],
    ['the person has no access', { [PAGE]: { name: 'City Hospital' } }, 'enough access'],
    ['Meta says no', { [PAGE]: { error: { message: 'Bad USER-TOKEN', code: 190 } } }, 'Bad ***'],
  ])('saves nothing when %s', async (_, change, says) => {
    Object.assign(meta, change)
    const { status, body } = await post({ do: 'connect', page_id: PAGE })
    expect(status).toBe(502)
    expect(body.error).toContain(says)
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it("leaves another hospital's Page alone", async () => {
    h.taken = { account_id: 'a2' }
    expect((await post({ do: 'connect', page_id: PAGE })).status).toBe(409)
    expect(calls).toEqual([])
  })

  it('needs a login first', async () => {
    expect((await post({ do: 'choices' }, null)).status).toBe(400)
    expect((await post({ do: 'connect', page_id: PAGE }, null)).status).toBe(400)
    expect((await post({ do: 'connect', page_id: '../me' })).status).toBe(400)
    expect(calls).toEqual([])
  })
})

describe('the connected Page', () => {
  beforeEach(() => {
    h.saved = { page_id: PAGE, page_token: encrypt('PAGE-TOKEN') }
    meta[`GET ${PAGE}/subscribed_apps`] = { data: [{ id: '4242', subscribed_fields: ['leadgen'] }] }
  })

  it('shows its name and whether leads come in, never the token', async () => {
    const { body } = await post({ do: 'status' }, null)
    expect(body).toEqual({ can_connect: true, page_id: PAGE, name: 'City Hospital', leads_on: true })
    meta[`GET ${PAGE}/subscribed_apps`] = { data: [] }
    expect((await post({ do: 'status' }, null)).body.leads_on).toBe(false)
  })

  it('shows what Meta says when the token stopped working', async () => {
    meta[PAGE] = { error: { message: 'Session has expired', code: 190 } }
    expect((await post({ do: 'status' }, null)).body.problem).toBe('Meta: Session has expired (code 190)')
  })

  it('disconnects at Meta and forgets the token', async () => {
    expect((await post({ do: 'disconnect' }, null)).body).toEqual({ saved: true, told_meta: true })
    expect(sent('DELETE', 'subscribed_apps')).toHaveLength(1)
    expect(h.rpc).toHaveBeenCalledWith('tracking_save_setup', { p_changes: { page_id: null, page_token: null } })
  })

  it('forgets the token even when Meta refuses, and says so', async () => {
    meta[`GET ${PAGE}/subscribed_apps`] = { error: { message: 'expired', code: 190 } }
    expect((await post({ do: 'disconnect' }, null)).body).toEqual({ saved: true, told_meta: false })
    expect(h.rpc).toHaveBeenCalled()
  })

  it('stops the old Page only after the new one is saved', async () => {
    const NEW = '7777777'
    Object.assign(meta, {
      [NEW]: { name: 'New Page', access_token: 'NEW-TOKEN' },
      [`GET ${NEW}/subscribed_apps`]: { data: [] },
      [`POST ${NEW}/subscribed_apps`]: { success: true },
    })
    h.rpc.mockImplementation(async () => {
      expect(sent('DELETE', PAGE)).toHaveLength(0)
      return { error: null }
    })
    expect((await post({ do: 'connect', page_id: NEW })).status).toBe(200)
    expect(sent('DELETE', PAGE)).toMatchObject([{ auth: 'Bearer PAGE-TOKEN' }])
  })
})
