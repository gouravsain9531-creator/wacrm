import { NextResponse } from 'next/server'
import { refuseCron } from '@/lib/cron-auth'
import { runMetaWork } from '@/lib/meta/sender'

export const maxDuration = 60

/** Every few minutes: fetch waiting form leads, send and retry Meta events. */
export async function GET(request: Request) {
  const refusal = refuseCron(request)
  if (refusal) return refusal
  await runMetaWork(true)
  return NextResponse.json({ done: true })
}
