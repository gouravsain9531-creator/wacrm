import { randomBytes } from 'node:crypto'
import { NextResponse } from 'next/server'
import { requireSetupOwner, setupError } from '@/lib/tracking/setup-access'
import { hashIntakeKey, newIntakeKey } from '@/lib/tracking/intake'
import { readSetup } from '@/lib/tracking/setup'
import { encrypt } from '@/lib/whatsapp/encryption'
import { toErrorResponse } from '@/lib/auth/account'

/**
 * Owner only. `{ create: "intake_key" | "leadgen_verify_token" }` makes a
 * new secret and shows it this once; anything else is a set of changes.
 */
export async function POST(request: Request) {
  try {
    const access = await requireSetupOwner()
    if ('refusal' in access) return access.refusal

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 })
    }
    let changes: Record<string, string | null>
    let secret: string | undefined
    if (body.create === 'intake_key') {
      secret = newIntakeKey()
      changes = { intake_key_hash: hashIntakeKey(secret) }
    } else if (body.create === 'leadgen_verify_token') {
      secret = randomBytes(24).toString('base64url')
      changes = { leadgen_verify_token: encrypt(secret) }
    } else {
      const read = readSetup(body)
      if ('error' in read) return NextResponse.json({ error: read.error }, { status: 400 })
      changes = read.changes
    }
    const { error } = await access.supabase.rpc('tracking_save_setup', { p_changes: changes })
    if (error) return setupError(error)
    return NextResponse.json({ saved: true, secret }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    return toErrorResponse(err)
  }
}
