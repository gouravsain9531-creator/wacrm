import { randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { hashPhone, sendEvent } from '@/lib/meta/events'
import { requireSetupOwner } from '@/lib/tracking/setup-access'
import { decrypt } from '@/lib/whatsapp/encryption'

/** Owner only: one made-up event with the test code, to see it arrive in Events Manager. */
export async function POST(request: Request) {
  try {
    const access = await requireSetupOwner()
    if ('refusal' in access) return access.refusal

    const db = supabaseAdmin()
    const { data: meta, error } = await db
      .from('hospital_meta')
      .select('id, dataset_id, access_token, test_event_code')
      .eq('account_id', access.accountId)
      .maybeSingle()
    if (error) return NextResponse.json({ error: 'Could not load. Try again.' }, { status: 500 })
    if (!meta?.dataset_id || !meta.access_token || !meta.test_event_code) {
      return NextResponse.json(
        { error: 'Save the dataset ID, access token and test event code first' },
        { status: 400 },
      )
    }
    let token: string
    try {
      token = decrypt(meta.access_token)
    } catch {
      return NextResponse.json({ error: 'The saved token cannot be read. Save it again.' }, { status: 400 })
    }
    const result = await sendEvent(
      {
        event_name: 'LeadReceived',
        event_time: Math.floor(Date.now() / 1000),
        event_id: randomUUID(),
        action_source: 'website',
        event_source_url: `${new URL(request.url).origin}/`,
        user_data: { ph: [hashPhone('910000000000')], client_user_agent: '1Million CRM test' },
      },
      { datasetId: meta.dataset_id, token, testCode: meta.test_event_code },
    )
    if (result.result !== 'sent') return NextResponse.json({ error: result.error }, { status: 502 })
    // Counts only for the token that was just used.
    await db
      .from('hospital_meta')
      .update({ tested_at: new Date().toISOString() })
      .eq('id', meta.id)
      .eq('dataset_id', meta.dataset_id)
      .eq('access_token', meta.access_token)
    return NextResponse.json({ sent: true, trace: result.trace ?? null })
  } catch (err) {
    return toErrorResponse(err)
  }
}
