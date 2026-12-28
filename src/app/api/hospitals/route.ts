import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'

/** Hospitals this person can work in: an owner's own, or a member's one. */
export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount()
    const { data, error } = await supabase.rpc('my_hospitals')
    if (error) {
      // PGRST202: the tracking migrations are not on this database yet.
      // The rest of the CRM must keep working until they are.
      if (error.code === 'PGRST202') return NextResponse.json({ account_id: accountId, hospitals: [] })
      console.error('[hospitals] list failed:', error.code, error.message)
      return NextResponse.json({ error: 'Could not load hospitals' }, { status: 500 })
    }
    return NextResponse.json({ account_id: accountId, hospitals: data ?? [] }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    return toErrorResponse(err)
  }
}
