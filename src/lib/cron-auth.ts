import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'

/** The refusal for a cron call without the shared secret, or null when it may run. */
export function refuseCron(request: Request): NextResponse | null {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected) return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  const supplied = Buffer.from(request.headers.get('x-cron-secret') ?? '')
  const wanted = Buffer.from(expected)
  return supplied.length === wanted.length && timingSafeEqual(supplied, wanted)
    ? null
    : NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
}
