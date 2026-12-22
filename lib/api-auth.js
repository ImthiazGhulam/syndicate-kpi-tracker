import { createClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'

// Server-only. Never import this from a 'use client' file.

function getAdminSupabase() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

const deny = (status, error) => ({ denied: NextResponse.json({ error }, { status }) })

export function isAdminEmail(email) {
  const admin = process.env.ADMIN_EMAIL || process.env.NEXT_PUBLIC_ADMIN_EMAIL
  return !!admin && !!email && email.trim().toLowerCase() === admin.trim().toLowerCase()
}

export async function findClientByEmail(email) {
  const { data, error } = await getAdminSupabase()
    .from('clients').select('id').eq('email', email.trim().toLowerCase()).limit(1)
  if (error) throw error
  return data?.[0] || null
}

// Signed-in admin or registered client. A valid session alone is not enough,
// because a Supabase account can exist without a clients row.
export async function requireMember(req) {
  const token = (req.headers.get('authorization') || '').match(/^Bearer (.+)$/i)?.[1]
  if (!token) return deny(401, 'Please sign in again')

  const { data, error } = await getAdminSupabase().auth.getUser(token)
  const user = data?.user
  if (error || !user?.email) return deny(401, 'Please sign in again')

  if (isAdminEmail(user.email)) return { user, isAdmin: true, clientId: null }

  const client = await findClientByEmail(user.email)
  if (!client) return deny(403, 'Not allowed')
  return { user, isAdmin: false, clientId: client.id }
}

export async function requireAdmin(req) {
  const auth = await requireMember(req)
  if (auth.denied) return auth
  return auth.isAdmin ? auth : deny(403, 'Not allowed')
}

// Returns a response if the caller may not act for this clients row, else null
export function denyUnlessOwnClient(auth, clientId) {
  return auth.isAdmin || auth.clientId === clientId ? null : deny(403, 'Not allowed').denied
}

// Same check for a roster_clients row, which belongs to a coach's auth user
export async function denyUnlessOwnRoster(auth, rosterId) {
  if (auth.isAdmin) return null
  const { data } = await getAdminSupabase()
    .from('roster_clients').select('coach_id').eq('id', rosterId).maybeSingle()
  return data?.coach_id === auth.user.id ? null : deny(403, 'Not allowed').denied
}

// Fails closed: an unset secret never matches
export function secretMatches(provided, expected) {
  if (!provided || !expected) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}
