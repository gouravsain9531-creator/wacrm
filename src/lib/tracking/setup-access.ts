import { NextResponse } from 'next/server'
import { ForbiddenError, getCurrentAccount } from '@/lib/auth/account'
import { canUseTracking } from '@/lib/auth/roles'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

/** The signed-in owner, or the rate-limit refusal. Throws for everyone else. */
export async function requireSetupOwner() {
  const account = await getCurrentAccount()
  if (!canUseTracking(account.role, 'setup')) {
    throw new ForbiddenError('Only the owner can change these settings')
  }
  const limit = checkRateLimit(`setup:${account.userId}`, RATE_LIMITS.adminAction)
  return limit.success ? account : { refusal: rateLimitResponse(limit) }
}

export function setupError(error: { code: string; message: string }) {
  if (error.code === '42501') return NextResponse.json({ error: error.message }, { status: 403 })
  if (error.code === '22023') return NextResponse.json({ error: error.message }, { status: 400 })
  if (error.code === '23505') {
    return NextResponse.json({ error: 'This Page belongs to another hospital already' }, { status: 409 })
  }
  if (error.code === '23514') {
    return NextResponse.json({ error: 'Closing time must be at least an hour after opening' }, { status: 400 })
  }
  console.error('[setup] failed:', error.code)
  return NextResponse.json({ error: 'Could not save. Try again.' }, { status: 500 })
}
