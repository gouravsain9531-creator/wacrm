import { NextResponse, type NextRequest } from 'next/server'
import { toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import {
  canConnect, closePage, cookieOptions, listPages, LOGIN_COOKIE, openPage, openStep, PageError, pageStatus, siteOrigin,
} from '@/lib/meta/page-connect'
import { requireSetupOwner, setupError } from '@/lib/tracking/setup-access'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'

const answer = (data: Record<string, unknown>, status = 200) =>
  NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } })

/**
 * Owner only. `do`: "status" (the saved Page, as Meta sees it), "choices"
 * (Pages to pick from after the login), "connect" with `page_id`, "disconnect".
 */
export async function POST(request: NextRequest) {
  try {
    const access = await requireSetupOwner()
    if ('refusal' in access) return access.refusal
    const body = await request.json().catch(() => null)

    const { data: saved, error: loadError } = await supabaseAdmin()
      .from('hospital_meta')
      .select('page_id, page_token')
      .eq('account_id', access.accountId)
      .maybeSingle()
    if (loadError) return answer({ error: 'Could not load. Try again.' }, 500)
    const old = saved?.page_id && saved.page_token ? { id: saved.page_id, token: readToken(saved.page_token) } : null
    const save = (page_id: string | null, page_token: string | null) =>
      access.supabase.rpc('tracking_save_setup', { p_changes: { page_id, page_token } })

    if (body?.do === 'status') {
      const status = { can_connect: canConnect(), page_id: old?.id ?? null }
      if (!old) return answer(status)
      if (!old.token) return answer({ ...status, problem: 'The saved Page token cannot be read. Connect the Page again.' })
      try {
        return answer({ ...status, ...(await pageStatus(old.id, old.token)) })
      } catch (err) {
        if (err instanceof PageError) return answer({ ...status, problem: err.message })
        throw err
      }
    }

    if (body?.do === 'disconnect') {
      if (!old) return answer({ error: 'No Page is connected' }, 400)
      // The token is forgotten here even if Meta no longer accepts it.
      const told = await tell(old)
      const { error } = await save(null, null)
      return error ? setupError(error) : answer({ saved: true, told_meta: told })
    }

    const step = openStep(request.cookies.get(LOGIN_COOKIE)?.value, access)
    if (!step?.token) return answer({ error: 'The Facebook login has run out. Connect again.' }, 400)
    if (body?.do === 'choices') return answer({ pages: await listPages(step.token) })

    if (body?.do === 'connect') {
      if (typeof body.page_id !== 'string' || !/^\d{5,25}$/.test(body.page_id)) {
        return answer({ error: 'Choose a Page' }, 400)
      }
      // One Page belongs to one hospital: asked first, so nothing changes at Meta for nothing.
      const { data: taken, error: takenError } = await supabaseAdmin()
        .from('hospital_meta')
        .select('account_id')
        .eq('page_id', body.page_id)
        .neq('account_id', access.accountId)
        .maybeSingle()
      if (takenError) return answer({ error: 'Could not load. Try again.' }, 500)
      if (taken) return answer({ error: 'This Page belongs to another hospital already' }, 409)

      const page = await openPage(body.page_id, step.token)
      const { error } = await save(body.page_id, encrypt(page.token))
      if (error) return setupError(error)
      if (old && old.id !== body.page_id) await tell(old)
      const response = answer({ saved: true, name: page.name })
      response.cookies.set(LOGIN_COOKIE, '', { ...cookieOptions(siteOrigin(request)), maxAge: 0 })
      return response
    }
    return answer({ error: 'Invalid request' }, 400)
  } catch (err) {
    if (err instanceof PageError) return answer({ error: err.message }, 502)
    return toErrorResponse(err)
  }
}

function readToken(encrypted: string): string | null {
  try {
    return decrypt(encrypted)
  } catch {
    return null
  }
}

/** Tell Meta to stop sending a Page's leads. False: Meta could not be told. */
async function tell(page: { id: string; token: string | null }): Promise<boolean> {
  if (!page.token) return false
  try {
    await closePage(page.id, page.token)
    return true
  } catch (err) {
    if (err instanceof PageError) return false
    throw err
  }
}
