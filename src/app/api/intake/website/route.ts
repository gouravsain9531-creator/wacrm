import { after, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { runMetaWork } from '@/lib/meta/sender'
import { checkRateLimit, getClientIp, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { hashIntakeKey, readIntake, whatsappLink } from '@/lib/tracking/intake'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'

// The hospital website's server posts its enquiry form here. The key must
// stay on that server, so browsers are not invited: no CORS headers.
// See docs/hospital-lead-sources.md.
export async function POST(request: Request) {
  const guess = checkRateLimit(`intake-ip:${getClientIp(request)}`, RATE_LIMITS.intakeHospital)
  if (!guess.success) return rateLimitResponse(guess)

  const key = request.headers.get('x-intake-key') ?? ''
  if (key.length < 20 || key.length > 100) return refused()
  const db = supabaseAdmin()
  const { data: hospital, error } = await db
    .from('hospital_meta')
    .select('hospital_id, whatsapp_number')
    .eq('intake_key_hash', hashIntakeKey(key))
    .maybeSingle()
  if (error) return failed(error.code)
  if (!hospital) return refused()

  const perHospital = checkRateLimit(`intake:${hospital.hospital_id}`, RATE_LIMITS.intakeHospital)
  if (!perHospital.success) return rateLimitResponse(perHospital)

  const raw = await readCappedBody(request, 20_000)
  let body: unknown = null
  try {
    body = JSON.parse(raw ?? '')
  } catch {
    // Answered below.
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Send the form as JSON, up to 20 KB' }, { status: 400 })
  }
  const intake = readIntake(body as Record<string, unknown>, request.headers.get('user-agent'))
  if (!intake.ok) {
    // A robot is told all is well, so it has nothing to work around.
    if ('spam' in intake) return NextResponse.json({ saved: true })
    return NextResponse.json({ error: intake.error }, { status: 400 })
  }
  const perMobile = checkRateLimit(
    `intake-mobile:${hospital.hospital_id}:${intake.mobileKey}`,
    RATE_LIMITS.intakeMobile,
  )
  if (!perMobile.success) return rateLimitResponse(perMobile)

  const { data, error: saveError } = await db.rpc('tracking_intake_lead', {
    p_hospital_id: hospital.hospital_id,
    p_lead: intake.lead,
  })
  if (saveError?.code === '22023') {
    return NextResponse.json({ error: saveError.message }, { status: 400 })
  }
  if (saveError) return failed(saveError.code)
  after(() => runMetaWork(true))

  const code = (data as { lead_code: string }).lead_code
  return NextResponse.json({
    saved: true,
    reference: code,
    whatsapp_url: hospital.whatsapp_number ? whatsappLink(hospital.whatsapp_number, code) : null,
  })
}

const refused = () => NextResponse.json({ error: 'Unknown key' }, { status: 401 })

function failed(code: string) {
  console.error('[intake] website lead not saved:', code)
  return NextResponse.json({ error: 'Could not save. Try again.' }, { status: 500 })
}
