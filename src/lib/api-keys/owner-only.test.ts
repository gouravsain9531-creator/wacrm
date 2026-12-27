import { beforeEach, describe, expect, it, vi } from 'vitest'

// Real routes and real key checks; only the database is replaced.
const h = vi.hoisted(() => ({
  role: 'admin',
  keyMaker: 'admin-user' as string | null,
  scopes: [] as string[],
  inserts: [] as unknown[],
  tablesRead: [] as string[],
}))

const PATIENT = { id: 'c1', phone: '+915550000001', name: 'TEST Patient', created_at: '2026-01-01T00:00:00Z' }

function db() {
  return {
    from(table: string) {
      h.tablesRead.push(table)
      const single = () => {
        if (table === 'api_keys') {
          return {
            id: 'key-1', account_id: 'acct-1', created_by: h.keyMaker, name: 'k',
            scopes: h.scopes, expires_at: null, revoked_at: null,
          }
        }
        if (table === 'accounts') return { owner_user_id: 'owner-user' }
        return null
      }
      const query: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'or', 'order', 'limit', 'update', 'is', 'in']) query[m] = () => query
      query.insert = (row: unknown) => {
        h.inserts.push(row)
        return query
      }
      query.maybeSingle = async () => ({ data: single(), error: null })
      query.single = query.maybeSingle
      query.then = (done: (r: unknown) => unknown) =>
        done({ data: table === 'contacts' ? [PATIENT] : [], error: null })
      return query
    },
  }
}

vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: () => {},
}))
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => db() }))
vi.mock('@/lib/auth/account', async (original) => {
  const real = await original<typeof import('@/lib/auth/account')>()
  const { hasMinRole } = await import('@/lib/auth/roles')
  return {
    ...real,
    requireRole: async (min: never) => {
      if (!hasMinRole(h.role as never, min)) throw new real.ForbiddenError('role')
      return { supabase: db(), userId: `${h.role}-user`, accountId: 'acct-1', role: h.role }
    },
  }
})

import { POST as createKey } from '@/app/api/account/api-keys/route'
import { GET as listContacts, POST as createContact } from '@/app/api/v1/contacts/route'
import { GET as getContact, PATCH as patchContact } from '@/app/api/v1/contacts/[id]/route'
import { GET as listConversations } from '@/app/api/v1/conversations/route'
import { GET as getConversation } from '@/app/api/v1/conversations/[id]/route'
import { GET as listMessages } from '@/app/api/v1/conversations/[id]/messages/route'
import { GET as getFile } from '@/app/api/media/[bucket]/[...path]/route'
import { GET as listWebhooks, POST as createWebhook } from '@/app/api/v1/webhooks/route'
import { GET as me } from '@/app/api/v1/me/route'
import { ACCOUNT_ROLES } from '@/lib/auth/roles'
import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { generateApiKey } from './keys'
import { API_SCOPES } from './scopes'

const KEY = generateApiKey().plaintext
const ID = { params: Promise.resolve({ id: '3b241101-e2bb-4255-8caf-4136c566a962' }) }
const request = (method = 'GET') =>
  new Request('https://crm.example.com/api/v1/x', {
    method,
    headers: { authorization: `Bearer ${KEY}` },
    body: method === 'GET' ? undefined : JSON.stringify({ phone: PATIENT.phone }),
  })

beforeEach(() => {
  __resetRateLimitForTests()
  Object.assign(h, { role: 'admin', keyMaker: 'admin-user', scopes: [...API_SCOPES], inserts: [], tablesRead: [] })
})

describe('creating an API key', () => {
  const create = () =>
    createKey(new Request('https://crm.example.com/api/account/api-keys', {
      method: 'POST',
      body: JSON.stringify({ name: 'k', scopes: ['contacts:read'] }),
    }))

  it('is refused for an admin and every other role', async () => {
    for (const role of ACCOUNT_ROLES.filter((r) => r !== 'owner')) {
      h.role = role
      expect((await create()).status, role).toBe(403)
    }
    expect(h.inserts).toEqual([])
  })

  it('still reaches the database for the owner', async () => {
    h.role = 'owner'
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await create()
    expect(h.inserts).toHaveLength(1)
    expect(h.inserts[0]).toMatchObject({ created_by: 'owner-user' })
  })
})

describe('reading contacts with a key that already exists', () => {
  const doors: [string, () => Promise<Response>][] = [
    ['list contacts', () => listContacts(request())],
    ['one contact', () => getContact(request(), ID)],
    ['create contact', () => createContact(request('POST'))],
    ['update contact', () => patchContact(request('PATCH'), ID)],
    ['list conversations', () => listConversations(request())],
    ['one conversation', () => getConversation(request(), ID)],
    ['messages', () => listMessages(request(), ID)],
    ['a chat file', () => getFile(request(), { params: Promise.resolve({ bucket: 'chat-media', path: ['a', 'b.jpg'] }) })],
    ['list webhooks', () => listWebhooks(request())],
    ['create webhook', () => createWebhook(request('POST'))],
  ]

  it.each(doors)('an admin’s key with every scope is refused: %s', async (_name, open) => {
    const res = await open()
    expect(res.status).toBe(403)
    const body = await res.text()
    expect(body).toContain('created by the account owner')
    expect(body).not.toContain(PATIENT.phone)
    // Refused before any patient data was even looked up.
    expect(new Set(h.tablesRead)).toEqual(new Set(['api_keys', 'accounts']))
  })

  it('a key whose maker is gone is refused', async () => {
    h.keyMaker = null
    expect((await listContacts(request())).status).toBe(403)
  })

  it('the owner’s key works', async () => {
    h.keyMaker = 'owner-user'
    const res = await listContacts(request())
    expect(res.status).toBe(200)
    expect(await res.text()).toContain(PATIENT.phone)
  })

  it('an admin’s key still works where no contact is shown', async () => {
    expect((await me(request())).status).toBe(200)
  })
})
