export type QueueTab = 'new' | 'followup' | 'no_answer' | 'tomorrow' | 'visited'

export interface QueueRow {
  id: string
  lead_code: string
  patient_name: string | null
  mobile_masked: string | null
  source: string
  department: string | null
  problem: string | null
  stage: string
  tags: string[]
  last_outcome: string | null
  call_count: number
  next_action_at: string | null
  scheduled_at: string | null
  created_at: string
  arrived_at: string | null
  is_test: boolean
  is_late: boolean
}

export interface Queue {
  counts: Record<QueueTab, number | null> & { late_new: number }
  rows: QueueRow[]
}

export interface Lead {
  id: string
  lead_code: string
  patient_name: string | null
  age: number | null
  patient_mobile: string | null
  attendant_mobile: string | null
  source: string
  campaign: string | null
  department: string | null
  problem: string | null
  area: string | null
  city: string | null
  stage: string
  lost_reason: string | null
  tags: string[]
  next_action_at: string | null
  uhid: string | null
  doctor_name: string | null
  arrived_at: string | null
  conversation_id: string | null
  is_test: boolean
  created_at: string
}

export interface TimelineItem {
  id: string
  type: 'note' | 'created' | 'call' | 'arrived' | 'stage'
  at: string
  by: string
  body?: string
  from_stage?: string | null
  to_stage?: string
  outcome?: string | null
  reason?: string | null
}

export interface OpenLead {
  lead: Lead
  assigned_caller_name: string | null
  appointment: { scheduled_at: string } | null
  timeline: TimelineItem[]
}

export interface ReceptionResult {
  id: string
  lead_code: string
  patient_name: string | null
  mobile_masked: string | null
  department: string | null
  stage: string
  arrived_at: string | null
  is_test: boolean
}

export interface ReceptionLead {
  id: string
  lead_code: string
  patient_name: string | null
  age: number | null
  patient_mobile: string | null
  attendant_mobile: string | null
  source: string
  department: string | null
  doctor_name: string | null
  stage: string
  uhid: string | null
  arrived_at: string | null
  is_test: boolean
  scheduled_at: string | null
}

export interface ArrivalResult {
  saved: boolean
  lead_id?: string
  lead_code?: string
  duplicate_uhid?: { lead_code: string; patient_name: string | null; arrived_at: string | null }
  existing_lead?: { id: string; lead_code: string; patient_name: string | null; stage: string }
}

export interface Counts {
  leads: number
  contacted: number
  appointments: number
  visited: number
  lost: number
}

export interface Dashboard {
  hospital: { id: string; name: string; is_test: boolean }
  hospitals: { id: string; name: string; is_current: boolean; today: Counts; total: Counts }[]
  today: Counts
  total: Counts
  sources: (Counts & { source: string })[]
}

export interface AuditRow {
  id: number
  actor_name: string | null
  actor_role: string | null
  action: string
  entity: string
  lead_code: string | null
  details: Record<string, unknown>
  created_at: string
}

export interface Hospital {
  id: string
  name: string
  code: string
  is_test: boolean
  role: string
  is_current: boolean
}
