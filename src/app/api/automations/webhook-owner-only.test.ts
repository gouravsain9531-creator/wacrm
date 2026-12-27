import { beforeEach, describe, expect, it, vi } from 'vitest'

// Real routes and real step storage code; only the database is replaced.
type Row = Record<string, unknown>
const h = vi.hoisted(() => ({
  role: 'agent',
  steps: [] as Record<string, unknown>[],
  writes: [] as { table: string; op: string; rows: unknown }[],
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    from: () => {
      const q = { select: () => q, eq: () => q, single: async () => ({ data: { account_id: 'acct-1' } }) }
      return q
    },
  }),
}))
vi.mock('@/lib/auth/account', async (original) => {
  const real = await original<typeof import('@/lib/auth/account')>()
  const { hasMinRole } = await import('@/lib/auth/roles')
  return {
    ...real,
    requireRole: async (min: never) => {
      if (!hasMinRole(h.role as never, min)) throw new real.ForbiddenError('role')
      return { accountId: 'acct-1', userId: 'user-1', role: h.role }
    },
  }
})
vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const filters: Row = {}
      let op = 'select'
      const write = (name: string) => (rows: unknown) => {
        op = name
        h.writes.push({ table, op, rows })
        return q
      }
      const one = async () => ({
        data: { id: 'auto-1', account_id: 'acct-1', name: 'A', is_active: false, trigger_type: 'new_message_received', trigger_config: {} },
        error: null,
      })
      const q: Row = {
        select: () => q, order: () => q, in: () => q,
        eq: (k: string, v: unknown) => { filters[k] = v; return q },
        insert: write('insert'), update: write('update'), upsert: write('upsert'), delete: () => write('delete')(null),
        single: one, maybeSingle: one,
        then: (done: (r: unknown) => unknown) =>
          done({
            data: op === 'select' ? h.steps.filter((s) => !filters.step_type || s.step_type === filters.step_type) : null,
            error: null,
          }),
      }
      return q
    },
  }),
}))

import { POST as create } from './route'
import { PATCH as edit } from './[id]/route'
import { POST as duplicate } from './[id]/duplicate/route'

const HOOK = '00000000-0000-4000-8000-000000000001'
const TEXT = '00000000-0000-4000-8000-000000000002'
const hook = (url = 'https://owner.example', id?: string) => ({ id, step_type: 'send_webhook', step_config: { url, body_template: '' } })
const text = (id?: string) => ({ id, step_type: 'send_message', step_config: { text: 'hi' } })
const branch = (inner: unknown) => ({ step_type: 'condition', step_config: {}, branches: { yes: [], no: [inner] } })

const params = { params: Promise.resolve({ id: 'auto-1' }) }
const req = (body: unknown) => new Request('https://app.test', { method: 'POST', body: JSON.stringify(body) })
const createWith = (steps: unknown[]) => create(req({ name: 'A', trigger_type: 'new_message_received', steps }))
const editWith = (steps: unknown[]) => edit(req({ name: 'B', steps }), params)

beforeEach(() => {
  h.role = 'agent'
  h.writes = []
  h.steps = [
    { ...hook(undefined, HOOK), parent_step_id: null, branch: null, position: 0 },
    { ...text(TEXT), parent_step_id: null, branch: null, position: 1 },
  ]
})

async function expectRefused(res: Response) {
  expect(res.status).toBe(403)
  expect((await res.json()).error).toContain('Only the owner')
  expect(h.writes).toEqual([])
}

describe.each(['agent', 'admin'])('%s', (role) => {
  beforeEach(() => { h.role = role })

  it.each([
    ['a webhook step', [hook()]],
    ['one inside a condition', [branch(hook())]],
    ['one in the old flat form', [{ ...hook(), branch: null, parent_index: null }]],
  ])('cannot create an automation with %s', async (_name, steps) => {
    await expectRefused(await createWith(steps))
  })

  it.each([
    ['add a second one', [hook(undefined, HOOK), hook()]],
    ['change its address', [hook('https://evil.example', HOOK), text(TEXT)]],
    ['turn a message into one', [hook(undefined, HOOK), { ...hook(), id: TEXT }]],
    ['add one inside a condition', [hook(undefined, HOOK), branch(hook('https://evil.example'))]],
    ['repeat its id with another address', [hook(undefined, HOOK), hook('https://evil.example', HOOK)]],
    ['add headers', [{ ...hook(undefined, HOOK), step_config: { url: 'https://owner.example', body_template: '', headers: { a: 'b' } } }]],
  ])('cannot %s', async (_name, steps) => {
    await expectRefused(await editWith(steps))
  })

  it('cannot duplicate an automation that has one', async () => {
    await expectRefused(await duplicate(req({}), params))
  })

  it('can still edit around an untouched webhook step, move it or remove it', async () => {
    const moved = { ...hook(undefined, HOOK), step_config: { body_template: '', url: 'https://owner.example' } }
    expect((await editWith([text(TEXT), text(), moved])).status).toBe(200)
    expect((await editWith([text(TEXT)])).status).toBe(200)
  })

  it('can still create, edit and duplicate automations without one', async () => {
    expect((await createWith([text(), branch(text())])).status).toBe(201)
    h.steps = [h.steps[1]]
    expect((await editWith([text(TEXT), text()])).status).toBe(200)
    expect((await duplicate(req({}), params)).status).toBe(201)
  })
})

it('the owner can create, change and duplicate webhook steps', async () => {
  h.role = 'owner'
  expect((await createWith([hook()])).status).toBe(201)
  expect((await editWith([hook('https://new.example', HOOK)])).status).toBe(200)
  expect((await duplicate(req({}), params)).status).toBe(201)
})
