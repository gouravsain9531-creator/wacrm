import { encrypt } from '@/lib/whatsapp/encryption'

const ID = { test: /^\d{5,25}$/, say: 'is a number of 5 to 25 digits' }
const TIME = { test: /^([01]\d|2[0-3]):[0-5]\d$/, say: 'is a time like 09:00' }

const RULES: Record<string, { label: string; test: RegExp; say: string }> = {
  mode: { label: 'Sending', test: /^(off|test|live)$/, say: 'is off, test or live' },
  dataset_id: { label: 'Dataset ID', ...ID },
  wa_dataset_id: { label: 'WhatsApp dataset ID', ...ID },
  page_id: { label: 'Page ID', ...ID },
  test_event_code: { label: 'Test event code', test: /^[A-Za-z0-9_-]{3,40}$/, say: 'looks like TEST12345' },
  whatsapp_number: { label: 'WhatsApp number', test: /^\d{10,15}$/, say: 'needs the country code, digits only' },
  form_url: {
    label: 'Form page', test: /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(\/[^\s?#"<>]*)?$/i,
    say: 'is a full address like https://hospital.com/enquiry, without ? or #',
  },
  work_start: { label: 'Opening time', ...TIME },
  work_end: { label: 'Closing time', ...TIME },
}
const TOKENS: Record<string, string> = { access_token: 'Access token', page_token: 'Page access token' }

/**
 * Body to the changes the database takes: secrets encrypted, an empty
 * field cleared, an empty secret left as it is.
 */
export function readSetup(
  body: Record<string, unknown>,
): { changes: Record<string, string | null> } | { error: string } {
  const changes: Record<string, string | null> = {}
  for (const [name, raw] of Object.entries(body)) {
    const value = typeof raw === 'string' ? raw.trim() : raw === null ? '' : undefined
    const rule = Object.hasOwn(RULES, name) ? RULES[name] : undefined
    const token = Object.hasOwn(TOKENS, name) ? TOKENS[name] : undefined
    if (value === undefined || (!rule && !token)) return { error: `Unknown setting: ${name.slice(0, 40)}` }
    if (token) {
      if (!value) continue
      if (!/^[\x21-\x7e]{20,1000}$/.test(value)) return { error: `${token} does not look complete` }
      changes[name] = encrypt(value)
    } else if (rule) {
      if (value && !rule.test.test(value)) return { error: `${rule.label} ${rule.say}` }
      changes[name] = value || null
    }
  }
  return { changes }
}
