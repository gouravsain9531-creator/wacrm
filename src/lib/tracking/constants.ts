// The database checks the same lists (migrations 077 and 083). They live here
// only so the screens can offer the right choices.

export const SOURCES = [
  'Instagram', 'Facebook', 'Meta Ad', 'Website', 'GBP', 'Google Ads', 'WhatsApp',
  'Walk-in', 'Referral', 'Call', 'Other',
] as const

/**
 * Names only older leads have. "Google" mixed the profile, ads and search,
 * and "Reception-Digital" was saved without asking the patient. Nobody can
 * tell afterwards which it was, so they stay apart and can be corrected.
 */
const OLD_SOURCES: Record<string, string> = {
  Google: 'Google (old)',
  'Reception-Digital': 'Reception (old)',
}
export const sourceLabel = (source: string) => OLD_SOURCES[source] ?? source

/** The choices for a lead that may still have an old name. */
export const sourceChoices = (current: string): string[] =>
  current in OLD_SOURCES ? [current, ...SOURCES] : [...SOURCES]

/** Adds a row for every source without leads, in the usual order. */
export function withEverySource<T>(rows: T[], name: (row: T) => string, none: (source: string) => T): T[] {
  const known = new Set(rows.map(name))
  return [...rows, ...SOURCES.filter((s) => !known.has(s)).map(none)]
}

export const OUTCOMES = [
  'Connected', 'No Answer', 'Busy', 'Switched Off', 'Wrong Number', 'Call Back Later',
] as const
export type Outcome = (typeof OUTCOMES)[number]

export const CALL_STAGES = ['New', 'Contacted', 'Qualified', 'Appointment Booked'] as const
export const FINAL_STAGES = ['Lost', 'Disqualified'] as const

export const TAGS = [
  'Hot', 'Price concern', 'Family decision', 'Insurance', 'Lives far', 'Call in evening',
] as const

/**
 * The first eight also tell Meta that the lead was no good (function
 * `meta_closing_event`, migration 082). The rest stay in the hospital.
 */
export const LOST_REASONS = [
  'Junk or spam', 'Wrong number', 'Duplicate lead', 'Not interested', 'Already treated elsewhere',
  'Service not available', 'Too far', 'Not reachable',
  'Too expensive', 'Went to another hospital', 'Not a patient enquiry',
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

/** What a caller must know before choosing one of these. */
export const REASON_HINTS: Record<string, string> = {
  'Not interested': "Only when this is the patient's final answer.",
  'Too far': "Only when this is the patient's final answer.",
  'Not reachable':
    'Only after 6 unanswered calls on 4 different days, at different times of day, at least an hour apart.',
}

/** Outcomes reported to Meta, in the order a lead reaches them. */
export const META_EVENTS: Record<string, string> = {
  LeadReceived: 'Lead received',
  Contacted: 'Contacted',
  Qualified: 'Qualified',
  AppointmentBooked: 'Appointment booked',
  Visited: 'Visited',
  TreatmentStarted: 'Treatment started',
  JunkLead: 'Junk',
  WrongNumber: 'Wrong number',
  DuplicateLead: 'Duplicate',
  NotInterested: 'Not interested',
  AlreadyTreatedElsewhere: 'Treated elsewhere',
  ServiceNotAvailable: 'Service not available',
  OutOfServiceArea: 'Too far',
  Unreachable: 'Not reachable',
}

/** Sources a shared link can stand for. */
export const LINK_SOURCES = [
  'Instagram', 'Facebook', 'GBP', 'Google Ads', 'Website', 'Meta Ad', 'Referral', 'WhatsApp', 'Other',
] as const

/** The links every hospital shares. `detectSource` reads the marks back. */
export const SHARED_LINKS = [
  { name: 'Instagram bio', source: 'Instagram', marks: 'utm_source=instagram&utm_medium=social&utm_content=bio' },
  { name: 'Facebook Page', source: 'Facebook', marks: 'utm_source=facebook&utm_medium=social&utm_content=page' },
  { name: 'Google profile: website', source: 'GBP', marks: 'utm_source=gbp&utm_medium=organic&utm_content=website' },
  { name: 'Google profile: appointment', source: 'GBP', marks: 'utm_source=gbp&utm_medium=organic&utm_content=appointment' },
  { name: 'Website', source: 'Website', marks: 'utm_source=website&utm_medium=link' },
] as const
