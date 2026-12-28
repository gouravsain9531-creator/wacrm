/** Call one of the hospital screens' server actions. Throws with a readable message. */
export async function tracking<T>(action: string, body: Record<string, unknown> = {}): Promise<T> {
  const waiting = early
  early = null // Any call may change what an earlier answer said.
  if (waiting?.key === keyOf(action, body) && Date.now() - waiting.at < EARLY_MS) {
    try {
      return (await waiting.answer) as T
    } catch {
      // Ask again below.
    }
  }
  return ask<T>(action, body)
}

const EARLY_MS = 5_000
let early: { key: string; at: number; answer: Promise<unknown> } | null = null

const keyOf = (action: string, body: Record<string, unknown>) => action + JSON.stringify(body)

async function ask<T>(action: string, body: Record<string, unknown>): Promise<T> {
  return (await (await post(action, body)).json()) as T
}

/**
 * Ask for what a hospital screen shows first while the page is still
 * starting up. The server checks the role as always; the screen's own
 * first call then picks up the answer.
 */
export function startEarly(pathname: string): void {
  const [action, body] =
    pathname === '/calls' ? ['queue', { tab: 'new' }] : pathname === '/tracking' ? ['dashboard', {}] : []
  if (!action || !body) return
  const answer = ask(action, body)
  answer.catch(() => {}) // Reported by the screen, if it still matters.
  early = { key: keyOf(action, body), at: Date.now(), answer }
}

/** Save leads as a file: one hospital, or every hospital of the owner. */
export async function downloadExport(
  what: { hospital_id: string } | { all: true },
  name: string,
): Promise<void> {
  const res = await post('export', what)
  const url = URL.createObjectURL(await res.blob())
  const link = document.createElement('a')
  link.href = url
  link.download = `leads-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${new Date().toISOString().slice(0, 10)}.csv`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

// Always POST: names and mobiles belong in a body, not in URLs that end up
// in browser history and server logs.
async function post(action: string, body: Record<string, unknown>): Promise<Response> {
  let res: Response
  try {
    res = await fetch(`/api/tracking/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch {
    throw new Error('No connection. Check the internet and try again.')
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(data?.error ?? 'Something went wrong. Try again.')
  }
  return res
}

/** Move an owner to another hospital, then reload so no old data stays on screen. */
export async function switchHospital(hospitalId: string, path: string): Promise<void> {
  const res = await fetch('/api/hospitals/switch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hospital_id: hospitalId }),
  })
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(data?.error ?? 'Could not switch hospital')
  }
  window.location.assign(path)
}
