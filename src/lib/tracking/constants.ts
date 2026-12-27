// The database checks the same lists (migration 077). They live here only
// so the screens can offer the right choices.

export const SOURCES = [
  'Meta Ad', 'WhatsApp', 'Instagram', 'Website', 'Google', 'Call',
  'Walk-in', 'Reception-Digital', 'Referral', 'Other',
] as const

export const OUTCOMES = [
  'Connected', 'No Answer', 'Busy', 'Switched Off', 'Wrong Number', 'Call Back Later',
] as const
export type Outcome = (typeof OUTCOMES)[number]

export const CALL_STAGES = ['New', 'Contacted', 'Qualified', 'Appointment Booked'] as const
export const FINAL_STAGES = ['Lost', 'Disqualified'] as const

export const TAGS = [
  'Hot', 'Price concern', 'Family decision', 'Insurance', 'Lives far', 'Call in evening',
] as const

export const LOST_REASONS = [
  'Wrong number', 'Not interested', 'Too expensive', 'Went to another hospital',
  'Too far', 'Service not available', 'Not a patient enquiry', 'Not reachable',
] as const

export const DEPARTMENTS = [
  'General Medicine', 'General Surgery', 'Orthopaedics', 'Gynaecology', 'Paediatrics',
  'Cardiology', 'Neurology', 'Urology', 'ENT', 'Eye', 'Skin', 'Dental', 'Physiotherapy',
] as const

/** Did somebody actually talk to the patient? */
export function isSpoken(outcome: string): boolean {
  return outcome === 'Connected' || outcome === 'Call Back Later'
}

export function isFinal(stage: string): boolean {
  return (FINAL_STAGES as readonly string[]).includes(stage)
}

export function isCallStage(stage: string): boolean {
  return (CALL_STAGES as readonly string[]).includes(stage)
}

/** Stages a call with this outcome may end in, the usual one first. */
export function stagesFor(outcome: string, current: string): string[] {
  if (outcome === 'Wrong Number') return ['Disqualified', 'Lost']
  if (!isSpoken(outcome)) return [current, ...FINAL_STAGES]
  const from = Math.max(1, (CALL_STAGES as readonly string[]).indexOf(current))
  return [...CALL_STAGES.slice(from), ...FINAL_STAGES]
}
