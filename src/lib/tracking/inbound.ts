import type { SupabaseClient } from '@supabase/supabase-js'
import { parseReferral } from '@/lib/contacts/referral-source'

/**
 * Make sure an inbound WhatsApp message has an open lead behind it.
 *
 * The database function decides everything that matters: which hospital
 * the account is (none = nothing happens), whether this mobile already has
 * an open lead, and the new lead code. Failures are logged and swallowed:
 * losing a lead row is recoverable, losing the patient's message is not.
 */
export async function ensureInboundLead(
  db: SupabaseClient,
  input: {
    accountId: string
    contactId: string
    conversationId: string
    referral?: unknown
    /** May hold the code of a shared link or a website form. */
    text?: string
  },
): Promise<void> {
  try {
    const { error } = await db.rpc('tracking_inbound_lead', {
      p_account_id: input.accountId,
      p_contact_id: input.contactId,
      p_conversation_id: input.conversationId,
      p_referral: parseReferral(input.referral),
      p_text: input.text?.slice(0, 1000) ?? null,
    })
    if (error) {
      console.error('[tracking] inbound lead not saved:', error.code, error.message)
    }
  } catch (err) {
    console.error('[tracking] inbound lead threw:', err)
  }
}
