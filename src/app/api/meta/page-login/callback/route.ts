import { NextResponse, type NextRequest } from 'next/server'
import { toErrorResponse } from '@/lib/auth/account'
import {
  canConnect, cookieOptions, LOGIN_COOKIE, openStep, PageError, sealStep, siteOrigin, tokenForCode,
} from '@/lib/meta/page-connect'
import { requireSetupOwner } from '@/lib/tracking/setup-access'
import { verifyTokenMatches } from '@/lib/whatsapp/webhook-signature'

/** Meta sends the owner back here. Always ends on the Setup tab, which says what happened. */
export async function GET(request: NextRequest) {
  try {
    const access = await requireSetupOwner()
    if ('refusal' in access) return access.refusal

    const origin = siteOrigin(request)
    const back = (result: 'choose' | 'cancelled' | 'failed' | 'expired', cookie = '') => {
      const response = new NextResponse(null, {
        status: 303,
        headers: { Location: `/tracking?facebook=${result}`, 'Cache-Control': 'no-store' },
      })
      response.cookies.set(LOGIN_COOKIE, cookie, { ...cookieOptions(origin), ...(cookie ? {} : { maxAge: 0 }) })
      return response
    }

    const query = request.nextUrl.searchParams
    const step = openStep(request.cookies.get(LOGIN_COOKIE)?.value, access)
    // Without the state this browser was given, someone else made the link.
    if (!canConnect() || !step?.state || !verifyTokenMatches(step.state, query.get('state') ?? '')) {
      return back('expired')
    }
    const code = query.get('code')
    if (!code) return back(query.get('error') === 'access_denied' ? 'cancelled' : 'failed')
    try {
      return back('choose', sealStep({ token: await tokenForCode(code, origin) }, access))
    } catch (err) {
      if (!(err instanceof PageError)) throw err
      return back('failed')
    }
  } catch (err) {
    return toErrorResponse(err)
  }
}
