import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const h = vi.hoisted(() => ({
  role: 'owner',
  rpc: vi.fn(),
}))

vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: () => {},
}))
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: async () => ({
    supabase: { rpc: h.rpc },
    userId: 'user-1',
    accountId: 'acct-1',
    role: h.role,
    account: { id: 'acct-1', name: 'Test' },
  }),
}))

import { POST } from '@/app/api/tracking/[action]/route'
import { ACCOUNT_ROLES, canDownloadMedia, canExportData, canOpenPath, canUseTracking, homePath, type AccountRole } from '@/lib/auth/roles'
import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { stagesFor } from './constants'
import { csvCell, toCsv } from './csv'
import { ensureInboundLead } from './inbound'

const LEAD = '3b241101-e2bb-4255-8caf-4136c566a962'

function call(action: string, body: unknown = {}) {
  return POST(
    new Request(`http://localhost/api/tracking/${action}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ action }) },
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.role = 'owner'
  h.rpc.mockReset().mockResolvedValue({ data: [], error: null })
})

describe('tracking API: who may do what', () => {
  const allowed: Record<string, string[]> = {
    queue: ['owner', 'admin', 'agent', 'caller'],
    'open-lead': ['owner', 'admin', 'agent', 'caller'],
    'save-call': ['owner', 'admin', 'agent', 'caller'],
    'set-stage': ['owner', 'admin'],
    'reception-search': ['owner', 'admin', 'reception'],
    'reception-lead': ['owner', 'admin', 'reception'],
    arrive: ['owner', 'admin', 'reception'],
    'walk-in': ['owner', 'admin', 'reception'],
    'set-source': ['owner', 'admin', 'agent', 'caller', 'reception'],
    dashboard: ['owner', 'admin', 'viewer'],
    audit: ['owner', 'admin'],
    report: ['owner', 'admin'],
    'meta-sync': ['owner', 'admin'],
    'meta-retry': ['owner', 'admin'],
    setup: ['owner'],
    'add-link': ['owner'],
    export: ['owner'],
  }
  for (const [action, roles] of Object.entries(allowed)) {
    it(action, async () => {
      for (const role of ACCOUNT_ROLES) {
        h.role = role
        h.rpc.mockClear()
        const res = await call(action, { lead_id: LEAD })
        const ok = roles.includes(role)
        expect(res.status, role).toBe(ok ? 200 : 403)
        expect(h.rpc, role).toHaveBeenCalledTimes(ok ? 1 : 0)
      }
    })
  }
})

describe('tracking API: input and errors', () => {
  it('passes on only the fields it knows', async () => {
    await call('arrive', { lead_id: LEAD, source: 'Call', uhid: 'U1', p_hospital_id: 'x', hospital_id: 'x' })
    expect(h.rpc).toHaveBeenCalledWith('tracking_mark_arrived', {
      p_lead_id: LEAD,
      p_source: 'Call',
      p_uhid: 'U1',
      p_department: null,
      p_doctor: null,
      p_confirm_duplicate: null,
    })
  })

  it('refuses bad values before the database sees them', async () => {
    expect((await call('open-lead', { lead_id: 'nope' })).status).toBe(400)
    expect((await call('open-lead', {})).status).toBe(400)
    expect((await call('save-call', { lead_id: LEAD, age: 999 })).status).toBe(400)
    expect((await call('save-call', { lead_id: LEAD, next_at: 'soon' })).status).toBe(400)
    expect((await call('toString', {})).status).toBe(404)
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('shows our own messages and hides everything else', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'UHID is required' } })
    let res = await call('arrive', { lead_id: LEAD })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'UHID is required' })

    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'secret detail' } })
    res = await call('arrive', { lead_id: LEAD })
    expect(res.status).toBe(500)
    expect(JSON.stringify(await res.json())).not.toContain('secret')
  })

  it('passes on which hospital to export, and nothing malformed', async () => {
    await call('export', { hospital_id: LEAD })
    expect(h.rpc).toHaveBeenLastCalledWith('tracking_export', { p_hospital_id: LEAD, p_all: null })
    await call('export', { all: true })
    expect(h.rpc).toHaveBeenLastCalledWith('tracking_export', { p_hospital_id: null, p_all: true })
    h.rpc.mockClear()
    expect((await call('export', { hospital_id: 'nope' })).status).toBe(400)
    expect((await call('export', { all: 'yes' })).status).toBe(400)
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('refuses staff every kind of export before the database is asked', async () => {
    for (const role of ACCOUNT_ROLES.filter((r) => r !== 'owner')) {
      h.role = role
      for (const what of [{}, { hospital_id: LEAD }, { all: true }]) {
        expect((await call('export', what)).status, role).toBe(403)
      }
      expect(canExportData(role), role).toBe(false)
      expect(canDownloadMedia(role), role).toBe(false)
    }
    expect(h.rpc).not.toHaveBeenCalled()
    expect(canExportData('owner') && canDownloadMedia('owner')).toBe(true)
  })

  it('exports a CSV file', async () => {
    h.rpc.mockResolvedValue({ data: [{ lead_code: 'SRK-7K4P9', patient_name: 'A, B' }], error: null })
    const res = await call('export')
    expect(res.headers.get('content-type')).toContain('text/csv')
    expect(await res.text()).toContain('SRK-7K4P9,"A, B"')
  })
})

describe('CSV', () => {
  it('neutralises formulas but keeps phone numbers', () => {
    expect(csvCell('=1+1')).toBe("'=1+1")
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)")
    expect(csvCell('+919876543210')).toBe('+919876543210')
    expect(csvCell('+1-1')).toBe("'+1-1")
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    expect(csvCell(null)).toBe('')
    expect(toCsv(['a'], [{ a: 1 }])).toBe('\uFEFFa\r\n1\r\n')
  })
})

describe('stages offered after a call', () => {
  it('never offers Visited, and never goes back', () => {
    for (const outcome of ['Connected', 'No Answer', 'Wrong Number', 'Call Back Later']) {
      for (const stage of ['New', 'Contacted', 'Qualified', 'Appointment Booked']) {
        expect(stagesFor(outcome, stage)).not.toContain('Visited')
      }
    }
    expect(stagesFor('Connected', 'New')[0]).toBe('Contacted')
    expect(stagesFor('Connected', 'Qualified')).toEqual([
      'Qualified', 'Appointment Booked', 'Lost', 'Disqualified',
    ])
    expect(stagesFor('Busy', 'Contacted')).toEqual(['Contacted', 'Lost', 'Disqualified'])
    expect(stagesFor('Wrong Number', 'New')).toEqual(['Disqualified', 'Lost'])
  })
})

describe('pages per role', () => {
  it('sends each role to a page it can open', () => {
    for (const role of ACCOUNT_ROLES) expect(canOpenPath(role, homePath(role)), role).toBe(true)
  })
  it('keeps reception out of the CRM and callers out of the rest', () => {
    const pages = [
      '/tracking', '/calls', '/reception', '/dashboard', '/inbox', '/notifications', '/contacts',
      '/pipelines', '/broadcasts', '/automations', '/flows', '/agents', '/settings',
    ]
    const open = (role: AccountRole) =>
      pages.filter((path) => canOpenPath(role, path) || canOpenPath(role, `${path}/x`))
    expect(open('caller')).toEqual(['/calls', '/inbox', '/notifications'])
    expect(open('reception')).toEqual(['/reception', '/notifications'])
    expect(open('owner')).toEqual(pages)
    expect(canUseTracking('caller', 'export')).toBe(false)
    expect(canUseTracking('reception', 'export')).toBe(false)
  })
})

describe('inbound WhatsApp lead', () => {
  const input = { accountId: 'a', contactId: 'c', conversationId: 'v' }

  it('passes the ad click on', async () => {
    const rpc = vi.fn().mockResolvedValue({ error: null })
    await ensureInboundLead({ rpc } as unknown as SupabaseClient, {
      ...input,
      referral: { source_type: 'ad', source_id: '123', ctwa_clid: 'clid', junk: 1 },
      text: 'Hello! Ref: ABCDEF',
    })
    expect(rpc).toHaveBeenCalledWith('tracking_inbound_lead', {
      p_account_id: 'a',
      p_contact_id: 'c',
      p_conversation_id: 'v',
      p_referral: { source_type: 'ad', source_id: '123', ctwa_clid: 'clid' },
      p_text: 'Hello! Ref: ABCDEF',
    })
  })

  it('never breaks the inbox', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const failing = { rpc: vi.fn().mockResolvedValue({ error: { code: 'PGRST202', message: 'x' } }) }
    const throwing = { rpc: vi.fn().mockRejectedValue(new Error('down')) }
    await expect(ensureInboundLead(failing as unknown as SupabaseClient, input)).resolves.toBeUndefined()
    await expect(ensureInboundLead(throwing as unknown as SupabaseClient, input)).resolves.toBeUndefined()
  })
})
