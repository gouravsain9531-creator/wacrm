import { decrypt, encrypt } from '@/lib/whatsapp/encryption'
import { metaApiBase, metaApiVersion } from '@/lib/whatsapp/meta-version'
import { parseAppSecrets } from '@/lib/whatsapp/webhook-signature'
import { errorMessage, type GraphError } from './events'

// "Connect Facebook Page": the owner signs in at Meta, picks a Page, and the
// Page's own token is saved for its hospital. The person's token only lives
// in an encrypted cookie until the Page is picked.

const SCOPES = 'leads_retrieval,pages_manage_metadata,pages_show_list,pages_read_engagement'

/** Why a call failed, in words the owner can read. */
export class PageError extends Error {}

export const canConnect = () =>
  Boolean(process.env.META_APP_ID?.trim() && parseAppSecrets(process.env.META_APP_SECRET).length)

// --- The cookie between the steps ---

export const LOGIN_COOKIE = 'fb_page_login'
const MINUTES = 15

interface Step {
  /** Set until Meta sends the owner back. */
  state?: string
  /** Set from then on. */
  token?: string
}
/** Tied to one person and one hospital, so a switch in between starts over. */
interface Holder {
  userId: string
  accountId: string
}

export function sealStep(step: Step, holder: Holder) {
  const { userId, accountId } = holder
  return encrypt(JSON.stringify({ ...step, userId, accountId, until: Date.now() + MINUTES * 60_000 }))
}

export function openStep(cookie: string | undefined, holder: Holder): Step | null {
  if (!cookie) return null
  try {
    const step = JSON.parse(decrypt(cookie))
    const mine = step.userId === holder.userId && step.accountId === holder.accountId
    return mine && step.until > Date.now() ? step : null
  } catch {
    return null
  }
}

export const cookieOptions = (origin: string) => ({
  httpOnly: true,
  // Lax: the cookie has to come along when Meta sends the owner back.
  sameSite: 'lax' as const,
  secure: origin.startsWith('https:'),
  path: '/api',
  maxAge: MINUTES * 60,
})

// --- Signing in at Meta ---

/** This site's address as Meta knows it. A made-up Host only leads to an address Meta refuses. */
export function siteOrigin(request: Request): string {
  const set = process.env.NEXT_PUBLIC_SITE_URL?.trim()
  if (set) return new URL(set).origin
  const first = (name: string) => request.headers.get(name)?.split(',')[0].trim()
  const url = new URL(request.url)
  const proxy = first('x-forwarded-host')
  return proxy
    ? `${first('x-forwarded-proto') || 'https'}://${proxy}`
    : `${url.protocol}//${first('host') || url.host}`
}

const callbackUrl = (origin: string) => `${origin}/api/meta/page-login/callback`

export function loginUrl(origin: string, state: string): string {
  const config = process.env.META_LOGIN_CONFIG_ID?.trim()
  const query = new URLSearchParams({
    client_id: process.env.META_APP_ID!.trim(),
    redirect_uri: callbackUrl(origin),
    state,
    response_type: 'code',
    // Facebook Login for Business keeps the permissions in its configuration.
    ...(config
      ? { config_id: config, override_default_response_type: 'true' }
      : { scope: SCOPES, auth_type: 'rerequest' }),
  })
  return `https://www.facebook.com/${metaApiVersion()}/dialog/oauth?${query}`
}

type Answer<T> = T & { error?: GraphError }

async function graph<T>(path: string, token: string | null, init: RequestInit = {}): Promise<Answer<T>> {
  let answer: Answer<T> | null
  try {
    const res = await fetch(`${metaApiBase()}/${path}`, {
      ...init,
      headers: { ...init.headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(20_000),
    })
    answer = await res.json().catch(() => null)
  } catch {
    throw new PageError('Meta did not answer. Try again.')
  }
  if (!answer || typeof answer !== 'object') throw new PageError('Meta did not answer properly. Try again.')
  return answer
}

/** The answer, or the reason Meta gave. */
async function ask<T>(path: string, token: string, init?: RequestInit): Promise<T> {
  const answer = await graph<T>(path, token, init)
  if (answer.error) throw new PageError(errorMessage(answer.error, token))
  return answer
}

interface TokenAnswer {
  access_token?: string
  expires_in?: number
}
const lasts = (t: TokenAnswer) => !t.expires_in || t.expires_in > 86_400

/** Meta's one-time code to a token that lasts, so the Page's token does too. */
export async function tokenForCode(code: string, origin: string): Promise<string> {
  const client_id = process.env.META_APP_ID!.trim()
  const trade = (body: Record<string, string>) =>
    graph<TokenAnswer>('oauth/access_token', null, { method: 'POST', body: new URLSearchParams(body) })

  // META_APP_SECRET can list the secrets of several apps.
  for (const client_secret of parseAppSecrets(process.env.META_APP_SECRET)) {
    const first = await trade({ client_id, client_secret, code, redirect_uri: callbackUrl(origin) })
    if (!first.access_token) {
      console.error('[page-login] code refused:', first.error?.code ?? 'no reason')
      continue
    }
    if (lasts(first)) return first.access_token
    const longer = await trade({
      client_id,
      client_secret,
      grant_type: 'fb_exchange_token',
      fb_exchange_token: first.access_token,
    })
    if (longer.access_token && lasts(longer)) return longer.access_token
    console.error('[page-login] no lasting token:', longer.error?.code ?? 'no reason')
    break
  }
  throw new PageError('Meta did not accept the login')
}

// --- Pages ---

export interface PageChoice {
  id: string
  name: string
  /** Lead forms need ad access to the Page. */
  usable: boolean
}

export async function listPages(token: string): Promise<PageChoice[]> {
  const pages: PageChoice[] = []
  let after = ''
  for (let i = 0; i < 10; i++) {
    const answer = await ask<{
      data?: { id: string; name?: string; tasks?: string[] }[]
      paging?: { next?: string; cursors?: { after?: string } }
    }>(`me/accounts?fields=id,name,tasks&limit=100${after && `&after=${encodeURIComponent(after)}`}`, token)
    for (const page of answer.data ?? []) {
      pages.push({
        id: page.id,
        name: page.name || page.id,
        usable: !page.tasks || page.tasks.includes('ADVERTISE'),
      })
    }
    after = answer.paging?.cursors?.after ?? ''
    if (!answer.paging?.next || !after) break
  }
  return pages
}

/** What this app is told about the Page. Null: it is not connected at all. */
async function subscribedFields(pageId: string, token: string): Promise<string[] | null> {
  const { data } = await ask<{ data?: { id: string; subscribed_fields?: string[] }[] }>(
    `${pageId}/subscribed_apps`,
    token,
  )
  const appId = process.env.META_APP_ID?.trim()
  const app = (data ?? []).find((a) => !appId || a.id === appId)
  return app ? (app.subscribed_fields ?? []) : null
}

async function subscribe(pageId: string, token: string, fields: string[]) {
  // Meta replaces the whole list, so what else was on has to be sent again.
  const answer = await ask<{ success?: boolean | string }>(`${pageId}/subscribed_apps`, token, {
    method: 'POST',
    body: new URLSearchParams({ subscribed_fields: fields.join(',') }),
  })
  if (String(answer.success) !== 'true') throw new PageError('Meta did not switch on new leads. Try again.')
}

/** Switch on new leads for a Page. Returns the Page's own token, to be saved. */
export async function openPage(pageId: string, userToken: string): Promise<{ name: string; token: string }> {
  // Only for a clearer message: without the permission a later call fails anyway.
  const { data: rights } = await graph<{ data?: { permission: string; status: string }[] }>(
    'me/permissions',
    userToken,
  )
  const refused = (rights ?? []).filter((r) => r.status !== 'granted' && SCOPES.includes(r.permission))
  if (refused.length) {
    throw new PageError(`Facebook did not give: ${refused.map((r) => r.permission).join(', ')}. Connect again and allow everything.`)
  }
  const page = await ask<{ name?: string; access_token?: string }>(
    `${pageId}?fields=name,access_token`,
    userToken,
  )
  if (!page.access_token) throw new PageError('You do not have enough access to this Page')
  const fields = (await subscribedFields(pageId, page.access_token)) ?? []
  if (!fields.includes('leadgen')) await subscribe(pageId, page.access_token, [...fields, 'leadgen'])
  return { name: page.name || pageId, token: page.access_token }
}

/** Stop new leads from a Page and leave this app's other uses of it alone. */
export async function closePage(pageId: string, token: string): Promise<void> {
  const fields = await subscribedFields(pageId, token)
  if (!fields) return
  const others = fields.filter((f) => f !== 'leadgen')
  if (others.length) await subscribe(pageId, token, others)
  else await ask(`${pageId}/subscribed_apps`, token, { method: 'DELETE' })
}

/** What Meta says about the saved Page right now. */
export async function pageStatus(pageId: string, token: string): Promise<{ name: string; leads_on: boolean }> {
  const [page, fields] = await Promise.all([
    ask<{ name?: string }>(`${pageId}?fields=name`, token),
    subscribedFields(pageId, token),
  ])
  return { name: page.name || pageId, leads_on: fields?.includes('leadgen') ?? false }
}
