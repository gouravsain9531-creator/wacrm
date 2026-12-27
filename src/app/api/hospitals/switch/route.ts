import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { isUuid } from '@/lib/api/v1/pagination'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

/** Move the owner to another of their hospitals. The database checks ownership. */
export async function POST(request: Request) {
  try {
    const { supabase, userId } = await getCurrentAccount()
    const limit = checkRateLimit(`hospital-switch:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    const id = body?.hospital_id
    if (typeof id !== 'string' || !isUuid(id)) {
      return NextResponse.json({ error: 'Choose a hospital' }, { status: 400 })
    }
    const { error } = await supabase.rpc('switch_hospital', { p_hospital_id: id })
    if (error) {
      console.error('[hospitals] switch refused:', error.code, error.message)
      return NextResponse.json({ error: 'You cannot open this hospital' }, { status: 403 })
    }
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
