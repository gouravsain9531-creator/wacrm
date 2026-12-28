/** For tests: what `supabase.auth.getSession()` gives for a signed-in user, or for nobody. */
export function fakeSession(userId: string | null) {
  const claims = Buffer.from(JSON.stringify({ sub: userId })).toString('base64url')
  return { data: { session: userId ? { access_token: `h.${claims}.s` } : null }, error: null }
}
