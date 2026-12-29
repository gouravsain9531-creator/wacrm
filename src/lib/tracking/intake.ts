import { createHash, randomBytes } from 'node:crypto'

/** Keys are random, so a plain hash is enough to keep them out of the database. */
export const hashIntakeKey = (key: string) => createHash('sha256').update(key).digest('hex')
export const newIntakeKey = () => `site_${randomBytes(24).toString('base64url')}`

const PAID = /^(cpc|ppc|paid|paid[-_ ]?social|paid[-_ ]?search|ads?)$/i

/** Where a website visitor came from, by the marks on the link they used. */
export function detectSource(marks: { utm_source?: string; utm_medium?: string; gclid?: string }): string {
  const from = (marks.utm_source ?? '').toLowerCase().replace(/[-_ ]+/g, '')
  const paid = PAID.test(marks.utm_medium ?? '')
  // Only a click on a Google ad carries a gclid.
  if (marks.gclid || from === 'googleads' || (paid && from === 'google')) return 'Google Ads'
  if (/^(gbp|gmb|google(business(profile)?|mybusiness|maps))$/.test(from)) return 'GBP'
  if (paid && /^(fb|facebook|ig|instagram|meta|an|msg|messenger)$/.test(from)) return 'Meta Ad'
  if (/^(ig|instagram)$/.test(from)) return 'Instagram'
  if (/^(fb|facebook)$/.test(from)) return 'Facebook'
  // A Facebook click ID alone does not say "ad": shared posts carry one too.
  return 'Website'
}

const MARKS = [
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid',
] as const
type Marks = Partial<Record<(typeof MARKS)[number], string>>

export type Intake =
  | { ok: true; mobileKey: string; lead: Record<string, string> }
  | { ok: false; spam: true }
  | { ok: false; error: string }

/** Read a website form post. `userAgent` is the caller's, used when the form sends none. */
export function readIntake(body: Record<string, unknown>, userAgent: string | null): Intake {
  const text = (name: string, max: number) => {
    const value = body[name]
    return typeof value === 'string' ? value.trim().slice(0, max) : ''
  }

  // "company" is hidden on the page: only a robot fills it in.
  if (text('company', 200)) return { ok: false, spam: true }
  const name = text('name', 200)
  const concern = text('concern', 500)
  if (/https?:\/\/|www\.|<a\s|\[url/i.test(`${name} ${concern}`)) return { ok: false, spam: true }

  const mobile = text('mobile', 30)
  const digits = mobile.replace(/\D/g, '').replace(/^0+/, '')
  if (digits.length < 10 || digits.length > 15 || /^(\d)\1+$/.test(digits.slice(-10))) {
    return { ok: false, error: 'Enter a valid mobile number' }
  }
  if (!name) return { ok: false, error: 'Enter the name' }

  let page: URL
  try {
    page = new URL(text('landing_page', 4000))
    if (!/^https?:$/.test(page.protocol)) throw new Error()
  } catch {
    return { ok: false, error: 'landing_page must be the full address of the page' }
  }
  const marks: Marks = {}
  for (const mark of MARKS) {
    const value = text(mark, 501) || page.searchParams.get(mark)?.trim() || ''
    // A cut click ID matches nobody, so an oversized one is left out.
    if (value && value.length <= 500) marks[mark] = value
  }

  return {
    ok: true,
    mobileKey: digits.slice(-10),
    lead: {
      name,
      mobile,
      problem: concern,
      department: text('department', 200),
      city: text('city', 200),
      source: detectSource(marks),
      ...marks,
      landing_page: `${page.origin}${page.pathname}`.slice(0, 500),
      client_user_agent: text('user_agent', 500) || (userAgent ?? ''),
    },
  }
}

/** Opens WhatsApp with the lead code in the text, so the chat joins the same lead. */
export function whatsappLink(number: string, code: string): string {
  return `https://wa.me/${number}?text=${encodeURIComponent(`Hello! Ref: ${code}`)}`
}
