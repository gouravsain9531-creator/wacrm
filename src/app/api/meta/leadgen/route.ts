import { after, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { readNotices, storeNotices, type FormNotice } from '@/lib/meta/form-leads'
import { runMetaWork } from '@/lib/meta/sender'
import { checkRateLimit, getClientIp, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { decrypt } from '@/lib/whatsapp/encryption'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'
import { verifyMetaWebhookSignature, verifyTokenMatches } from '@/lib/whatsapp/webhook-signature'

export const maxDuration = 60

/** Meta checks the address once, when the Page webhook is set up. */
export async function GET(request: Request) {
  const limit = checkRateLimit(`leadgen-verify:${getClientIp(request)}`, RATE_LIMITS.adminAction)
  if (!limit.success) return rateLimitResponse(limit)
  const { searchParams } = new URL(request.url)
  const challenge = searchParams.get('hub.challenge')
  const token = searchParams.get('hub.verify_token')
  if (searchParams.get('hub.mode') !== 'subscribe' || !challenge || !token) {
    return NextResponse.json({ error: 'Missing verification parameters' }, { status: 400 })
  }
  const { data } = await supabaseAdmin()
    .from('hospital_meta')
    .select('leadgen_verify_token')
    .not('leadgen_verify_token', 'is', null)
  const known = (data ?? []).some((row) => {
    try {
      return verifyTokenMatches(decrypt(row.leadgen_verify_token), token)
    } catch {
      return false
    }
  })
  return known
    ? new Response(challenge, { headers: { 'Content-Type': 'text/plain' } })
    : NextResponse.json({ error: 'Verification token mismatch' }, { status: 403 })
}

export async function POST(request: Request) {
  const rawBody = await readCappedBody(request)
  if (rawBody === null) return NextResponse.json({ error: 'Payload too large' }, { status: 413 })
  if (!verifyMetaWebhookSignature(rawBody, request.headers.get('x-hub-signature-256'))) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }
  let notices: FormNotice[]
  try {
    notices = readNotices(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  try {
    // Stored before Meta gets its answer: a lost notice is a lost patient.
    if (await storeNotices(notices)) after(() => runMetaWork(true))
  } catch (err) {
    console.error('[leadgen]', err instanceof Error ? err.message : 'failed')
    return NextResponse.json({ error: 'Try again' }, { status: 500 })
  }
  return NextResponse.json({ status: 'received' })
}
