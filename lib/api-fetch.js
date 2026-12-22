import { supabase } from './supabase'

// fetch() for our own /api routes, with the signed-in user's token attached
export async function apiFetch(url, options = {}) {
  const { data: { session } } = await supabase.auth.getSession()
  const headers = { ...options.headers }
  if (session) headers.Authorization = `Bearer ${session.access_token}`
  return fetch(url, { ...options, headers })
}
