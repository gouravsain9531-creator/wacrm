// Two TEST hospitals, dummy staff and ten dummy patients.
//
//   npm run seed:tracking-test -- owner@example.com          shows the plan
//   npm run seed:tracking-test -- owner@example.com --yes    does it
//
// Works on the database in .env.local, with the service role key. Safe to
// run again: whatever exists already is kept. Staff passwords are written
// to .env.tracking-test.local, which git ignores.
import { randomBytes, randomInt } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'

const LOGIN_FILE = '.env.tracking-test.local'
const HOSPITALS = [
  { code: 'SRK', name: 'SRK Hospital (Test)' },
  { code: 'AMR', name: 'Amritam Hospital (Test)' },
] as const
const STAFF = ['caller', 'reception', 'viewer'] as const

type Code = (typeof HOSPITALS)[number]['code']
type Row = Record<string, unknown>

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} must be set`)
  return value
}

const url = requiredEnv('NEXT_PUBLIC_SUPABASE_URL')
const db = createClient(url, requiredEnv('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false, autoRefreshToken: false },
})

/** The data of a Supabase reply, or an error that names the step. */
async function must<T>(what: string, query: PromiseLike<{ data: T; error: { message: string } | null }>) {
  const { data, error } = await query
  if (error) throw new Error(`${what}: ${error.message}`)
  return data
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const IST = 5.5 * HOUR
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
/** Tomorrow at this hour, Indian time. */
const tomorrow = (hour: number) => {
  const today = Math.floor((Date.now() + IST) / DAY) * DAY - IST
  return new Date(today + DAY + hour * HOUR).toISOString()
}

interface Patient {
  hospital: Code
  name: string
  source: string
  /** Hours since the lead was created. */
  age: number
  fields?: Row
  appointment?: Row
  history?: { at: string; stage: string; outcome?: string; note?: string; reason?: string; kind?: string }[]
}

const PATIENTS: Patient[] = [
  { hospital: 'SRK', name: 'TEST Ramesh Kumar', source: 'WhatsApp', age: 0.75, fields: { problem: 'Knee pain for 2 months' } },
  {
    hospital: 'SRK', name: 'TEST Sunita Devi', source: 'Meta Ad', age: 0.02,
    fields: { problem: 'Asked about delivery package', campaign: 'TEST Maternity', ad_id: 'TEST-AD-1' },
  },
  {
    hospital: 'SRK', name: 'TEST Imran Ali', source: 'Instagram', age: 30,
    fields: {
      department: 'ENT', problem: 'Ear pain', area: 'Civil Lines', city: 'Test City', stage: 'Contacted',
      tags: ['Family decision'], next_action_at: ago(HOUR),
    },
    history: [{ at: ago(26 * HOUR), stage: 'Contacted', outcome: 'Connected', note: 'Will ask his wife and decide. Call again tomorrow.' }],
  },
  {
    hospital: 'SRK', name: 'TEST Geeta Sharma', source: 'Website', age: 8,
    fields: { problem: 'Skin allergy', stage: 'New', next_action_at: ago(HOUR) },
    history: [{ at: ago(5 * HOUR), stage: 'New', outcome: 'No Answer' }],
  },
  {
    hospital: 'SRK', name: 'TEST Mohan Lal', source: 'Google', age: 50,
    fields: {
      department: 'Orthopaedics', problem: 'Back pain', area: 'Station Road', city: 'Test City',
      stage: 'Appointment Booked', tags: ['Hot'], next_action_at: tomorrow(11),
    },
    appointment: { scheduled_at: tomorrow(11), department: 'Orthopaedics' },
    history: [{ at: ago(20 * HOUR), stage: 'Appointment Booked', outcome: 'Connected', note: 'Coming tomorrow at 11 with old X-ray.' }],
  },
  {
    hospital: 'SRK', name: 'TEST Kavita Singh', source: 'Call', age: 72,
    fields: {
      department: 'Gynaecology', area: 'Model Town', city: 'Test City', stage: 'Visited',
      uhid: 'TEST-1001', doctor_name: 'TEST Doctor', arrived_at: ago(2 * HOUR),
    },
    history: [
      { at: ago(70 * HOUR), stage: 'Qualified', outcome: 'Connected', note: 'Has old reports. Wants a lady doctor.' },
      { at: ago(2 * HOUR), stage: 'Visited', kind: 'arrived' },
    ],
  },
  {
    hospital: 'SRK', name: 'TEST Prakash Verma', source: 'Referral', age: 60,
    fields: { department: 'Eye', stage: 'Lost', lost_reason: 'Too far' },
    history: [{ at: ago(55 * HOUR), stage: 'Lost', outcome: 'Connected', note: 'Found a hospital near his home.', reason: 'Too far' }],
  },
  { hospital: 'AMR', name: 'TEST Anil Yadav', source: 'WhatsApp', age: 1, fields: { problem: 'Fever and weakness' } },
  {
    hospital: 'AMR', name: 'TEST Rekha Gupta', source: 'Meta Ad', age: 40,
    fields: {
      department: 'Physiotherapy', problem: 'Frozen shoulder', area: 'Main Market', city: 'Test City',
      stage: 'Appointment Booked', next_action_at: tomorrow(16),
    },
    appointment: { scheduled_at: tomorrow(16), department: 'Physiotherapy' },
    history: [{ at: ago(30 * HOUR), stage: 'Appointment Booked', outcome: 'Connected', note: 'Prefers the evening.' }],
  },
  {
    hospital: 'AMR', name: 'TEST Suresh Patel', source: 'Walk-in', age: 200,
    fields: {
      department: 'General Medicine', stage: 'Completed', uhid: 'TEST-2001', arrived_at: ago(200 * HOUR),
    },
    history: [
      { at: ago(150 * HOUR), stage: 'Treatment Started', kind: 'stage' },
      { at: ago(48 * HOUR), stage: 'Completed', kind: 'stage' },
    ],
  },
]

/** Same alphabet as the database uses: no 0, O, 1 or I. */
function leadCode(prefix: string): string {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
  return `${prefix}-${Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join('')}`
}

async function findHospital(code: Code) {
  return must(`look up ${code}`, db.from('hospitals').select('id, account_id, name, is_test').eq('code', code).maybeSingle())
}

async function ensureHospital(hospital: (typeof HOSPITALS)[number], ownerId: string, ownerAccount: string) {
  const found = await findHospital(hospital.code)
  if (found) {
    if (!found.is_test) throw new Error(`Hospital ${hospital.code} exists and is not a TEST hospital. Stopped.`)
    return found
  }
  // SRK takes the account you use today, so the connected WhatsApp test
  // number feeds it. Amritam gets a new, empty account of the same owner.
  let accountId = ownerAccount
  if (hospital.code !== 'SRK') {
    const account = await must(
      'create account',
      db.from('accounts').insert({ name: hospital.name, owner_user_id: ownerId }).select('id').single(),
    )
    accountId = account!.id
  }
  return (await must(
    `create ${hospital.name}`,
    db.from('hospitals').insert({ account_id: accountId, name: hospital.name, code: hospital.code, is_test: true })
      .select('id, account_id, name, is_test').single(),
  ))!
}

async function ensureStaff(code: Code, role: (typeof STAFF)[number], hospital: { id: string; account_id: string }) {
  // .example is a reserved name: no mail can ever reach a real person.
  const email = `${code.toLowerCase()}.${role}@tracking-test.example`
  const existing = await must('look up staff', db.from('profiles').select('user_id').eq('email', email).maybeSingle())
  if (existing) return null

  // New logins are refused by the database unless invited or listed here.
  await must('allow email', db.from('signup_allowed_emails')
    .upsert({ email, hospital_id: hospital.id, used_at: null }, { onConflict: 'email' }))
  const password = randomBytes(12).toString('base64url')
  const { data, error } = await db.auth.admin.createUser({
    email, password, email_confirm: true, user_metadata: { full_name: `TEST ${code} ${role}` },
  })
  if (error || !data.user) throw new Error(`create ${email}: ${error?.message}`)

  const own = await must('read profile', db.from('profiles').select('account_id').eq('user_id', data.user.id).single())
  await must('join hospital', db.from('profiles')
    .update({ account_id: hospital.account_id, account_role: role }).eq('user_id', data.user.id))
  // The empty personal account every new login gets.
  await must('remove personal account', db.from('accounts').delete().eq('id', own!.account_id))
  return { email, password }
}

async function addPatient(p: Patient, index: number, hospitalId: string) {
  const created = ago(p.age * HOUR)
  const calls = (p.history ?? []).filter((h) => h.outcome)
  const last = calls.at(-1)
  const lead = await must(`create ${p.name}`, db.from('leads').insert({
    hospital_id: hospitalId,
    lead_code: leadCode(p.hospital),
    patient_name: p.name,
    // 55500… is not a number any Indian phone can have.
    patient_mobile: `+9155500000${String(index + 1).padStart(2, '0')}`,
    source: p.source,
    is_test: true,
    created_at: created,
    call_count: calls.length,
    last_outcome: last?.outcome ?? null,
    last_called_at: last?.at ?? null,
    ...p.fields,
  }).select('id').single())
  const ids = { hospital_id: hospitalId, lead_id: lead!.id }

  let stage = p.source === 'Walk-in' ? 'Visited' : 'New'
  const events: Row[] = [{ ...ids, kind: 'created', to_stage: stage, actor_name: 'TEST data', created_at: created }]
  const notes: Row[] = []
  for (const h of p.history ?? []) {
    events.push({
      ...ids, kind: h.kind ?? 'call', from_stage: stage, to_stage: h.stage, outcome: h.outcome ?? null,
      reason: h.reason ?? null, actor_name: 'TEST data', created_at: h.at,
    })
    if (h.note) notes.push({ ...ids, author_name: 'TEST data', author_role: 'caller', body: h.note, created_at: h.at })
    stage = h.stage
  }
  // Supabase fills keys missing from one row with NULL, so keep rows alike.
  await must('add history', db.from('lead_events').insert(
    events.map((e) => ({ from_stage: null, outcome: null, reason: null, ...e })),
  ))
  if (notes.length) await must('add notes', db.from('lead_notes').insert(notes))
  if (p.appointment) await must('add appointment', db.from('appointments').insert({ ...ids, ...p.appointment }))
}

async function main(): Promise<number> {
  const [email, flag] = process.argv.slice(2)
  if (!email?.includes('@') || (flag && flag !== '--yes')) {
    console.error('Usage: npm run seed:tracking-test -- <owner email> [--yes]')
    return 2
  }

  const owner = await must('look up owner', db.from('profiles')
    .select('user_id, account_id, account_role').eq('email', email).maybeSingle())
  if (!owner) throw new Error('No login with this email')
  const account = await must('look up account', db.from('accounts')
    .select('name, owner_user_id').eq('id', owner.account_id).single())
  if (owner.account_role !== 'owner' || account!.owner_user_id !== owner.user_id) {
    throw new Error('This login does not own its account')
  }

  console.log(`Database: ${new URL(url).host}`)
  console.log(`"${account!.name}" becomes ${HOSPITALS[0].name}, with its connected WhatsApp number.`)
  console.log(`A new account is added for ${HOSPITALS[1].name}.`)
  console.log(`Plus ${HOSPITALS.length * STAFF.length} dummy logins and ${PATIENTS.length} patients marked TEST.`)
  if (flag !== '--yes') {
    console.log('\nNothing was changed. Add --yes to do it.')
    return 0
  }

  // SRK may already exist while the owner is looking at Amritam.
  const srk = await findHospital('SRK')
  const logins: { email: string; password: string }[] = []
  for (const h of HOSPITALS) {
    const hospital = await ensureHospital(h, owner.user_id, srk?.account_id ?? owner.account_id)
    for (const role of STAFF) {
      const login = await ensureStaff(h.code, role, hospital)
      if (login) {
        logins.push(login)
        saveLogin(login)
      }
    }
    const patients = PATIENTS.map((p, i) => [p, i] as const).filter(([p]) => p.hospital === h.code)
    const have = await must('look up patients', db.from('leads').select('patient_mobile').eq('hospital_id', hospital.id))
    const known = new Set((have ?? []).map((l) => l.patient_mobile))
    let added = 0
    for (const [p, i] of patients) {
      if (known.has(`+9155500000${String(i + 1).padStart(2, '0')}`)) continue
      await addPatient(p, i, hospital.id)
      added++
    }
    console.log(`${h.name}: ${added} patients added, ${patients.length - added} already there`)
  }
  console.log(logins.length ? `${logins.length} new logins saved in ${LOGIN_FILE}` : 'All logins already exist')
  return 0
}

// Saved one by one, so a failure half way never loses a password.
function saveLogin({ email, password }: { email: string; password: string }) {
  const before = existsSync(LOGIN_FILE) ? readFileSync(LOGIN_FILE, 'utf8') : '# TEST logins for the tracking screens. Never commit.\n'
  writeFileSync(LOGIN_FILE, `${before}${email} ${password}\n`, { mode: 0o600 })
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  },
)
