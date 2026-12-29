import { randomBytes } from 'node:crypto'
import { NextResponse } from 'next/server'
import { toErrorResponse } from '@/lib/auth/account'
import { canConnect, cookieOptions, LOGIN_COOKIE, loginUrl, sealStep, siteOrigin } from '@/lib/meta/page-connect'
import { requireSetupOwner } from '@/lib/tracking/setup-access'

/** Owner only: "Connect Facebook Page" opens this, and it goes on to Meta. */
export async function GET(request: Request) {
  try {
    const access = await requireSetupOwner()
    if ('refusal' in access) return access.refusal
    if (!canConnect()) {
      return NextResponse.json({ error: 'META_APP_ID or META_APP_SECRET is not set' }, { status: 503 })
    }
    const origin = siteOrigin(request)
    const state = randomBytes(24).toString('base64url')
    const response = NextResponse.redirect(loginUrl(origin, state), 303)
    response.cookies.set(LOGIN_COOKIE, sealStep({ state }, access), cookieOptions(origin))
    response.headers.set('Cache-Control', 'no-store')
    return response
  } catch (err) {
    return toErrorResponse(err)
  }
}
