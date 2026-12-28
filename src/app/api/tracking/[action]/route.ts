import { after, NextResponse } from 'next/server'
import { ForbiddenError, getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { canUseTracking } from '@/lib/auth/roles'
import { runMetaWork } from '@/lib/meta/sender'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { readArgs, TRACKING_ACTIONS } from '@/lib/tracking/actions'
import { toCsv } from '@/lib/tracking/csv'

// Every hospital screen goes through here. The query runs as the signed-in
// user (never the service role), so the database applies its own role and
// hospital checks and writes the audit log under the right name.

/** Raised by our own functions, with a message meant for the person. */
const STATUS_BY_CODE: Record<string, number> = {
  '42501': 403,
  P0002: 404,
  '22023': 400,
}

export async function POST(request: Request, { params }: { params: Promise<{ action: string }> }) {
  const { action: name } = await params
  const action = Object.hasOwn(TRACKING_ACTIONS, name) ? TRACKING_ACTIONS[name] : undefined
  if (!action) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  try {
    const { supabase, userId, role } = await getCurrentAccount()
    if (!canUseTracking(role, action.area)) {
      throw new ForbiddenError('Your role is not allowed to do this')
    }
    const limit = checkRateLimit(`tracking:${userId}`, RATE_LIMITS.tracking)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 })
    }
    const parsed = readArgs(action, body)
    if ('invalid' in parsed) {
      return NextResponse.json(
        { error: `Check this field: ${parsed.invalid.replaceAll('_', ' ')}` },
        { status: 400 },
      )
    }

    const { data, error } = await supabase.rpc(action.rpc, parsed.args)
    if (error) {
      if (STATUS_BY_CODE[error.code]) {
        return NextResponse.json({ error: error.message }, { status: STATUS_BY_CODE[error.code] })
      }
      if (error.code === '23505') {
        return NextResponse.json(
          { error: 'Someone else just saved this patient. Search again.' },
          { status: 409 },
        )
      }
      if (error.code === '23514') {
        return NextResponse.json({ error: 'One of the values is not allowed' }, { status: 400 })
      }
      console.error(`[tracking] ${name} failed:`, error.code, error.message)
      return NextResponse.json({ error: 'Could not save or load. Try again.' }, { status: 500 })
    }

    // Right away after a change, now and then otherwise, so failed events
    // are tried again even where no cron job is set up.
    after(() => runMetaWork(action.changes))

    const headers = { 'Cache-Control': 'no-store' }
    if (name === 'export') {
      const rows = data as Record<string, unknown>[]
      return new NextResponse(toCsv(EXPORT_COLUMNS, rows), {
        headers: {
          ...headers,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="leads.csv"',
        },
      })
    }
    return NextResponse.json(data, { headers })
  } catch (err) {
    return toErrorResponse(err)
  }
}

const EXPORT_COLUMNS = [
  'hospital',
  'lead_code', 'patient_name', 'age', 'patient_mobile', 'attendant_mobile', 'source', 'stated_source',
  'campaign', 'campaign_id', 'adset_id', 'ad_id', 'form_id', 'page_id', 'meta_lead_id',
  'ctwa_clid', 'fbclid', 'gclid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term',
  'utm_content', 'landing_page', 'link_code', 'department', 'problem', 'area', 'city', 'stage', 'lost_reason', 'tags',
  'next_action_at', 'uhid', 'doctor_name', 'arrived_at', 'created_at', 'is_test',
]
