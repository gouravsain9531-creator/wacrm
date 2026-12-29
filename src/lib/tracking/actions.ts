import type { TrackingArea } from '@/lib/auth/roles'

type Kind = 'text' | 'uuid' | 'uuid?' | 'int' | 'bool' | 'time' | 'list'

export interface TrackingAction {
  /** Who may call it; the database function checks again. */
  area: TrackingArea
  rpc: string
  /** Accepted body fields. Each is passed on as `p_<name>`. */
  fields: Record<string, Kind>
  /** May leave something to send to Meta. */
  changes?: true
}

export const TRACKING_ACTIONS: Record<string, TrackingAction> = {
  queue: { area: 'calls', rpc: 'tracking_queue', fields: { tab: 'text', source: 'text' } },
  'open-lead': { area: 'calls', rpc: 'tracking_open_lead', fields: { lead_id: 'uuid' } },
  'save-call': {
    area: 'calls',
    rpc: 'tracking_save_call',
    changes: true,
    fields: {
      lead_id: 'uuid', outcome: 'text', stage: 'text', note: 'text', tags: 'list', next_at: 'time',
      department: 'text', area: 'text', city: 'text', reason: 'text',
      patient_name: 'text', age: 'int', problem: 'text',
    },
  },
  'set-stage': {
    area: 'postVisit',
    rpc: 'tracking_set_stage',
    changes: true,
    fields: { lead_id: 'uuid', stage: 'text', reason: 'text' },
  },
  'set-source': {
    area: 'leadSource',
    rpc: 'tracking_set_source',
    fields: { lead_id: 'uuid', source: 'text' },
  },
  'reception-search': { area: 'reception', rpc: 'tracking_reception_search', fields: { query: 'text' } },
  'reception-lead': { area: 'reception', rpc: 'tracking_reception_lead', fields: { lead_id: 'uuid' } },
  arrive: {
    area: 'reception',
    rpc: 'tracking_mark_arrived',
    changes: true,
    fields: {
      lead_id: 'uuid', source: 'text', uhid: 'text', department: 'text', doctor: 'text',
      confirm_duplicate: 'bool',
    },
  },
  'walk-in': {
    area: 'reception',
    rpc: 'tracking_walk_in',
    changes: true,
    fields: {
      name: 'text', mobile: 'text', uhid: 'text', source: 'text', attendant_mobile: 'text', age: 'int',
      department: 'text', doctor: 'text', confirm_duplicate: 'bool',
    },
  },
  dashboard: { area: 'dashboard', rpc: 'tracking_dashboard', fields: {} },
  audit: { area: 'audit', rpc: 'tracking_audit', fields: {} },
  report: { area: 'reports', rpc: 'tracking_report', fields: { days: 'int' } },
  'meta-sync': { area: 'reports', rpc: 'tracking_meta_sync', fields: {} },
  'meta-retry': { area: 'reports', rpc: 'tracking_meta_retry', fields: {}, changes: true },
  setup: { area: 'setup', rpc: 'tracking_setup', fields: {} },
  'add-link': {
    area: 'setup',
    rpc: 'tracking_add_link',
    fields: { label: 'text', source: 'text', campaign: 'text' },
  },
  export: { area: 'export', rpc: 'tracking_export', fields: { hospital_id: 'uuid?', all: 'bool' } },
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** Body to RPC arguments, or the name of the field that is wrong. */
export function readArgs(
  action: TrackingAction,
  body: Record<string, unknown>,
): { args: Record<string, unknown> } | { invalid: string } {
  const args: Record<string, unknown> = {}
  for (const [name, kind] of Object.entries(action.fields)) {
    const raw = body[name]
    if (raw === undefined || raw === null || raw === '') {
      if (kind === 'uuid') return { invalid: name }
      args[`p_${name}`] = null
      continue
    }
    const value = convert(kind, raw)
    if (value === undefined) return { invalid: name }
    args[`p_${name}`] = value
  }
  return { args }
}

function convert(kind: Kind, raw: unknown): unknown {
  switch (kind) {
    case 'text':
      return typeof raw === 'string' && raw.length <= 5000 ? raw : undefined
    case 'uuid':
    case 'uuid?':
      return typeof raw === 'string' && UUID.test(raw) ? raw : undefined
    case 'int': {
      const n = Number(raw)
      return Number.isInteger(n) && n >= 0 && n <= 120 ? n : undefined
    }
    case 'bool':
      return typeof raw === 'boolean' ? raw : undefined
    case 'time': {
      const time = typeof raw === 'string' ? new Date(raw) : null
      return time && !Number.isNaN(time.getTime()) ? time.toISOString() : undefined
    }
    case 'list':
      return Array.isArray(raw) && raw.length <= 10 && raw.every((x) => typeof x === 'string')
        ? raw
        : undefined
  }
}
